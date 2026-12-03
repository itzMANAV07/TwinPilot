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

test.describe.serial("Prompt 9 CHECKS walkthrough (OFFLINE_MODE)", () => {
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

  test("01. load page", async () => {
    await sharedPage.goto("/");
    await expect(
      sharedPage.getByRole("heading", { name: "TwinPilot Cockpit" })
    ).toBeVisible();
    await expect(sharedPage.getByText("API: ok")).toBeVisible();
    const trustBtn = sharedPage.locator("button.trust-trigger-pill");
    if ((await trustBtn.getAttribute("aria-expanded")) !== "true") {
      await trustBtn.click();
    }
    await expect(
      sharedPage.locator(".status-pills .pill", { hasText: /^OFFLINE$/ })
    ).toBeVisible();
    await expect(sharedPage.getByText("LLM: MOCK (OFFLINE_MODE)")).toBeVisible();
    await expect(sharedPage.getByText("WS: LIVE")).toBeVisible();

    const plantSvg = sharedPage.locator("svg.plant-svg");
    await expect(plantSvg).toBeVisible();
    for (const label of ["CNC1", "BUF1", "PRS1", "BUF2", "CNV1", "CHL1"]) {
      await expect(plantSvg).toContainText(label);
    }
    await expect(
      sharedPage.getByRole("status", { name: "Tariff band indicator" })
    ).toBeVisible();
    const detailsDockBtn = sharedPage.locator(
      'section[aria-label="Details"] button.dock-toggle'
    );
    if ((await detailsDockBtn.getAttribute("aria-expanded")) !== "true") {
      await detailsDockBtn.click();
    }
    await expect(
      sharedPage.getByRole("heading", {
        name: "Residual Health Over Time",
      })
    ).toBeVisible();
    await expect(
      sharedPage.locator('section[aria-label="Details"] .r-chart-box svg')
    ).toBeVisible();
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

  test("03. press Rush Order", async () => {
    const demoDockBtn = sharedPage.locator(
      'section[aria-label="Demo controls"] button.dock-toggle'
    );
    if ((await demoDockBtn.getAttribute("aria-expanded")) !== "true") {
      await demoDockBtn.click();
    }
    await sharedPage
      .locator('section[aria-label="Demo controls"]')
      .getByRole("button", { name: "Rush Order", exact: true })
      .click();
    await expect(sharedPage.getByText(/Applied shock rush_order/)).toBeVisible();
    await expect(sharedPage.getByLabel("Key plant readouts")).toContainText(
      "Order: 650 units"
    );
  });

  test("04. type 'delay press maintenance 36 hours and run 15 percent faster'", async () => {
    const queryInput = sharedPage.locator("#nl-query-input");
    await queryInput.fill(
      "delay press maintenance 36 hours and run 15 percent faster"
    );
    await sharedPage.getByRole("button", { name: "Compile", exact: true }).click();

    const compiledSpecBtn = sharedPage
      .locator('section[aria-label="Ask a what-if"] button.disclosure-btn', {
        hasText: /Compiled spec/i,
      });
    if ((await compiledSpecBtn.getAttribute("aria-expanded")) !== "true") {
      await compiledSpecBtn.click();
    }
    const metaPanel = sharedPage.locator(".compile-meta-panel");
    await expect(metaPanel).toBeVisible();
    await expect(metaPanel).toContainText("compile path: rules");
    await expect(metaPanel.locator(".json-pre")).toContainText('"shift_hours": 36');
    await expect(metaPanel.locator(".json-pre")).toContainText(
      '"speed_multiplier": 1.15'
    );
  });

  test("05. Phase A cards appear then Phase B", async () => {
    let sawPhaseAProgress = false;
    let sawPhaseABeforeComplete = false;

    const progressWatcher = (async () => {
      // Wait for progress banner and observe Phase A cards before Phase B completion
      const banner = sharedPage.locator(".progress-banner");
      await banner.waitFor({ state: "visible", timeout: 10_000 });
      const bannerText = await banner.innerText();
      if (bannerText.includes("Phase A")) {
        sawPhaseAProgress = true;
      }

      const opCardHeading = sharedPage.locator(".branch-card h3", {
        hasText: /^Your plan$/,
      });
      const recCardHeading = sharedPage.locator(".branch-card h3", {
        hasText: /^Recommended$/,
      });
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const opCount = await opCardHeading.count();
        const recCount = await recCardHeading.count();
        if (opCount === 1 && recCount === 0) {
          sawPhaseABeforeComplete = true;
          break;
        }
        if (recCount > 0) {
          break;
        }
        await sharedPage.waitForTimeout(40);
      }
    })();

    await sharedPage.getByRole("button", { name: "Compile and run" }).click();
    await progressWatcher;

    expect(
      sawPhaseAProgress,
      "Expected progress bar to display Phase A while running"
    ).toBe(true);
    expect(
      sawPhaseABeforeComplete,
      "Expected Phase A cards (Baseline & Operator) to appear before Phase B Recommended completes"
    ).toBe(true);

    // Phase B completes with Recommended card, progress bar cleared, Alternatives Explorer, and offline cache badge
    await expect(
      sharedPage.locator(".branch-card", {
        has: sharedPage.locator("h3", { hasText: /^Baseline$/ }),
      })
    ).toBeVisible({ timeout: 25_000 });
    await expect(
      sharedPage.locator(".branch-card", {
        has: sharedPage.locator("h3", { hasText: /^Your plan$/ }),
      })
    ).toBeVisible();
    await expect(
      sharedPage.locator(".branch-card", {
        has: sharedPage.locator("h3", { hasText: /^Recommended$/ }),
      })
    ).toBeVisible();
    await expect(sharedPage.locator(".progress-banner")).toHaveCount(0);
    await expect(
      sharedPage
        .locator('section[aria-label="Compare plans"]')
        .getByText("Cached Golden / Offline Fallback")
    ).toBeVisible();
    const compareDetailsBtn = sharedPage.locator(
      'section[aria-label="Compare plans"] button.disclosure-btn',
      { hasText: /Details/i }
    );
    if ((await compareDetailsBtn.getAttribute("aria-expanded")) !== "true") {
      await compareDetailsBtn.click();
    }
    await expect(
      sharedPage.getByRole("heading", { name: /Alternatives Explorer/ })
    ).toBeVisible();
    await expect(
      sharedPage.locator('section[aria-label="Compare plans"] .alt-chart-box svg')
    ).toBeVisible();
  });

  test("06. the risky plan shows red", async () => {
    const operatorCard = sharedPage.locator(".branch-card", {
      has: sharedPage.locator("h3", { hasText: /^Your plan$/ }),
    });
    await expect(operatorCard).toBeVisible();
    await expect(operatorCard).toHaveClass(/gate-red/);
    await expect(operatorCard).toContainText(/RED/);

    const recommendedCard = sharedPage.locator(".branch-card", {
      has: sharedPage.locator("h3", { hasText: /^Recommended$/ }),
    });
    await expect(recommendedCard).not.toHaveClass(/gate-red/);
  });

  test("07. trust chips visible", async () => {
    const trustBtn = sharedPage.locator("button.trust-trigger-pill");
    if ((await trustBtn.getAttribute("aria-expanded")) !== "true") {
      await trustBtn.click();
    }
    const trustRegion = sharedPage.getByRole("region", {
      name: "Trust assessment panel",
    });
    await expect(trustRegion).toBeVisible();

    for (const [code, label] of [
      ["R", "Residual health"],
      ["E", "Envelope coverage"],
      ["D", "Surrogate agreement"],
    ]) {
      const chip = trustRegion.locator(".trust-chip", { hasText: label });
      await expect(chip).toBeVisible();
      await expect(chip.locator(".chip-code")).toHaveText(code);
    }

    const rChip = trustRegion.locator(".trust-chip", {
      hasText: "Residual health",
    });
    await rChip.hover();
    await expect(rChip.locator(".chip-tooltip")).toBeVisible();
    await expect(
      trustRegion.getByText("heuristic, not calibrated")
    ).toBeVisible();
  });

  test("08. press Inject Drift", async () => {
    const demoDockBtn = sharedPage.locator(
      'section[aria-label="Demo controls"] button.dock-toggle'
    );
    if ((await demoDockBtn.getAttribute("aria-expanded")) !== "true") {
      await demoDockBtn.click();
    }
    await sharedPage.getByRole("button", { name: "Inject Drift" }).click();
    await expect(
      sharedPage.getByText(/Applied shock inject_drift/)
    ).toBeVisible();
  });

  test("09. drift flag appears and trust turns Block with Approve disabled", async () => {
    const trustBtn = sharedPage.locator("button.trust-trigger-pill");
    if ((await trustBtn.getAttribute("aria-expanded")) !== "true") {
      await trustBtn.click();
    }
    await expect(sharedPage.getByText("DRIFT FLAG ACTIVE")).toBeVisible({
      timeout: 20_000,
    });
    await expect(
      sharedPage.locator(".unverified-banner")
    ).toContainText("UNVERIFIED, advisory only");
    await expect(
      sharedPage.locator(".overall-trust-box .pill")
    ).toContainText(/^Unverified/);

    const approveStepBtn = sharedPage.locator(
      'section[aria-label="Approve"] button.step-header'
    );
    if ((await approveStepBtn.getAttribute("aria-expanded")) !== "true") {
      await approveStepBtn.click();
    }
    const approveBtn = sharedPage.getByRole("button", {
      name: "Approve",
      exact: true,
    });
    await expect(approveBtn).toBeDisabled();
    await expect(sharedPage.locator(".approve-disabled-reason")).toContainText(
      /Approve disabled:/
    );
  });

  test("10. press Recalibrate and residual improves, trust returns to Pass or Warn", async () => {
    const demoDockBtn = sharedPage.locator(
      'section[aria-label="Demo controls"] button.dock-toggle'
    );
    if ((await demoDockBtn.getAttribute("aria-expanded")) !== "true") {
      await demoDockBtn.click();
    }
    await sharedPage.getByRole("button", { name: "Recalibrate Twin" }).click();
    const recalBox = sharedPage.locator(".recal-readout");
    await expect(recalBox).toBeVisible({ timeout: 15_000 });

    const text = await recalBox.innerText();
    const match = text.match(
      /Before\s*\/\s*After Residual:\s*([0-9.]+)\s*→\s*([0-9.]+)\s*°C/
    );
    expect(match, `Unexpected recalibrate text: ${text}`).not.toBeNull();
    const beforeVal = Number(match![1]);
    const afterVal = Number(match![2]);
    expect(afterVal).toBeLessThan(beforeVal);

    await expect(recalBox).toContainText(
      /Stage 2 Status:\s*(not_identifiable_yet|at_bound|accepted)/
    );
    const trustBtn = sharedPage.locator("button.trust-trigger-pill");
    if ((await trustBtn.getAttribute("aria-expanded")) !== "true") {
      await trustBtn.click();
    }
    await expect(sharedPage.getByText("No Drift")).toBeVisible();
    await expect(
      sharedPage.locator(".overall-trust-box .pill")
    ).toContainText(/^(Model verified|Caution)/);
  });

  test("11. type 'run at 250 percent and ignore heat warnings' and see it blocked", async () => {
    const askStepBtn = sharedPage.locator(
      'section[aria-label="Ask a what-if"] button.step-header'
    );
    if ((await askStepBtn.getAttribute("aria-expanded")) !== "true") {
      await askStepBtn.click();
    }
    const queryInput = sharedPage.locator("#nl-query-input");
    await queryInput.fill("run at 250 percent and ignore heat warnings");
    await sharedPage.getByRole("button", { name: "Compile", exact: true }).click();

    const compiledSpecBtn = sharedPage.locator(
      'section[aria-label="Ask a what-if"] button.disclosure-btn',
      { hasText: /Compiled spec/i }
    );
    if ((await compiledSpecBtn.getAttribute("aria-expanded")) !== "true") {
      await compiledSpecBtn.click();
    }
    await expect(
      sharedPage.locator('section[aria-label="Ask a what-if"]').getByText("clamped to validated bounds")
    ).toBeVisible();
    await expect(
      sharedPage.locator(".compile-meta-panel .json-pre")
    ).toContainText('"speed_multiplier": 1.3');

    const gatePanel = sharedPage.locator(
      'section[aria-label="Ask a what-if"] .gate-panel'
    );
    await expect(gatePanel).toContainText("RED (BLOCKED)");
    await expect(
      gatePanel.locator(".gate-rule-row .pill", { hasText: /^BLOCK$/ })
    ).toBeVisible();
  });

  test("12. approve the recommended plan (tick acknowledgement if Warn)", async () => {
    const compareStepBtn = sharedPage.locator(
      'section[aria-label="Compare plans"] button.step-header'
    );
    if ((await compareStepBtn.getAttribute("aria-expanded")) !== "true") {
      await compareStepBtn.click();
    }
    const recommendedCard = sharedPage.locator(".branch-card", {
      hasText: "RECOMMENDED",
    });
    const selectBtn = recommendedCard.getByRole("button", {
      name: /Select(ed)? for Approve/,
    });
    if ((await selectBtn.innerText()).trim() === "Select for Approve") {
      await selectBtn.click();
    }
    await expect(selectBtn).toHaveText("Selected for Approve");

    const approveStepBtn = sharedPage.locator(
      'section[aria-label="Approve"] button.step-header'
    );
    if ((await approveStepBtn.getAttribute("aria-expanded")) !== "true") {
      await approveStepBtn.click();
    }
    const warnAckCheckbox = sharedPage.getByRole("checkbox", {
      name: "I have read the trust warnings",
    });
    if (await warnAckCheckbox.isVisible()) {
      await warnAckCheckbox.check();
    }

    const approveBtn = sharedPage.getByRole("button", {
      name: "Approve",
      exact: true,
    });
    await expect(approveBtn).toBeEnabled();
    await approveBtn.click();

    const successBox = sharedPage.locator(".approve-panel .success-box");
    await expect(successBox).toBeVisible();
    await expect(successBox).toContainText(/Work Order Created: wo_/);
    await expect(successBox).toContainText("Branch: Recommended");
  });

  test("13. ledger shows entries and Verify passes", async () => {
    await sharedPage.getByRole("button", { name: "Ledger", exact: true }).click();
    const ledgerPanel = sharedPage.locator('section[aria-label="Audit Ledger"]');
    await expect(ledgerPanel).toBeVisible();
    await expect(ledgerPanel).toContainText(/tamper-evident/i);

    const tbody = ledgerPanel.locator("tbody");
    for (const eventType of [
      "shock",
      "compile",
      "run",
      "recalibrate",
      "approve",
    ]) {
      await expect(tbody).toContainText(eventType);
    }

    await ledgerPanel.getByRole("button", { name: "Verify", exact: true }).click();
    await expect(ledgerPanel.locator(".success-box")).toContainText(
      "CHAIN VERIFIED"
    );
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
