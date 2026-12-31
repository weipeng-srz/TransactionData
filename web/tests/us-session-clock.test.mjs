import assert from "node:assert/strict";
import test from "node:test";
import { equitySessionLabel } from "../app/lib/equitySessions.ts";
import { usMinuteOffset } from "../app/lib/usMinuteSession.ts";
import { classifySession, validSessionBar } from "../app/lib/usSessionClock.ts";

const now = new Date("2027-01-04T22:00:00.000Z");
const phase = (stamp, minutes = 1, asOf = now) => classifySession(new Date(stamp), minutes, asOf);

test("display bars use start times while quote and signal minutes keep the regular closing print", () => {
  for (const [utc, time, session] of [
    ["08:55", "03:55", "overnight"], ["09:00", "04:00", "pre"], ["14:25", "09:25", "pre"],
    ["14:30", "09:30", "regular"], ["20:55", "15:55", "regular"], ["21:00", "16:00", "post"],
  ]) {
    assert.deepEqual(phase("2026-12-30T" + utc + ":00Z", 5), { date: "2026-12-30", time, session });
  }
  assert.equal(equitySessionLabel("US", "2026-12-30", "16:00:00"), "常规盘");
  assert.equal(usMinuteOffset("2026-12-30", "16:00"), 390);
  assert.equal(usMinuteOffset("2026-12-30", "16:01"), null);
  for (const utc of ["08:59", "14:29", "20:59"])
    assert.equal(phase("2026-12-30T" + utc + ":00Z", 5), undefined);
  assert.equal(phase("2026-12-31T00:59:00Z", 5), undefined);
});

test("overnight bars keep the actual civil date and require the immediately following session", () => {
  assert.deepEqual(phase("2026-12-28T01:00:00Z"), { date: "2026-12-27", time: "20:00", session: "overnight" });
  assert.deepEqual(phase("2026-12-28T04:59:00Z", 5), { date: "2026-12-27", time: "23:59", session: "overnight" });
  assert.deepEqual(phase("2026-12-28T05:00:00Z"), { date: "2026-12-28", time: "00:00", session: "overnight" });
  for (const stamp of [
    "2026-12-19T01:00:00Z", "2026-12-20T20:00:00Z", // Friday night and Sunday before 20:00
    "2026-12-25T01:00:00Z", "2026-12-25T07:00:00Z", // holiday eve and holiday morning
    "2027-01-01T01:00:00Z", "2027-01-01T16:00:00Z", "2027-01-02T14:30:00Z",
  ]) assert.equal(phase(stamp), undefined, stamp);
  assert.equal(phase("2029-01-03T18:00:00Z", 1, new Date("2029-02-01")), undefined);
});

test("Eastern daylight transitions shift the UTC opening hour and never open Sunday morning", () => {
  for (const stamp of ["2026-03-06T14:30:00Z", "2026-03-09T13:30:00Z", "2026-10-30T13:30:00Z", "2026-11-02T14:30:00Z"])
    assert.deepEqual(phase(stamp), { date: stamp.slice(0, 10), time: "09:30", session: "regular" });
  for (const stamp of ["2026-03-08T07:00:00Z", "2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z"])
    assert.equal(phase(stamp), undefined);
  assert.equal(phase("2026-03-09T00:00:00Z").session, "overnight");
  assert.equal(phase("2026-11-02T00:00:00Z"), undefined);
});

test("early-close days allow 13:00 through 16:59 post-market and reject mixed intervals", () => {
  for (const date of ["2026-11-27", "2026-12-24"]) {
    assert.equal(phase(date + "T17:55:00Z", 5).session, "regular");
    assert.equal(phase(date + "T17:59:00Z", 5), undefined);
    assert.equal(phase(date + "T18:00:00Z", 5).session, "post");
    assert.equal(phase(date + "T21:55:00Z", 5).session, "post");
    assert.equal(phase(date + "T21:55:00Z", 6), undefined);
    assert.equal(phase(date + "T22:00:00Z"), undefined);
    assert.equal(equitySessionLabel("US", date, "13:00:00"), "常规盘");
  }
});

test("only completed whole-minute bars with a valid clock are available", () => {
  const at = "2026-12-30T14:30:00Z";
  const end = new Date("2026-12-30T14:35:00Z");
  assert.equal(phase(at, 5, end).session, "regular");
  assert.equal(phase(at, 5, new Date(+end - 1)), undefined);
  assert.equal(phase(at, 5, new Date(NaN)), undefined);
  assert.equal(phase("2026-12-30T14:30:01Z"), undefined);
  assert.equal(phase("2026-12-30T14:30:00.001Z"), undefined);
  assert.equal(phase("bad"), undefined);
  for (const value of [-1, 0, 0.5, "5", NaN, 61, Infinity])
    assert.equal(phase(at, value), undefined);
});

test("a bar must match its UTC and local stamps, have positive volume and real consistent OHLC", () => {
  const bar = { at: "2026-12-30T14:30:00.000Z", date: "2026-12-30", time: "09:30", session: "regular",
    open: 5, high: 6, low: 4, close: 5.2513, volume: 17, minutes: 5, source: "Test Feed" };
  assert.ok(validSessionBar(bar, now));
  assert.ok(validSessionBar({ ...bar, at: "2026-12-30T14:30:00Z" }, now));
  for (const bad of [
    { at: "2026-12-30T09:30:00-05:00" }, { at: "2026-12-30T14:30:00.100Z" },
    { at: "2026-02-30T14:30:00Z", date: "2026-03-02" }, { at: 0 }, { time: "09:31" }, { date: "2026-12-31" },
    { session: "post" }, { minutes: 0 }, { interpolated: true }, { volume: 0 }, { volume: 1.5 }, { volume: "17" },
    { open: 0 }, { close: Infinity }, { high: 5.2 }, { low: 5.1 }, { low: -1 }, { high: NaN }, { open: "5" },
    { source: " " }, { source: "bad\nsource" },
  ]) assert.equal(validSessionBar({ ...bar, ...bad }, now), false, JSON.stringify(bad));
});

test("a symbol-specific cancellation invalidates any overlapping display interval", () => {
  for (const [at, accepted] of [
    ["2026-12-21T01:55:00Z", true], ["2026-12-21T01:59:00Z", false], ["2026-12-21T02:00:00Z", false],
    ["2026-12-21T12:55:00Z", false], ["2026-12-21T13:00:00Z", true],
  ]) {
    const bar = { at, ...phase(at, 5), open: 5, high: 5, low: 5, close: 5, volume: 7, minutes: 5, source: "Test Feed" };
    assert.equal(validSessionBar(bar, now, "LNOK"), accepted, at);
    assert.equal(validSessionBar(bar, now, "AAPL"), true, at);
  }
});
