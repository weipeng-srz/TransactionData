import { test } from "node:test";
import assert from "node:assert/strict";
import { compareShareVolume, volumeAuditFields } from "../app/lib/volumeAudit.ts";

test("volume review preserves the sign and share unit without feeding a revision back into the historical series", () => {
  assert.deepEqual(compareShareVolume(21_421_910, "22,683,910"), { shares: 22_683_910, difference: -1_262_000 });
  assert.deepEqual(compareShareVolume(11, " 11 "), { shares: 11, difference: 0 });
  assert.deepEqual(compareShareVolume(11, "0"), { shares: 0, difference: 11 });
  for (const invalid of ["", " ", "99,9999", "-1", "1e3", "1.5", "6手", "1,2,3", "9007199254740992"]) {
    assert.equal(compareShareVolume(20, invalid), null);
  }
  for (const invalid of [null, -1, 2.5, NaN, Infinity]) assert.equal(compareShareVolume(invalid, "1"), null);
});

test("volume source separates historical daily bars and streaming quote totals without inferring session coverage", () => {
  assert.deepEqual(volumeAuditFields("AAPL", "1d", "新浪美股日K"), ["AAPL", "新浪美股日K", "股", "日 K 汇总 · 时段范围未知", "未知"]);
  assert.deepEqual(volumeAuditFields("600519", "1d", "历史源", "盘中报价"), ["600519", "盘中报价", "股", "报价累计 · 时段范围未知", "未知"]);
  assert.equal(volumeAuditFields("X", "1m")[1], "来源未知");
  assert.equal(volumeAuditFields("X", "1m", "实盘", undefined, true)[1], "演示数据");
});
