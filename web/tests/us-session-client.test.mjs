import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settled } from "node:timers/promises";
import { watchUSSessions } from "../app/components/useUSSessions.ts";

const asOf = "2026-12-30T20:00:00.000Z";
const bar = { at: "2026-12-30T14:30:00.000Z", date: "2026-12-30", time: "09:30", session: "regular",
  open: 3, high: 4, low: 2, close: 3, volume: 500, minutes: 5, source: "test" };
const sample = { code: "AAPL", asOf, bars: [bar], issues: [] };

function panel(t, fetch, hidden = false) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(asOf) });
  t.mock.method(globalThis, "fetch", fetch);
  globalThis.document = Object.assign(new EventTarget(), { hidden });
  globalThis.window = new EventTarget();
  const states = [];
  const watcher = watchUSSessions(sample.code, state => states.push(state));
  t.after(() => {
    watcher.dispose();
    delete globalThis.window;
    delete globalThis.document;
  });
  function hide(value) {
    document.hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
  }
  return { ...watcher, hide, last: () => states.at(-1) };
}

test("hidden panels pause, the visible panel polls once per minute and coalesces retries", async t => {
  const view = panel(t, async () => Response.json(sample), true);
  await settled();
  assert.equal(fetch.mock.calls.length, 0);
  view.hide(false);
  void view.retry();
  await settled();
  assert.equal(fetch.mock.calls.length, 1);
  const [url, opts] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/us-sessions?code=AAPL");
  assert.equal(opts.cache, "no-store");
  assert.deepEqual(view.last().data, sample);
  t.mock.timers.tick(60_000);
  await settled();
  assert.equal(fetch.mock.calls.length, 2);
  view.hide(true);
  t.mock.timers.tick(180_000);
  await settled();
  assert.equal(fetch.mock.calls.length, 2);
  view.hide(false);
  await settled();
  assert.equal(fetch.mock.calls.length, 3);
  view.dispose();
  window.dispatchEvent(new Event("online"));
  t.mock.timers.tick(60_000);
  await settled();
  assert.equal(fetch.mock.calls.length, 3);
});

test("a cancelled or timed out response cannot overwrite a newer request, even when fetch ignores abort", async t => {
  const pending = [];
  const view = panel(t, (url, { signal }) => new Promise(resolve => pending.push({ resolve, signal })));
  await settled();
  view.hide(true);
  assert.ok(pending[0].signal.aborted);
  view.hide(false);
  await settled();
  pending[1].resolve(Response.json(sample));
  await settled();
  pending[0].resolve(Response.json({ ...sample, bars: [] }));
  await settled();
  assert.deepEqual(view.last().data, sample);
  void view.retry();
  await settled();
  t.mock.timers.tick(15_000);
  await settled();
  assert.ok(pending[2].signal.aborted);
  assert.match(view.last().error, /超时/);
  assert.equal(view.last().loading, false);
  assert.deepEqual(view.last().data, sample);
  window.dispatchEvent(new Event("online"));
  await settled();
  view.dispose();
  assert.ok(pending[3].signal.aborted);
  const last = view.last();
  pending[2].resolve(Response.json(sample));
  pending[3].resolve(Response.json(sample));
  await settled();
  assert.equal(view.last(), last);
});

test("reject wrong identity, impossible candles, overlapping intervals and regressed collection time", async t => {
  let next = sample;
  const view = panel(t, async () => Response.json(next));
  await settled();
  for (const patch of [
    { code: "MSFT" }, { issues: [null] }, { asOf: "2026-12-30T19:59:00.000Z" },
    { asOf: "2026-12-30T20:05:00.000Z" }, { bars: [{ ...bar, session: "pre" }] },
    { bars: [{ ...bar, volume: 0 }] }, { bars: [{ ...bar, high: 1 }] },
    { bars: [{ ...bar, at: "2026-12-29T14:30:00.000Z", date: "2026-12-29" }] },
    { bars: [{ ...bar, minutes: 1 }] },
    { bars: [{ ...bar, at: "2026-12-30T14:31:00.000Z", time: "09:31" }] },
    { bars: [bar, { ...bar, at: "2026-12-30T14:35:00.000Z", time: "09:35", source: "other" }] },
    { bars: [bar, { ...bar, at: "2026-12-30T14:33:00.000Z", time: "09:33" }] },
  ]) {
    next = { ...sample, ...patch };
    await view.retry();
    assert.match(view.last().error, /核验/);
    assert.deepEqual(view.last().data, sample);
  }
  next = { ...sample, bars: [], issues: ["本时段暂无数据"] };
  await view.retry();
  assert.equal(view.last().error, "");
  assert.deepEqual(view.last().data, next);
});

test("partial outages retain only the same session with its original timestamp, never a refreshed age or an explicit empty", async t => {
  let next = sample;
  const view = panel(t, async () => Response.json(next));
  await settled();
  const readAfter = async (seconds, unavailable) => {
    // Keep retries deterministic, with no automatic poll crossing the clock change.
    view.hide(true);
    t.mock.timers.tick(seconds * 1000);
    next = { ...sample, asOf: new Date().toISOString(), bars: [], unavailable };
    view.hide(false);
    await settled();
    return view.last().data;
  };
  for (const elapsed of [60, 60, 60]) {
    const data = await readAfter(elapsed, ["regular"]);
    assert.deepEqual(data.bars, [bar]);
    assert.deepEqual(data.retained, { regular: asOf });
  }
  assert.deepEqual((await readAfter(1, ["regular"])).bars, []);
  next = { ...sample, asOf: new Date().toISOString() };
  await view.retry();
  assert.deepEqual((await readAfter(10, [])).bars, []);
  next = { ...sample, asOf: new Date().toISOString(), unavailable: ["regular"] };
  await view.retry();
  assert.match(view.last().error, /核验/);
});

test("at the open a previous regular session cannot survive an outage, even one minute after collection", async t => {
  let next = { ...sample, asOf: "2026-12-30T14:29:00.000Z",
    bars: [{ ...bar, date: "2026-12-29", at: "2026-12-29T14:30:00.000Z" }] };
  const view = panel(t, async () => Response.json(next));
  await settled();
  assert.equal(view.last().data.bars.length, 1);
  next = { ...sample, asOf: "2026-12-30T14:30:00.000Z", bars: [], unavailable: ["regular"] };
  await view.retry();
  assert.deepEqual(view.last().data, next);
});
