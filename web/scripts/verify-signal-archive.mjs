import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const hash = body => createHash("sha256").update(JSON.stringify(body)).digest("hex");
const tables = ["holding_signal_records", "holding_signal_daily_coverage", "holding_signal_series",
  "holding_signal_books", "signal_notices"];

export async function verifySignalArchive(input) {
  const pages = [];
  const totals = Object.fromEntries(tables.map(table => [table, 0]));
  let version, manifest;
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (manifest) throw new Error("校验清单后仍有数据");
    const { sha256, ...data } = JSON.parse(line);
    if (hash(data) !== sha256) throw new Error("文件损坏或快照中断");
    if (data.manifest) {
      manifest = data.manifest;
      if (manifest.format !== "trendsight-signals-v1" || manifest.pages !== pages.length
        || manifest.pageSize !== 100 || (pages.length && manifest.version !== version)
        || JSON.stringify(data.hashes) !== JSON.stringify(pages)
        || tables.some(table => totals[table] !== manifest[table])) throw new Error("清单与数据不符");
    } else {
      version ??= data.version;
      if (!version || version !== data.version || data.index !== pages.length || !tables.includes(data.table)
        || !Array.isArray(data.rows) || !data.rows.length || data.rows.length > 100) throw new Error("分页损坏或顺序错误");
      totals[data.table] += data.rows.length;
      pages.push(sha256);
    }
  }
  if (!manifest) throw new Error("缺少校验清单");
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const manifest = await verifySignalArchive(process.argv[2] ? createReadStream(process.argv[2]) : process.stdin);
    console.log("校验通过", manifest.pages, "页，信号", manifest.holding_signal_records, "条，覆盖", manifest.holding_signal_daily_coverage, "组");
  } catch {
    console.error("信号快照校验失败，请检查文件是否完整或重新下载");
    process.exitCode = 1;
  }
}
