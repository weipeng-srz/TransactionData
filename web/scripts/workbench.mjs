// Dedicated entry point for the persistent macOS LaunchAgent. Keep interactive
// development on its own CLI. Inspector port zero still enables CDP buffering.
import { isAbsolute } from "node:path";
import { unstable_startWorker as startWorker } from "wrangler";
import { recordMetric, supervise } from "./workbench-health.mjs";

const port = Number(process.env.MONITOR_PORT ?? 3000);
const metrics = process.env.TRENDSIGHT_WORKBENCH_METRICS;
const persist = process.argv[2];
if (!Number.isInteger(port) || port < 1 || port > 65535 || !metrics || !isAbsolute(metrics)
    || !persist || !isAbsolute(persist)) throw new Error("需要有效端口、绝对状态目录与诊断文件路径");

const stop = supervise(metrics, port);
const options = {
  config: "dist/server/wrangler.json", sendMetrics: false,
  defaultBindings: { TRENDSIGHT_DEPLOYED_AT: { type: "plain_text", value: new Date().toISOString() } },
  dev: {
    inspector: false, remote: false, persist, watch: false, liveReload: false,
    server: { hostname: "127.0.0.1", port }, logLevel: "warn",
  },
};
let worker, closing = false;
async function shutdown(code) {
  if (closing) return;
  closing = true;
  stop();
  const fallback = setTimeout(() => process.exit(1), 10_000);
  fallback.unref();
  try {
    await worker?.dispose();
  } catch {
    code = 1;
  }
  process.exit(code);
}
process.once("SIGTERM", () => void shutdown(0));
process.once("SIGINT", () => void shutdown(0));
try {
  worker = await startWorker(options);
  await worker.ready;
  if ((await worker.url).origin !== "http://127.0.0.1:" + port || await worker.inspectorUrl) {
    throw new Error("Unexpected listener configuration");
  }
  recordMetric(metrics, { event: "local-worker", port, inspector: false });
} catch (error) {
  recordMetric(metrics, { event: "startup-error", reason: error.name });
  await shutdown(1);
}
