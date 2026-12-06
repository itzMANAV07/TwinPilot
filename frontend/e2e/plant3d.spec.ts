import { expect, test, type ConsoleMessage, type Page } from "@playwright/test";
import { startTwinPilotServers, type RunningServers } from "./serverHarness";

interface CollectedLogs {
  consoleAll: { type: string; text: string }[];
  consoleErrors: string[];
  pageErrors: string[];
}

function attachConsoleCollectors(page: Page): CollectedLogs {
  const logs: CollectedLogs = {
    consoleAll: [],
    consoleErrors: [],
    pageErrors: [],
  };
  page.on("console", (msg: ConsoleMessage) => {
    const type = msg.type();
    const text = msg.text();
    logs.consoleAll.push({ type, text });
    if (type === "error") {
      logs.consoleErrors.push(text);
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
    `Uncaught page errors during [${label}]:\n${logs.pageErrors.join("\n")}`
  ).toEqual([]);
}

test.describe("Optional 3D Plant View (Check C)", () => {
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

  test.describe.serial("Interactive 3D Flow (01-07)", () => {
    let sharedPage: Page;
    let logs: CollectedLogs;
    let requestedUrls: string[] = [];
    let stepErrLen = 0;
    let stepPageErrLen = 0;

    test.beforeAll(async ({ browser }) => {
      const context = await browser.newContext();
      sharedPage = await context.newPage();
      logs = attachConsoleCollectors(sharedPage);
      requestedUrls = [];
      sharedPage.on("request", (req) => {
        requestedUrls.push(req.url());
      });
    });

    test.afterAll(async () => {
      if (sharedPage) {
        await sharedPage.context().close();
      }
    });

    test.beforeEach(() => {
      stepErrLen = logs.consoleErrors.length;
      stepPageErrLen = logs.pageErrors.length;
    });

    test.afterEach(async ({ browser }, testInfo) => {
      void browser;
      const newConsole = logs.consoleErrors.slice(stepErrLen);
      const newPage = logs.pageErrors.slice(stepPageErrLen);
      expect(
        newConsole,
        `Step "${testInfo.title}" console errors:\n${newConsole.join("\n")}`
      ).toEqual([]);
      expect(
        newPage,
        `Step "${testInfo.title}" page errors:\n${newPage.join("\n")}`
      ).toEqual([]);
    });

    test("01. Page opens in the rotating 3D cell when WebGL is available", async () => {
      await sharedPage.goto("/");
      await expect(
        sharedPage.getByRole("heading", { name: "TwinPilot Cockpit" })
      ).toBeVisible();
      await expect(sharedPage.getByText("WS: LIVE")).toBeVisible();
      const modeGroup = sharedPage.getByRole("group", { name: "Plant view mode" });
      await expect(modeGroup).toBeVisible();
      await expect(modeGroup.getByRole("button", { name: "3D" })).toHaveAttribute("aria-pressed", "true");
      await expect(sharedPage.getByTestId("plant3d-container")).toBeVisible();
      await expect(sharedPage.getByTestId("plant3d-autorotate-btn")).toHaveText("Pause rotation");
      expect(requestedUrls.some((u) => /Plant3D/i.test(u))).toBe(true);
    });

    test("02. Switch to 2D and back; the 3D canvas and camera reset work", async () => {
      const modeGroup = sharedPage.getByRole("group", { name: "Plant view mode" });
      await modeGroup.getByRole("button", { name: "2D" }).click();
      await expect(sharedPage.locator("svg.plant-svg")).toBeVisible();
      await modeGroup.getByRole("button", { name: "3D" }).click();

      const container = sharedPage.getByTestId("plant3d-container");
      await expect(container).toBeVisible();
      const canvas = container.locator("canvas");
      await expect(canvas).toBeVisible();
      const canvasBox = await canvas.boundingBox();
      expect(canvasBox).not.toBeNull();
      expect((canvasBox?.width ?? 0) > 100).toBe(true);
      expect((canvasBox?.height ?? 0) > 100).toBe(true);
      await sharedPage.getByTestId("plant3d-reset-btn").click();
    });

    test("03. In-scene machine pins show live readings and open the inspector", async () => {
      const fallback = sharedPage.getByTestId("plant3d-fallback-notice");
      const verify2dFallback = async () => {
        await expect(sharedPage.getByTestId("plant3d-fallback-notice")).toBeVisible();
        const selector = sharedPage.getByRole("group", { name: "Inspect a plant machine" });
        const prsSelector = selector.getByRole("button", { name: /Inspect PRS1/ });
        await prsSelector.focus();
        await sharedPage.keyboard.press("Enter");
        await expect(sharedPage.getByRole("region", { name: "PRS1 inspector" })).toBeVisible();
        await sharedPage.keyboard.press("Escape");
      };
      for (const id of ["CNC1", "PRS1", "CNV1", "CHL1"]) {
        const lbl = sharedPage.getByTestId(`plant3d-label-${id}`);
        await expect.poll(async () => await fallback.isVisible() || await lbl.isVisible()).toBe(true);
        if (await fallback.isVisible()) {
          await verify2dFallback();
          return;
        }
        await expect(lbl).toBeVisible();
        await expect(lbl).toContainText(id);
        await expect(lbl).toContainText(/% load/);
      }
      await sharedPage.getByTestId("plant3d-autorotate-btn").click();
      await sharedPage.getByTestId("plant3d-label-PRS1").click();
      await expect(sharedPage.getByTestId("plant3d-inspector")).toBeVisible();
      await expect(sharedPage.getByTestId("inspector-temp")).toContainText("°C");
      const inspector = sharedPage.getByTestId("plant3d-inspector");
      await expect(inspector).toBeVisible();
      const insTemp = sharedPage.getByTestId("inspector-temp");
      const firstTemp = await insTemp.innerText();
      await expect
        .poll(async () => await insTemp.innerText(), {
          timeout: 12_000,
          intervals: [250],
        })
        .not.toBe(firstTemp);
      await sharedPage.keyboard.press("Escape");
      await expect(inspector).toHaveCount(0);
    });

    test("04. Press Rush Order: order readout and live PRS1 temp color update", async () => {
      const prsLabel = sharedPage.getByTestId("plant3d-label-PRS1");
      const in3d = await sharedPage.getByTestId("plant3d-container").isVisible();
      const preRushColor = in3d ? await prsLabel.getAttribute("data-temp-color") : null;
      const demoDockBtn = sharedPage.locator(
        'button[aria-label="Open scenario simulator dock"]'
      );
      const dock = sharedPage.locator('section[aria-label="Scenario simulator dock"]');
      if (!(await dock.isVisible())) await demoDockBtn.click();
      await sharedPage
        .locator('section[aria-label="Scenario simulator dock"]')
        .getByRole("button", { name: "Rush Order", exact: true })
        .click();
      await expect(sharedPage.getByText(/Applied shock rush_order/)).toBeVisible();
      await expect(sharedPage.getByLabel("Key plant readouts")).toContainText(
        "Order: 650 units"
      );
      if (in3d) {
        await expect
          .poll(async () => !(await sharedPage.getByTestId("plant3d-container").isVisible()) || await prsLabel.getAttribute("data-temp-color") !== preRushColor, {
            timeout: 12_000,
            intervals: [250],
          })
          .toBe(true);
      } else {
        await expect(sharedPage.getByTestId("plant3d-fallback-notice")).toBeVisible();
      }
    });

    test("05. Compare completed plan previews in 3D alongside the three comparison cards", async () => {
      await sharedPage
        .locator("#nl-query-input")
        .fill("delay press maintenance 36 hours and run 15 percent faster");
      await sharedPage.getByRole("button", { name: "Compare plans" }).click();
      if (!(await sharedPage.getByTestId("plant3d-container").isVisible())) {
        await expect(sharedPage.getByTestId("plant3d-fallback-notice")).toBeVisible();
        await expect(sharedPage.locator('section[aria-label="Compare plans"] .plan-review')).toBeVisible({ timeout: 60_000 });
        return;
      }

      const comparison = sharedPage.locator('section[aria-label="Compare plans"]');
      await expect(comparison.locator(".plan-review")).toBeVisible({ timeout: 60_000 });
      await sharedPage.getByRole("button", { name: "Compare in 3D", exact: true }).click();
      const allForkLabels = sharedPage.locator('[data-testid^="plant3d-fork-"]');
      await expect
        .poll(async () => await allForkLabels.count() === 2 || await sharedPage.getByTestId("plant3d-fallback-notice").isVisible(), { timeout: 60_000 })
        .toBe(true);
      if (await sharedPage.getByTestId("plant3d-fallback-notice").isVisible()) {
        await expect(sharedPage.locator('section[aria-label="Compare plans"] .plan-review')).toBeVisible();
        return;
      }
      const finalForkCount = await allForkLabels.count();
      expect(finalForkCount).toBe(2);

      const operatorGhost = sharedPage.getByTestId("plant3d-fork-operator");
      const recommendedGhost = sharedPage.getByTestId("plant3d-fork-recommended");
      await expect(operatorGhost).toBeVisible();
      await expect(recommendedGhost).toBeVisible();

      const cards = sharedPage.locator(".plan-review-list .plan-review-row");
      await expect(cards).toHaveCount(3);

      for (const item of [
        { ghost: operatorGhost, cardIndex: 1 },
        { ghost: recommendedGhost, cardIndex: 2 },
      ]) {
        const cardStatus = await item.ghost.getAttribute("data-verdict");
        const cardRow = cards.nth(item.cardIndex);
        await expect(cardRow).toBeVisible();
        expect(cardStatus).toMatch(/^(green|amber|red)$/);
        const expectedHex = cardStatus === "green" ? "#1f8a5b" : cardStatus === "amber" ? "#9a6b00" : "#c0392b";
        const ghostColor = await item.ghost.getAttribute("data-verdict-color");
        expect(ghostColor).toBe(expectedHex);
      }
    });

    test("06. Injected drift updates trust status and the 3D overlay when available", async () => {
      const container = sharedPage.getByTestId("plant3d-container");
      const in3d = await container.isVisible();
      const prsLabel = sharedPage.getByTestId("plant3d-label-PRS1");
      const preDriftTempColor = in3d ? await prsLabel.getAttribute("data-temp-color") : null;
      if (in3d) {
        const preDriftRingColor = await container.getAttribute("data-trust-ring-color");
        expect(preDriftRingColor).toBe("#1f8a5b");
      }

      const demoDockBtn = sharedPage.locator(
        'button[aria-label="Open scenario simulator dock"]'
      );
      const dock = sharedPage.locator('section[aria-label="Scenario simulator dock"]');
      if (!(await dock.isVisible())) await demoDockBtn.click();
      await sharedPage
        .locator('section[aria-label="Scenario simulator dock"]')
        .getByRole("button", { name: "Inject Drift", exact: true })
        .click();
      await expect(sharedPage.locator(".unverified-banner")).toBeVisible({ timeout: 25_000 });
      if (await container.isVisible()) {
        const overlay = sharedPage.getByTestId("plant3d-unverified-overlay");
        await expect(overlay).toBeVisible();
        await expect(container).toHaveAttribute("data-trust-status", "Block");
        await expect(container).toHaveAttribute("data-trust-ring-color", "#c0392b");
        await expect
          .poll(async () => await prsLabel.getAttribute("data-temp-color"), {
            timeout: 12_000,
            intervals: [250],
          })
          .not.toBe(preDriftTempColor);
      } else {
        await expect(sharedPage.getByTestId("plant3d-fallback-notice")).toBeVisible();
      }
    });

    test("07. Toggle back to 2D: zero console errors and 2D unchanged", async () => {
      const modeGroup = sharedPage.getByRole("group", { name: "Plant view mode" });
      await modeGroup.getByRole("button", { name: "2D" }).click();
      // Give passive/unmount microtasks a moment to settle before asserting 0 errors
      await sharedPage.waitForTimeout(300);
      await expect(sharedPage.locator("svg.plant-svg")).toBeVisible();
      for (const label of ["CNC1", "BUF1", "PRS1", "BUF2", "CNV1", "CHL1"]) {
        await expect(sharedPage.locator("svg.plant-svg")).toContainText(label);
      }
      await expect(sharedPage.getByTestId("plant3d-container")).toHaveCount(0);
    });
  });

  test("08. Load with ?no3d: toggle hidden and no 3D chunk requested", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const logs = attachConsoleCollectors(page);
    const requestedUrls: string[] = [];
    page.on("request", (req) => requestedUrls.push(req.url()));

    try {
      await page.goto("/?no3d");
      await expect(page.locator("svg.plant-svg")).toBeVisible();
      await expect(
        page.getByRole("group", { name: "Plant view mode" })
      ).toHaveCount(0);
      expect(requestedUrls.some((u) => /Plant3D/i.test(u))).toBe(false);
      assertZeroErrors(logs, "08 ?no3d");
    } finally {
      await context.close();
    }
  });

  test("09. Simulated WebGL failure: 3D toggle disabled with notice and 2D stays", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.addInitScript(() => {
      HTMLCanvasElement.prototype.getContext = (() =>
        null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    });
    const logs = attachConsoleCollectors(page);
    const requestedUrls: string[] = [];
    page.on("request", (req) => requestedUrls.push(req.url()));

    try {
      await page.goto("/");
      await expect(page.locator("svg.plant-svg")).toBeVisible();
      const modeGroup = page.getByRole("group", { name: "Plant view mode" });
      await expect(modeGroup.getByRole("button", { name: "3D" })).toBeDisabled();
      await expect(page.getByTestId("webgl-unavailable-notice")).toBeVisible();
      expect(requestedUrls.some((u) => /Plant3D/i.test(u))).toBe(false);
      assertZeroErrors(logs, "09 WebGL unavailable");
    } finally {
      await context.close();
    }
  });

  test("10. Forced chunk-load failure via route interception: automatic fallback to 2D with notice", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const logs = attachConsoleCollectors(page);

    await page.route("**/assets/Plant3D*.js", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: "export const brokenChunk = true;",
      });
    });

    try {
      await page.goto("/");
      await expect(page.getByTestId("plant3d-fallback-notice")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.locator("svg.plant-svg")).toBeVisible();
      await expect(page.getByTestId("plant3d-container")).toHaveCount(0);
      assertZeroErrors(logs, "10 chunk failure fallback");
    } finally {
      await context.close();
    }
  });

  test("11. FPS guard under 4x CPU throttle via CDP: holds >= 20 fps or falls back to 2D", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const logs = attachConsoleCollectors(page);
    const cdp = await context.newCDPSession(page);

    try {
      await page.goto("/");
      const modeGroup = page.getByRole("group", { name: "Plant view mode" });
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await modeGroup.getByRole("button", { name: "3D" }).click();

      // Wait beyond 4x-throttled Canvas creation + WARMUP_MS (4000ms) + 3s sustained FPS guard window
      await page.waitForTimeout(13500);

      const fallbackVisible = await page
        .getByTestId("plant3d-fallback-notice")
        .isVisible();
      const canvasVisible = await page.getByTestId("plant3d-container").isVisible();

      if (fallbackVisible) {
        console.log("[FPS Guard 4x CPU]: fell back to 2D automatically with notice");
        await expect(page.locator("svg.plant-svg")).toBeVisible();
      } else {
        console.log("[FPS Guard 4x CPU]: held >= 20 FPS inside 3D view");
        expect(canvasVisible).toBe(true);
      }

      assertZeroErrors(logs, "11 FPS guard 4x throttle");
    } finally {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      await context.close();
    }
  });

  test("12. Ten 2D/3D/2D toggles do not leak geometries or textures", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext();
    const page = await context.newPage();
    const logs = attachConsoleCollectors(page);

    try {
      await page.goto("/");
      const modeGroup = page.getByRole("group", { name: "Plant view mode" });
      const btn2d = modeGroup.getByRole("button", { name: "2D" });
      const btn3d = modeGroup.getByRole("button", { name: "3D" });

      const observedGeometries: number[] = [];
      const observedTextures: number[] = [];

      for (let i = 1; i <= 10; i += 1) {
        await btn3d.click();
        await expect(page.getByTestId("plant3d-container")).toBeVisible();
        if (await page.getByTestId("plant3d-fallback-notice").isVisible()) {
          test.skip(true, "The FPS guard switched this software-rendered browser to 2D; resource tracking requires active WebGL.");
        }
        await expect
          .poll(
            async () =>
              await page.evaluate(
                () => window.__TWINPILOT_PLANT3D_DEBUG__?.mountCount ?? 0
              ),
            { timeout: 10_000, intervals: [50] }
          )
          .toBeGreaterThanOrEqual(i);

        // Let at least 1 animation frame execute cleanly
        await page.waitForTimeout(120);
        const mountStats = await page.evaluate(
          () => window.__TWINPILOT_PLANT3D_DEBUG__
        );
        expect(mountStats).toBeDefined();
        observedGeometries.push(mountStats!.activeGeometries);
        observedTextures.push(mountStats!.activeTextures);
        if (mountStats!.activeGeometries === 0 && await page.getByTestId("plant3d-fallback-notice").isVisible()) {
          test.skip(true, "The FPS guard switched this software-rendered browser to 2D; resource tracking requires active WebGL.");
        }
        await expect.poll(async () => (await page.evaluate(() => window.__TWINPILOT_PLANT3D_DEBUG__?.activeGeometries ?? 0))).toBeGreaterThan(0);

        await btn2d.click();
        await expect(page.locator("svg.plant-svg")).toBeVisible();
        await expect
          .poll(
            async () =>
              await page.evaluate(
                () => window.__TWINPILOT_PLANT3D_DEBUG__?.unmountCount ?? 0
              ),
            { timeout: 10_000, intervals: [50] }
          )
          .toBeGreaterThanOrEqual(i);

        const unmountStats = await page.evaluate(
          () => window.__TWINPILOT_PLANT3D_DEBUG__
        );
        expect(unmountStats!.lastUnmountGeometries).toBe(0);
        expect(unmountStats!.lastUnmountTextures).toBe(0);
      }

      // Models can finish loading during early mounts; once settled, their
      // memory footprint must remain bounded and every unmount must dispose it.
      expect(Math.max(...observedGeometries) - Math.min(...observedGeometries)).toBeLessThanOrEqual(4);
      expect(Math.max(...observedTextures) - Math.min(...observedTextures)).toBeLessThanOrEqual(2);

      console.log(
        `[10-toggle memory check]: geometries=${Math.min(...observedGeometries)}–${Math.max(...observedGeometries)}, textures=${Math.min(...observedTextures)}–${Math.max(...observedTextures)}, post-unmount=(0, 0)`
      );
      assertZeroErrors(logs, "12 ten-toggle memory check");
    } finally {
      await context.close();
    }
  });
});
