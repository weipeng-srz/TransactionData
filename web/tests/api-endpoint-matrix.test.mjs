import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { requiresAccount } from "../app/lib/accessPolicy.ts";
import { authHandlers } from "../app/lib/authServer.ts";
import worker from "../dist/server/index.js";
import { monitorServicePaths } from "../worker/monitorRoutes.ts";

const publicPages = ["/", "/login", "/register", "/trade-pivot"];
const privatePages = ["/account", "/global-markets", "/review", "/screener"];
const stocks = [
  "local-stock-lookup", "local-stock-data", "local-stock-financials", "local-stock-news",
  "local-stock-trades", "realtime-market", "us-stock-lookup", "us-stock-data",
  "us-stock-financials", "us-stock-news", "us-stock-realtime",
];
const auth = { me: "GET", profile: "PATCH", login: "POST", logout: "POST", register: "POST", password: "POST" };
const personal = {
  "account-data": "GET PUT", "research-state": "GET PUT", "holding-signals": "GET POST",
  "holding-announcements": "GET", "holding-turnover": "GET", "stock-disclosures": "GET",
  "global-indexes": "GET", screener: "GET", "trade-intel": "GET HEAD", "usd-cny": "GET",
};
const handlers = {
  ...Object.fromEntries(stocks.map(route => [route, "GET POST"])),
  ...Object.fromEntries(Object.entries(auth).map(([route, verb]) => ["auth/" + route, verb])),
  ...personal, "us-sessions": "GET", telemetry: "POST",
};
const service = { "ai/brief": "GET", "ai/history": "GET", "ai/candidates": "GET", "ai/research": "GET", "monitor/tick": "POST" };

test("worker dispatch, independent access policy and the documented route inventory agree", () => {
  const paths = Object.keys(service).map(route => "/api/" + route);
  assert.deepEqual([...monitorServicePaths].sort(), paths.sort(), "update the local-only route policy and its permission tests");
  const pageCount = publicPages.length + privatePages.length;
  const inventory = `${pageCount} 个页面、${Object.keys(handlers).length} 个应用 API、${paths.length} 个本机服务路径`;
  const map = readFileSync(new URL("../../docs/code-map.md", import.meta.url), "utf8");
  const row = map.split("\n").find(line => line.includes("](../web/tests/api-endpoint-matrix.test.mjs)"));
  assert.ok(row?.includes(inventory), "更新 docs/code-map.md 的接口矩阵行，应为 " + inventory);
});

function request(path, method = "GET", env = {}) {
  return worker.fetch(new Request("http://127.0.0.1/api/" + path, {
    method, body: method === "GET" || method === "HEAD" ? undefined : "{", headers: { "content-type": "application/json" },
  }), { ASSETS: { fetch: async () => new Response(null, { status: 404 }) }, ...env },
  { waitUntil() {}, passThroughOnException() {} });
}

test("each page and application API has a declared method set and guest policy", async () => {
  const files = readdirSync(new URL("../app/", import.meta.url), { recursive: true }).map(file => file.replaceAll("\\", "/"));
  const pages = files.filter(file => /(^|\/)page\.tsx$/.test(file)).map(file => "/" + file.replace(/\/?page\.tsx$/, ""));
  assert.deepEqual(pages.sort(), [...publicPages, ...privatePages].sort());
  for (const path of pages) assert.equal(requiresAccount(path), privatePages.includes(path), path);
  const routes = files.filter(file => file.endsWith("/route.ts")).map(file => file.slice(4, -9));
  assert.deepEqual(routes.sort(), Object.keys(handlers).sort());
  for (const path of routes) {
    const route = await import("../app/api/" + path + "/route.ts");
    const verbs = Object.keys(route).filter(key => /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(key));
    assert.equal(verbs.sort().join(" "), handlers[path], path);
    assert.equal(requiresAccount("/api/" + path), Object.hasOwn(personal, path), path);
    assert.equal(requiresAccount("/api/" + path + "/"), Object.hasOwn(personal, path), path);
    if (path.startsWith("auth/")) assert.equal(route[handlers[path]], authHandlers[path.slice(5)], path);
    if (stocks.includes(path)) {
      const denied = route.GET();
      assert.equal(denied.status, 405, path);
      assert.equal(denied.headers.get("allow"), "POST", path);
    }
  }
});

test("built Worker rejects invalid public input and all anonymous private verbs before fetch or D1", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected outbound request"); });
  for (const path of stocks) {
    const response = await request(path, "POST");
    assert.equal(response.status, 400, path);
    assert.equal(response.headers.get("cache-control"), "no-store", path);
    assert.ok((await response.json()).error, path);
  }
  for (const [path, methods] of Object.entries(personal)) {
    for (const verb of methods.split(" ")) {
      const response = await request(path, verb);
      assert.equal(response.status, 401, path + " " + verb);
      if (verb !== "HEAD") assert.equal((await response.json()).code, "AUTH_REQUIRED", path);
    }
  }
  assert.equal(network.mock.calls.length, 0);
});

test("all loopback service routes stay disabled by default and require service credentials when enabled", async () => {
  const env = { MONITOR_ACCOUNT: "fixture", MONITOR_READER_SHA256: "1".repeat(64), MONITOR_WRITER_SHA256: "2".repeat(64) };
  for (const [path, verb] of Object.entries(service)) {
    assert.equal((await request(path, verb)).status, 404, path);
    assert.equal((await request(path, verb, env)).status, 401, path);
    assert.equal((await request(path, verb === "POST" ? "GET" : "POST", env)).status, 405, path);
  }
});
