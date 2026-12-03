import { expect, test, type ConsoleMessage, type Page } from "@playwright/test";
import { startTwinPilotServers, type RunningServers } from "./serverHarness";

interface CollectedLogs {
  consoleErrors: string[];
  pageErrors: string[];
}

function attachConsoleCollectors(page: Page): CollectedLogs {
  const logs: CollectedLogs = { consoleErrors: [], pageErrors: [] };
  page.on("console", (msg: ConsoleMessage) => {
    if (msg.type() === "error") {
      logs.consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err: Error) => {
    logs.pageErrors.push(err.stack || err.message || String(err));
  });
  return logs;
}

function assertZeroErrors(logs: CollectedLogs, label: string): void {
  expect(
    logs.consoleErrors,
    `Console errors during [${label}]:\n${logs.consoleErrors.join("\n")}`
  ).toEqual([]);
  expect(
    logs.pageErrors,
    `Page errors during [${label}]:\n${logs.pageErrors.join("\n")}`
  ).toEqual([]);
}

test.describe("Styled Interactive 3D Plant View (Step 15)", () => {
  let servers: RunningServers;

  test.beforeAll(async () => {
    servers = await startTwinPilotServers({
      enableWebsockets: true,
      warmStart: true,
      tickRateHz: 5,
    });
  });

  test.afterAll(async () => {
    if (servers) {
      await servers.stop();
    }
  });

  test("01. Selector chip opens inspector matching label values, Legend shows limits, and Esc closes it", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const logs = attachConsoleCollectors(page);

    try {
      await page.goto("/");
      await expect(page.getByText("WS: LIVE")).toBeVisible();
      await page
        .getByRole("group", { name: "Plant view mode" })
        .getByRole("button", { name: "3D" })
        .click();

      const container = page.getByTestId("plant3d-container");
      await expect(container).toBeVisible();
      await expect(container).toHaveAttribute("data-model-mode", "glb");

      const prsLabel = page.getByTestId("plant3d-label-PRS1");
      await expect(prsLabel).toBeVisible();

      // Open inspector via PRS1 selector chip
      await page.getByTestId("plant3d-chip-PRS1").click();
      const inspector = page.getByTestId("plant3d-inspector");
      await expect(inspector).toBeVisible();
      await expect(inspector).toContainText("PRS1");
      await expect(inspector).toContainText("Hydraulic Forming Press");

      // Match inspector temperature & power against the 3D label telemetry values
      // read together from the same telemetry tick
      await expect
        .poll(
          async () => {
            return await page.evaluate(() => {
              const lbl = document.querySelector('[data-testid="plant3d-label-PRS1"]');
              const insTemp = document.querySelector('[data-testid="inspector-temp"]');
              const insPower = document.querySelector('[data-testid="inspector-power"]');
              if (!lbl || !insTemp || !insPower) return false;
              const txt = lbl.textContent ?? "";
              const t = txt.match(/Temp:\s*([0-9.-]+\s*°C)/)?.[1] ?? "";
              const p = txt.match(/Power:\s*([0-9.-]+\s*kW)/)?.[1] ?? "";
              return (
                t.length > 0 &&
                p.length > 0 &&
                insTemp.textContent?.trim() === t &&
                insPower.textContent?.trim() === p
              );
            });
          },
          { timeout: 10_000, intervals: [150] }
        )
        .toBe(true);

      // Legend displays required items cleanly
      const legend = page.getByTestId("plant3d-legend");
      await expect(legend).toBeVisible();
      await expect(legend).toContainText("Limit 90 °C");
      await expect(legend).toContainText("Pass");
      await expect(legend).toContainText("Warn");
      await expect(legend).toContainText("Block");
      await expect(legend).toContainText("Off-peak");
      await expect(legend).toContainText("Mid");
      await expect(legend).toContainText("Peak");
      await expect(legend).toContainText("pulse = telemetry frame");

      // Pressing Esc closes the inspector
      await page.keyboard.press("Escape");
      await expect(inspector).toHaveCount(0);

      assertZeroErrors(logs, "01 selector chip + Esc");
    } finally {
      await context.close();
    }
  });

  test("02. Blocking a GLB request falls back to primitive geometry with zero console errors", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const logs = attachConsoleCollectors(page);

    // Fulfill one GLB with invalid binary bytes to trigger GLTFLoader parse failure without browser network error noise
    await page.route("**/models/prs1.glb", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "model/gltf-binary",
        body: "not-a-valid-glb-payload",
      });
    });

    try {
      await page.goto("/");
      await expect(page.getByText("WS: LIVE")).toBeVisible();
      await page
        .getByRole("group", { name: "Plant view mode" })
        .getByRole("button", { name: "3D" })
        .click();

      const container = page.getByTestId("plant3d-container");
      await expect(container).toBeVisible();
      await expect(container).toHaveAttribute("data-model-mode", "primitive", {
        timeout: 15_000,
      });
      await expect(page.getByTestId("plant3d-primitive-notice")).toBeVisible();
      await expect(page.getByTestId("plant3d-label-PRS1")).toBeVisible();
      await expect(page.locator("svg.plant-svg")).toHaveCount(0);

      assertZeroErrors(logs, "02 GLB block primitive fallback");
    } finally {
      await context.close();
    }
  });

  test("03. Auto-rotate activates after 4500ms idle and stops on interaction", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const logs = attachConsoleCollectors(page);

    try {
      await page.goto("/");
      await expect(page.getByText("WS: LIVE")).toBeVisible();
      await page
        .getByRole("group", { name: "Plant view mode" })
        .getByRole("button", { name: "3D" })
        .click();

      const container = page.getByTestId("plant3d-container");
      await expect(container).toBeVisible();
      await expect(container).toHaveAttribute("data-autorotate", "false");

      // Idle 4500ms engages OrbitControls auto-rotate
      await expect(container).toHaveAttribute("data-autorotate", "true", {
        timeout: 8_000,
      });

      // Dragging canvas stops auto-rotate immediately
      const canvas = container.locator("canvas");
      const box = await canvas.boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
      await page.mouse.down();
      await page.mouse.move(box!.x + box!.width / 2 + 60, box!.y + box!.height / 2 - 20);
      await page.mouse.up();

      await expect(container).toHaveAttribute("data-autorotate", "false");
      assertZeroErrors(logs, "03 auto-rotate stop on interaction");
    } finally {
      await context.close();
    }
  });
});

test.describe("Styled 3D Backend Stoppage Behaviour", () => {
  test("04. Stopping backend halts conveyor belt speed and drains telemetry pulses", async ({
    browser,
  }) => {
    const isolatedServers = await startTwinPilotServers({
      enableWebsockets: true,
      warmStart: true,
      tickRateHz: 5,
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      await page.goto("/");
      await expect(page.getByText("WS: LIVE")).toBeVisible();
      await page
        .getByRole("group", { name: "Plant view mode" })
        .getByRole("button", { name: "3D" })
        .click();

      const container = page.getByTestId("plant3d-container");
      await expect(container).toBeVisible();

      // Confirm conveyor is moving under live frames first
      await expect
        .poll(
          async () => Number((await container.getAttribute("data-belt-speed")) ?? "0"),
          { timeout: 10_000, intervals: [150] }
        )
        .toBeGreaterThan(0);

      // Stop backend and verify belt stops and live telemetry pulses reach zero
      await isolatedServers.stop();

      await expect(container).toHaveAttribute("data-belt-speed", "0.00", {
        timeout: 10_000,
      });
      await expect(container).toHaveAttribute("data-active-pulses", "0", {
        timeout: 10_000,
      });
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      await isolatedServers.stop().catch(() => {});
    }
  });
});
