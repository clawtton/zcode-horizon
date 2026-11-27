import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/playwright",
  timeout: 120_000,
  globalTimeout: 300_000,
  workers: 1,
  reporter: [["list"]],
  use: {
    headless: true,
  },
});
