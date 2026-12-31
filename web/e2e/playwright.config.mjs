import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  outputDir: "../outputs/e2e",
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: "list",
  timeout: 45_000,
  expect: { timeout: 8_000 },
  use: {
    channel: process.env.TRENDSIGHT_E2E_CHROME === "1" ? "chrome" : undefined,
    viewport: { width: 1440, height: 960 },
    timezoneId: "Asia/Shanghai",
    locale: "zh-CN",
    reducedMotion: "reduce",
    serviceWorkers: "block",
    actionTimeout: 8_000,
  },
});
