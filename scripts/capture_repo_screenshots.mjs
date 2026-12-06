import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const imageDir = path.join(repoRoot, "docs", "images");
const frontendUrl = process.env.TWINPILOT_DEMO_URL ?? "http://localhost:5173";
const apiUrl = process.env.TWINPILOT_API_URL ?? "http://127.0.0.1:8000";
await fs.mkdir(imageDir, { recursive: true });
const health = await fetch(`${apiUrl}/health`);
if (!health.ok) {
  throw new Error(`TwinPilot API is not ready at ${apiUrl} (HTTP ${health.status}).`);
}

const browser = await chromium.launch({
  headless: true,
  args: ["--enable-webgl", "--ignore-gpu-blocklist", "--use-gl=angle", "--use-angle=swiftshader"],
});

async function createPage() {
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1100 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  await page.goto(frontendUrl, { waitUntil: "networkidle", timeout: 45_000 });
  await page.getByRole("heading", { name: "TwinPilot Cockpit" }).waitFor();
  await page.locator(".status-pills").getByText(/API:\s*ok/).waitFor({ timeout: 15_000 });
  return { context, page };
}

try {
  {
    const { context, page } = await createPage();
    await page.getByRole("group", { name: "Plant view mode" }).getByRole("button", { name: "3D" }).click();
    await page.getByTestId("plant3d-container").locator("canvas").waitFor({ timeout: 30_000 });
    await page.waitForTimeout(1200);
    await page.locator('section[aria-label="Live plant telemetry"]').screenshot({
      path: path.join(imageDir, "live-cell-3d.png"),
      animations: "disabled",
    });
    const trustButton = page.locator("button.trust-trigger-pill");
    await trustButton.click();
    await page.locator("#model-health-drawer").waitFor();
    await page.locator("#model-health-drawer").screenshot({
      path: path.join(imageDir, "model-health.png"),
      animations: "disabled",
    });
    await context.close();
  }

  {
    const { context, page } = await createPage();
    await page.getByRole("button", { name: "Open scenario simulator dock" }).click();
    const dueSlider = page.getByRole("slider", { name: "Hours until the order is due" });
    await dueSlider.focus();
    await dueSlider.press("End");
    await page.getByRole("button", { name: "Apply demo setup" }).click();
    await page.getByText(/due in 72h/).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Close scenario simulator" }).click();
    const askPanel = page.locator('section[aria-label="Ask a what-if"]');
    await askPanel.getByRole("button", { name: "Rush Order +25%" }).click();
    await askPanel.getByRole("button", { name: "Compare plans" }).click();
    await page.locator('section[aria-label="Compare plans"] .plan-review-row').first().waitFor({ timeout: 45_000 });
    await page.getByText("Compare the plans", { exact: true }).waitFor({ timeout: 10_000 });
    await page.locator(".recommended-verifying-card").waitFor({ state: "detached", timeout: 60_000 });
    await page.locator(".progress-banner").waitFor({ state: "detached", timeout: 10_000 });
    if (await page.locator(".saved-example-note").count()) {
      throw new Error("A saved fallback appeared; refusing to publish it as a current plan comparison screenshot.");
    }
    await page.locator('section[aria-label="Compare plans"]').screenshot({
      path: path.join(imageDir, "plan-comparison.png"),
      animations: "disabled",
    });

    const validationTab = page.getByRole("button", { name: "Validation", exact: true });
    await validationTab.click();
    await page.getByText("Results inside calibrated range").waitFor();
    await page.locator('section[aria-label="Validation results"]').screenshot({
      path: path.join(imageDir, "validation.png"),
      animations: "disabled",
    });
    await context.close();
  }
} finally {
  await browser.close();
}

console.log(`Screenshots saved under ${path.relative(repoRoot, imageDir)}.`);
