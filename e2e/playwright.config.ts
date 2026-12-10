import { defineConfig, devices } from "@playwright/test";

/** The specs that place calls (§9), run in the `calls` project. */
const CALL_SPECS = /calls[^/]*\.spec\.ts$/;

/**
 * Playwright config (P8). The base URL is supplied per-test by the harness
 * fixture (it boots an ephemeral provider and overrides `baseURL`), so no global
 * `webServer` is configured here.
 *
 * Browser: this environment's OS is newer than the bundled Playwright supports,
 * so the downloadable chromium build is unavailable. We instead drive the
 * system-installed Google Chrome via the `chrome` channel (override with
 * PW_CHANNEL if a different channel is available).
 */
export default defineConfig({
  testDir: "./tests",
  // Build the web client once, before any worker starts (see harness/global-setup.ts).
  globalSetup: "./harness/global-setup.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  // Each test boots its own ephemeral @forumall/server (some specs boot a second
  // for a feature toggle / federation), so a worker is heavyweight. Cap the pool
  // (overridable via PW_WORKERS) so a high-core machine doesn't oversubscribe and
  // flake on server-boot/registration timeouts under the default ~½-core fan-out.
  workers: process.env.PW_WORKERS ? Number(process.env.PW_WORKERS) : 4,
  reporter: [["list"]],
  use: {
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      testIgnore: CALL_SPECS,
      use: {
        ...devices["Desktop Chrome"],
        channel: process.env.PW_CHANNEL ?? "chrome",
      },
    },
    {
      // The calls specs (§9) need a camera and microphone: Chrome's fake
      // devices, granted without a prompt. Only these specs get them.
      name: "calls",
      testMatch: CALL_SPECS,
      use: {
        ...devices["Desktop Chrome"],
        channel: process.env.PW_CHANNEL ?? "chrome",
        launchOptions: {
          args: [
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            "--autoplay-policy=no-user-gesture-required",
          ],
        },
      },
    },
  ],
});
