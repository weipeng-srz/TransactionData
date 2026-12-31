import { execFileSync } from "node:child_process";
import { schedulerFingerprint } from "./scripts/monitor-build.mjs";
import vinext from "vinext";
import { defineConfig } from "vite";
import hostingConfig from "./.openai/hosting.json";
import { sites } from "./plugins/sites-vite-plugin";

function releaseBuild() {
  let commit: string | null = null, dirty: boolean | null = null;
  if (/^[0-9a-f]{40}$/.test(process.env.TRENDSIGHT_COMMIT ?? "")) {
    commit = process.env.TRENDSIGHT_COMMIT!;
    dirty = process.env.TRENDSIGHT_DIRTY === "1" ? true : process.env.TRENDSIGHT_DIRTY === "0" ? false : null;
  } else {
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore","pipe","ignore"] }).trim();
    try {
      commit = git("rev-parse", "HEAD");
      dirty = !!git("status", "--porcelain", "--", ".");
    } catch { /* A source archive without a revision must report unknown. */ }
  }
  return { commit, dirty, builtAt: new Date().toISOString(), scheduler: schedulerFingerprint() };
}

const LOCAL_DATABASE_ID = "00000000-0000-4000-8000-000000000000";

const { d1, r2 } = hostingConfig;

// macOS Seatbelt blocks FSEvents, so Codex previews need polling for HMR.
const isCodexSeatbeltSandbox = process.env.CODEX_SANDBOX === "seatbelt";

const localBindingConfig = {
  main: "./worker/index.ts",
  compatibility_flags: ["nodejs_compat"],
  d1_databases: d1
    ? [
        {
          binding: d1,
          database_name: "ticklens-local",
          database_id: LOCAL_DATABASE_ID,
        },
      ]
    : [],
  r2_buckets: r2
    ? [
        {
          binding: r2,
          bucket_name: "ticklens-local",
        },
      ]
    : [],
};

export default defineConfig(async () => {
  // Keep Wrangler and Miniflare state project-local. These are non-secret tool
  // settings; application environment belongs in ignored `.env*` files.
  process.env.WRANGLER_WRITE_LOGS ??= "false";
  process.env.WRANGLER_LOG_PATH ??= ".wrangler/logs";
  process.env.MINIFLARE_REGISTRY_PATH ??= ".wrangler/registry";

  // Wrangler snapshots its log path while the Cloudflare plugin is imported.
  const { cloudflare } = await import("@cloudflare/vite-plugin");

  return {
    define: { __TRENDSIGHT_BUILD__: JSON.stringify(releaseBuild()) },
    server: isCodexSeatbeltSandbox
      ? { watch: { useFsEvents: false, usePolling: true } }
      : undefined,
    plugins: [
      vinext(),
      sites(),
      cloudflare({
        viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
        config: localBindingConfig,
      }),
    ],
  };
});
