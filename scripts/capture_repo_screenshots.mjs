import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const imageDir = path.join(repoRoot, "docs", "images");
const frontendUrl = process.env.TWINPILOT_DEMO_URL ?? "http://localhost:5173";
const apiUrl = process.env.TWINPILOT_API_URL ?? "http://127.0.0.1:8000";
const rushExample = JSON.parse(
  await fs.readFile(path.join(repoRoot, "data", "golden", "rush_order.json"), "utf8")
);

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
  await page.getByText("API: ok", { exact: true }).waitFor({ timeout: 15_000 });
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
    await page.route("**/scenario/run", async (route) => {
      const request = route.request().postDataJSON();
      const example = structuredClone(rushExample);
      example.scenario_id = request.scenario.scenario_id;
      example.operator_plan.scenario = request.scenario;
      example.operator_plan.sim_result.scenario_id = request.scenario.scenario_id;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(example),
      });
    });

    const askPanel = page.locator('section[aria-label="Ask a what-if"]');
    const advanced = askPanel.getByRole("button", { name: /Advanced controls/ });
    if ((await advanced.getAttribute("aria-expanded")) !== "true") await advanced.click();
    for (const [selector, value] of [["#shift-slider", 36], ["#speed-slider", 1.15]]) {
      await page.locator(selector).evaluate((element, nextValue) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(element, String(nextValue));
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      }, value);
    }
    await askPanel.getByRole("button", { name: "Compare these settings" }).click();
    await page.locator('section[aria-label="Compare plans"] .plan-review-row').first().waitFor({ timeout: 20_000 });
    await page.getByText("Saved example results.").waitFor({ timeout: 10_000 });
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
