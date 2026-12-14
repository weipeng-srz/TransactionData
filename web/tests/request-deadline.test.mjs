import assert from "node:assert/strict";
import test from "node:test";
import { createRequestDeadline } from "../app/lib/requestDeadline.ts";

test("deadline settles an uncooperative operation and exposes TimeoutError", async () => {
  const deadline = createRequestDeadline(undefined, 5);
  try {
    await assert.rejects(deadline.run(() => new Promise(() => {})), { name: "TimeoutError" });
    assert.equal(deadline.signal.aborted, true);
  } finally { deadline.dispose(); }
});

test("an already-cancelled request never starts work, and one request cannot cancel another", async () => {
  const parent = new AbortController();
  const first = createRequestDeadline(parent.signal, 1000);
  const second = createRequestDeadline(undefined, 1000);
  let started = false;
  const pending = first.run(() => new Promise(() => {}));
  parent.abort();
  try {
    await assert.rejects(pending, { name: "AbortError" });
    await assert.rejects(first.run(async () => { started = true; }), { name: "AbortError" });
    assert.equal(started, false);
    assert.equal(await second.run(async () => "healthy"), "healthy");
  } finally { first.dispose(); second.dispose(); }
});

test("disposing a completed deadline releases its timer and parent listener", async () => {
  const parent = new AbortController();
  const deadline = createRequestDeadline(parent.signal, 5);
  assert.equal(await deadline.run(async () => 42), 42);
  deadline.dispose();
  parent.abort();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(deadline.signal.aborted, false);
});
