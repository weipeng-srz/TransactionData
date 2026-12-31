import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test as base } from "@playwright/test";
import { fixtures, now } from "./fixtures.mjs";

// The suite never accepts a URL or database path from the environment. Every
// Playwright worker owns a fresh D1, even if a failed test restarts the runner.
export const test = base.extend({
  origin: [async ({}, provide) => {
    const persist = await mkdtemp(join(tmpdir(), "trendsight-e2e-"));
    let worker;
    try {
      process.env.WRANGLER_SEND_METRICS = "false";
      process.env.WRANGLER_WRITE_LOGS = "false";
      process.env.MINIFLARE_REGISTRY_PATH = join(persist, "registry");
      execFileSync(process.execPath, ["scripts/migrate-local-d1.mjs"], {
        env: { ...process.env, TRENDSIGHT_D1_PERSIST_PATH: persist },
      });
      const { unstable_startWorker } = await import("wrangler");
      worker = await unstable_startWorker({
        config: "dist/server/wrangler.json",
        sendMetrics: false,
        dev: {
          inspector: false, remote: false, persist, watch: false, liveReload: false,
          server: { hostname: "127.0.0.1", port: 0 }, logLevel: "error",
        },
      });
      await worker.ready;
      const url = await worker.url;
      expect(url.hostname).toBe("127.0.0.1");
      await provide(url.origin);
    } finally {
      try { await worker?.dispose(); }
      finally { await rm(persist, { recursive: true, force: true, maxRetries: 3 }); }
    }
  }, { scope: "worker", timeout: 60_000 }],
  baseURL: async ({ origin }, provide) => provide(origin),
  account: [async ({ context, origin }, provide, info) => {
    const login = await context.request.post("/api/auth/register", {
      headers: { Origin: origin },
      data: { displayName: "离线回归", email: randomUUID() + "@example.test", password: randomUUID() + "qA8!" },
    });
    expect(login.status()).toBe(201);
    const { user } = await login.json();
    const requests = [];
    const errors = [];
    context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
    context.on("request", request => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/")) requests.push({ method: request.method(), pathname });
    });
    await context.clock.setFixedTime(new Date(now));
    await context.route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      // Only built assets, page navigation and the account APIs reach workerd.
      if (!url.pathname.startsWith("/api/") || ["/api/auth/me", "/api/account-data"].includes(url.pathname)) {
        return route.continue();
      }
      return fixtures(route, url.pathname);
    });
    await provide(user.id);
    if (info.status !== info.expectedStatus || errors.length) {
      // Never collect query strings, bodies, headers, cookies, storage or D1.
      const pages = context.pages();
      const viewports = pages.map(page => page.viewportSize());
      await writeFile(info.outputPath("requests.json"), JSON.stringify({ viewports, requests }, null, 2));
      await Promise.all(pages.map((page, index) => page.screenshot({
        path: info.outputPath("page-" + index + ".png"), animations: "disabled",
        mask: [page.locator("input, textarea, [contenteditable=true]")],
      })));
    }
    expect(errors).toEqual([]);
  }, { auto: true }],
});
