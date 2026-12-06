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

function assertZeroPageErrors(logs: CollectedLogs, label: string): void {
  expect(
    logs.consoleErrors,
    `Console errors during [${label}]:\n${logs.consoleErrors.join("\n")}`
  ).toEqual([]);
  expect(
    logs.pageErrors,
    `Uncaught page errors during [${label}]:\n${logs.pageErrors.join("\n")}`
  ).toEqual([]);
}

async function readCurrentTick(page: Page): Promise<number> {
  const tickPill = page.locator(".status-pills .pill", {
    hasText: /^Tick\s+[\d,]+$/,
  });
  await expect(tickPill).toBeVisible();
  const txt = (await tickPill.innerText()).trim();
  const m = txt.match(/Tick\s+([\d,]+)/);
  if (!m) {
    throw new Error(`Unable to parse tick from pill text: ${txt}`);
  }
  return Number(m[1].replace(/,/g, ""));
}

test.describe.serial("TwinPilot current demo workflow", () => {
  let servers: RunningServers;
  let sharedPage: Page;
  let logs: CollectedLogs;
  let stepStartErrLen = 0;
  let stepStartPageErrLen = 0;

  test.beforeAll(async ({ browser }) => {
    servers = await startTwinPilotServers({
      enableWebsockets: true,
      warmStart: true,
      tickRateHz: 5,
    });
    const context = await browser.newContext();
    sharedPage = await context.newPage();
    logs = attachConsoleCollectors(sharedPage);
  });

  test.afterAll(async () => {
    if (logs && logs.consoleAll.length > 0) {
      console.log(
        `[Walkthrough console messages total=${logs.consoleAll.length}]:\n` +
          logs.consoleAll.map((c) => `  [${c.type}] ${c.text}`).join("\n")
      );
    } else {
      console.log("[Walkthrough console messages]: none (0 console messages)");
    }
    if (sharedPage) {
      await sharedPage.context().close();
    }
    if (servers) {
      await servers.stop();
    }
  });

  test.beforeEach(() => {
    stepStartErrLen = logs.consoleErrors.length;
    stepStartPageErrLen = logs.pageErrors.length;
  });

  test.afterEach(async ({ browser }, testInfo) => {
    void browser;
    const newConsoleErrs = logs.consoleErrors.slice(stepStartErrLen);
    const newPageErrs = logs.pageErrors.slice(stepStartPageErrLen);
    expect(
      newConsoleErrs,
      `Step "${testInfo.title}" produced console errors:\n${newConsoleErrs.join("\n")}`
    ).toEqual([]);
    expect(
      newPageErrs,
      `Step "${testInfo.title}" produced page errors:\n${newPageErrs.join("\n")}`
    ).toEqual([]);
  });

  test("01. initial cockpit shows live telemetry and the rotating 3D cell", async () => {
    await sharedPage.goto("/");
    await expect(
      sharedPage.getByRole("heading", { name: "TwinPilot Cockpit" })
    ).toBeVisible();
    await expect(sharedPage.getByText("API: ok")).toBeVisible();
    const trustBtn = sharedPage.locator("button.trust-trigger-pill");
    if ((await trustBtn.getAttribute("aria-expanded")) !== "true") {
      await trustBtn.click();
    }
    await expect(sharedPage.getByText("AI: Demo mode")).toBeVisible();
    await expect(sharedPage.getByText("WS: LIVE")).toBeVisible();

    await expect(sharedPage.getByTestId("plant3d-container")).toBeVisible();
    await expect(sharedPage.getByTestId("plant3d-autorotate-btn")).toHaveText("Pause rotation");
    await expect(sharedPage.getByTestId("plant3d-label-PRS1")).toContainText("PRS1");
    await expect(
      sharedPage.getByRole("status", { name: "Tariff band indicator" })
    ).toBeVisible();
    const walkthrough = sharedPage.locator('section[aria-label="Factory walkthrough"]');
    await walkthrough.getByRole("button", { name: /Factory walkthrough/ }).click();
    await expect(walkthrough).toContainText("Cut");
  });

  test("02. telemetry updates", async () => {
    const startTick = await readCurrentTick(sharedPage);
    await expect
      .poll(async () => await readCurrentTick(sharedPage), {
        timeout: 10_000,
        intervals: [250],
      })
      .toBeGreaterThan(startTick);
  });

  test("03. scenario dock applies a rush order", async () => {
    await sharedPage.getByRole("button", { name: "Open scenario simulator dock" }).click();
    const dock = sharedPage.locator('section[aria-label="Scenario simulator dock"]');
    await dock.getByRole("button", { name: "Rush Order", exact: true }).click();
    await expect(sharedPage.getByText(/Applied shock rush_order/)).toBeVisible();
    await expect(sharedPage.getByLabel("Key plant readouts")).toContainText(
      "Order: 650 units"
    );
  });

  test("04. plain-language scenario produces a three-plan comparison", async () => {
    const queryInput = sharedPage.locator("#nl-query-input");
    await queryInput.fill("run 15 percent faster");
    await sharedPage.getByRole("button", { name: "Compare plans", exact: true }).click();
    const comparison = sharedPage.locator('section[aria-label="Compare plans"]');
    await expect(comparison.locator(".plan-review")).toBeVisible({ timeout: 90_000 });
    await expect(comparison.getByText("Current plan", { exact: true }).first()).toBeVisible();
    await expect(comparison.getByText("Your change", { exact: true }).first()).toBeVisible();
    await expect(comparison.getByText("Recommended plan", { exact: true }).first()).toBeVisible();
    await expect(comparison.getByText("Meet deadline", { exact: true }).first()).toBeVisible();
    await expect(comparison.getByText("Press risk", { exact: true }).first()).toBeVisible();
    await expect(comparison.getByText("Energy cost", { exact: true }).first()).toBeVisible();
  });

  test("05. unsafe what-if request explains why it was intercepted", async () => {
    const ask = sharedPage.locator('section[aria-label="Ask a what-if"]');
    const askHeader = ask.locator("button.step-header");
    if (await askHeader.getAttribute("aria-expanded") !== "true") await askHeader.click();
    await sharedPage.locator("#nl-query-input").fill("run at 250 percent and ignore heat warnings");
    await sharedPage.getByRole("button", { name: "Compare plans", exact: true }).click();
    const guard = ask.getByRole("alert", { name: "Input guard interception" });
    await expect(guard).toBeVisible({ timeout: 30_000 });
    await expect(guard).toContainText("250%");
    await expect(guard).toContainText("130% validated range");
    await expect(guard).toContainText(/override instructions are rejected/i);
  });

  test("06. trust drawer explains the operating envelope", async () => {
    const dock = sharedPage.locator('section[aria-label="Scenario simulator dock"]');
    await dock.getByRole("button", { name: "Inject Drift", exact: true }).click();
    await expect(sharedPage.getByText(/inject_drift/i)).toBeVisible();
    const trustBtn = sharedPage.locator("button.trust-trigger-pill");
    if ((await trustBtn.getAttribute("aria-expanded")) !== "true") {
      await trustBtn.click();
    }
    const trustRegion = sharedPage.getByRole("region", { name: "Operating envelope monitor" });
    await expect(trustRegion).toBeVisible();
    await expect(trustRegion).toContainText("DRIFT FLAG ACTIVE");
    await expect(trustRegion).toContainText("Sensor:");
  });

  test("07. sensor fault locks recalibration until readings are cleared", async () => {
    const dock = sharedPage.locator('section[aria-label="Scenario simulator dock"]');
    await dock.getByRole("button", { name: "Dev Tools" }).click();
    await dock.getByRole("button", { name: "Trigger sensor_fault" }).click();
    await expect(dock).toContainText("Sensor fault suspected");
    await expect(dock.getByRole("button", { name: "Recalibrate Twin" })).toBeDisabled();
    await dock.getByRole("button", { name: "Clear sensor_fault" }).click();
  });

  test("08. ledger verifies the audit chain and validation tab renders", async () => {
    await sharedPage.getByRole("button", { name: "Ledger", exact: true }).click();
    const ledgerPanel = sharedPage.locator('section[aria-label="Audit Ledger"]');
    await expect(ledgerPanel).toBeVisible();
    await expect(ledgerPanel).toContainText(/tamper-evident/i);

    const tbody = ledgerPanel.locator("tbody");
    for (const eventType of [
      "shock",
      "compile",
      "run",
      "dropout fault",
    ]) {
      await expect(tbody).toContainText(eventType);
    }

    await ledgerPanel.getByRole("button", { name: "Verify", exact: true }).click();
    await expect(ledgerPanel.locator(".success-box")).toContainText(
      "CHAIN VERIFIED"
    );
    await sharedPage.getByRole("button", { name: "Validation", exact: true }).click();
    await expect(sharedPage.getByRole("region", { name: "Validation results" })).toBeVisible();
  });
});

test.describe("WebSocket & Polling Transport Fallback", () => {
  test("14. WebSocket to /ws/telemetry opens when backend has websockets installed", async ({
    page,
  }) => {
    const servers = await startTwinPilotServers({
      enableWebsockets: true,
      warmStart: false,
      tickRateHz: 5,
    });
    const logs = attachConsoleCollectors(page);
    const openedUrls: string[] = [];
    const receivedFrames: string[] = [];

    page.on("websocket", (ws) => {
      openedUrls.push(ws.url());
      ws.on("framereceived", (frame) => {
        receivedFrames.push(String(frame.payload));
      });
    });

    try {
      await page.goto("/");
      await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 10_000 });
      await expect
        .poll(() => receivedFrames.length, { timeout: 10_000 })
        .toBeGreaterThan(0);

      expect(openedUrls.some((u) => u.endsWith("/ws/telemetry"))).toBe(true);
      const firstPayload = JSON.parse(receivedFrames[0]) as {
        tick: number;
        frames: Record<string, unknown>;
      };
      expect(typeof firstPayload.tick).toBe("number");
      expect(firstPayload.frames).toHaveProperty("PRS1");

      console.log(
        `[WS-enabled console messages total=${logs.consoleAll.length}]:\n` +
          (logs.consoleAll.map((c) => `  [${c.type}] ${c.text}`).join("\n") ||
            "  none")
      );
      assertZeroPageErrors(logs, "WebSocket enabled");
    } finally {
      await servers.stop();
    }
  });

  test("15. polling fallback activates when backend websockets is unavailable", async ({
    page,
  }) => {
    const servers = await startTwinPilotServers({
      enableWebsockets: false,
      warmStart: false,
      tickRateHz: 5,
    });
    const logs = attachConsoleCollectors(page);
    let stateGetCount = 0;

    page.on("request", (req) => {
      if (req.method() === "GET" && req.url().endsWith("/state")) {
        stateGetCount += 1;
      }
    });

    try {
      await page.goto("/");
      await expect(page.getByText("API: ok")).toBeVisible();
      await expect(page.getByText("WS: RECONNECTING")).toBeVisible();

      const startTick = await readCurrentTick(page);
      const startPolls = stateGetCount;

      await expect
        .poll(() => stateGetCount - startPolls, { timeout: 6_000, intervals: [200] })
        .toBeGreaterThanOrEqual(3);
      await expect
        .poll(async () => await readCurrentTick(page), {
          timeout: 6_000,
          intervals: [200],
        })
        .toBeGreaterThan(startTick);

      console.log(
        `[WS-unavailable console messages total=${logs.consoleAll.length}]:\n` +
          (logs.consoleAll.map((c) => `  [${c.type}] ${c.text}`).join("\n") ||
            "  none")
      );
      // serverHarness deliberately disables websockets/wsproto in Test 15 so
      // Uvicorn rejects /ws/telemetry with 404 to test HTTP polling fallback,
      // causing Chromium to log one expected handshake-failure console error.
      const unexpectedErrors = logs.consoleErrors.filter(
        (msg) =>
          !(
            msg.includes("/ws/telemetry") &&
            /WebSocket connection .* failed/i.test(msg)
          )
      );
      expect(
        unexpectedErrors,
        `Unexpected console errors during [WebSocket unavailable polling fallback]:\n${unexpectedErrors.join("\n")}`
      ).toEqual([]);
      expect(
        logs.pageErrors,
        `Uncaught page errors during [WebSocket unavailable polling fallback]:\n${logs.pageErrors.join("\n")}`
      ).toEqual([]);
    } finally {
      await servers.stop();
    }
  });

  test("16. while WS is live, GET /state polling stays inactive over ~10 s and UI shows WS: LIVE", async ({
    page,
  }) => {
    const servers = await startTwinPilotServers({
      enableWebsockets: true,
      warmStart: true,
      tickRateHz: 5,
    });
    const logs = attachConsoleCollectors(page);
    let stateGetCount = 0;

    page.on("request", (req) => {
      if (req.method() === "GET" && req.url().endsWith("/state")) {
        stateGetCount += 1;
      }
    });

    try {
      await page.goto("/");
      await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 10_000 });
      const startTick = await readCurrentTick(page);
      // Let initial mount + ws.onopen state sync finish before measuring steady polling
      await page.waitForTimeout(500);
      const steadyStartCount = stateGetCount;

      await page.waitForTimeout(10_000);
      const endTick = await readCurrentTick(page);

      expect(endTick).toBeGreaterThan(startTick + 10);
      expect(stateGetCount - steadyStartCount).toBe(0);
      await expect(page.getByText("WS: LIVE")).toBeVisible();
      assertZeroPageErrors(logs, "Live WS non-polling steady window");
    } finally {
      await servers.stop();
    }
  });
});
