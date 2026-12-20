import { defineConfig } from "@playwright/test";
import { blankSettings } from "./scripts/lib/local-env";

/**
 * Signed-out browser checks, run against an existing production build:
 *
 *   npx playwright install --only-shell chromium   (once)
 *   npm run build && npm run test:browser
 *
 * Every setting in .env.example and .env is blanked for the server under test, so a .env
 * beside it can never point these checks at a live project.
 */
const PORT = 3217;
const ORIGIN = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "scripts/browser-test",
  outputDir: "node_modules/.cache/playwright",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: "list",
  use: { baseURL: ORIGIN, browserName: "chromium" },
  webServer: {
    command: `npm run start -- -p ${PORT}`,
    url: ORIGIN,
    env: { ...blankSettings(), MAZORA_LAUNCH_MODE: "true" },
    reuseExistingServer: false,
  },
});
