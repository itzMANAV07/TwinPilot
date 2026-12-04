import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { startTwinPilotServers, type RunningServers } from "./serverHarness";

const VIEWPORTS = [
  { name: "1920x1080", width: 1920, height: 1080, stacked: false },
  { name: "1366x768", width: 1366, height: 768, stacked: false },
  { name: "1024x768", width: 1024, height: 768, stacked: true },
  { name: "390x844", width: 390, height: 844, stacked: true },
] as const;

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    overflow.scrollWidth,
    `Horizontal overflow at ${label}: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`
  ).toBeLessThanOrEqual(overflow.innerWidth);
}

test.describe("Step 16 UX, Responsiveness, and A11y Checks", () => {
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

  test("01. Responsive grid, stacked mobile order (Ask/Plant/Compare/Decide), horizontal strip, and zero overflow across all 4 viewports", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 15_000 });

    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(150);
      await assertNoHorizontalOverflow(page, vp.name);

      const layout = await page.evaluate(() => {
        const left = document.querySelector("aside.left-column")?.getBoundingClientRect();
        const ask = document.querySelector('section[aria-label="Ask a what-if"]')?.getBoundingClientRect();
        const plant = document.querySelector('section[aria-label="Live plant telemetry"]')?.getBoundingClientRect();
        const compare = document.querySelector('section[aria-label="Compare plans"]')?.getBoundingClientRect();
        const decide = document.querySelector('section[aria-label="Approve"]')?.getBoundingClientRect();
        const stripCards = Array.from(
          document.querySelectorAll(".rail-card-stack .readout-card")
        ).map((el) => el.getBoundingClientRect());
        const plantBox = document
          .querySelector(".plant-screen")
          ?.getBoundingClientRect();
        return {
          left,
          ask,
          plant,
          compare,
          decide,
          stripCards,
          plantRatio:
            plantBox && plantBox.height > 0 ? plantBox.width / plantBox.height : 0,
        };
      });

      expect(layout.left).toBeTruthy();
      expect(layout.ask).toBeTruthy();
      expect(layout.plant).toBeTruthy();
      expect(layout.compare).toBeTruthy();
      expect(layout.decide).toBeTruthy();
      expect(layout.stripCards).toHaveLength(3);

      if (!vp.stacked) {
        expect(Math.round(layout.left!.width)).toBe(220);
        const rightCol = await page
          .locator(".right-column")
          .evaluate((el) => el.getBoundingClientRect().width);
        expect(Math.round(rightCol)).toBe(360);
        expect(layout.plantRatio).toBeGreaterThan(1.9);
        expect(layout.plantRatio).toBeLessThan(2.6);
      } else {
        // Horizontal readout strip preserved even on 390x844
        expect(layout.stripCards[0].left).toBeLessThan(layout.stripCards[1].left);
        expect(layout.stripCards[1].left).toBeLessThan(layout.stripCards[2].left);
        // Stacked order: Ask -> Plant -> Compare -> Decide
        expect(layout.ask!.top).toBeLessThan(layout.plant!.top);
        expect(layout.plant!.top).toBeLessThan(layout.compare!.top);
        expect(layout.compare!.top).toBeLessThan(layout.decide!.top);
      }
    }
  });

  test("02. Textarea wraps & auto-grows, example chips persist query across reload, and tabs retain state", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 15_000 });

    const chip = page.getByRole("button", {
      name: "Delay press maintenance 36 hours and run 15 percent faster",
    });
    await expect(chip).toBeVisible();
    await chip.click();

    const textarea = page.locator("#nl-query-input");
    await expect(textarea).toHaveValue(
      "Delay press maintenance 36 hours and run 15 percent faster"
    );
    const initialHeight = await textarea.evaluate(
      (el: HTMLTextAreaElement) => el.clientHeight
    );
    await textarea.fill(
      "Delay press maintenance 36 hours and run 15 percent faster and shift the batch to off-peak overnight window so peak grid demand charges drop and rush order completes cleanly"
    );
    const boxMetrics = await textarea.evaluate((el: HTMLTextAreaElement) => ({
      height: el.clientHeight,
      scrollHeight: el.scrollHeight,
    }));
    expect(boxMetrics.height).toBeGreaterThan(initialHeight);
    expect(boxMetrics.height).toBeGreaterThanOrEqual(84);
    expect(boxMetrics.scrollHeight).toBeLessThanOrEqual(boxMetrics.height + 4);

    // Query persists across reload
    await page.reload();
    await expect(page.locator("#nl-query-input")).toHaveValue(
      /Delay press maintenance 36 hours and run 15 percent faster/
    );

    // Tab state preserved when switching Cockpit <-> Ledger <-> Validation
    await page.getByRole("group", { name: "Plant view mode" }).getByRole("button", { name: "3D" }).click();
    await expect(page.getByTestId("plant3d-container")).toBeVisible();

    await page.getByRole("button", { name: "Ledger", exact: true }).click();
    await expect(page.locator(".cockpit-layout")).toBeHidden();
    await page.getByLabel("Filter ledger by event type").selectOption("shock");
    await page.getByRole("button", { name: "Validation", exact: true }).click();
    await expect(page.locator(".cockpit-layout")).toBeHidden();
    await expect(page.getByRole("region", { name: "Validation results" })).toBeVisible();

    await page.getByRole("button", { name: "Ledger", exact: true }).click();
    await expect(page.locator(".cockpit-layout")).toBeHidden();
    await expect(page.getByLabel("Filter ledger by event type")).toHaveValue("shock");

    await page.getByRole("button", { name: "Cockpit", exact: true }).click();
    await expect(page.locator(".cockpit-layout")).toBeVisible();
    await expect(page.getByTestId("plant3d-container")).toBeVisible();
  });

  test("03. Disabled Approve reason, Cancel wait, Compare ranges/bars, Verify ledger, Approve double-press blocked, Details dock, and Error Retry", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 15_000 });

    const approveBtn = page.getByRole("button", { name: "Approve", exact: true });
    await expect(approveBtn).toBeDisabled();
    await expect(page.locator(".approve-disabled-reason")).toContainText(
      /Not run yet/
    );

    // Error card with Retry button when /scenario/compile fails temporarily
    await page.locator("#nl-query-input").fill("Move the batch to off-peak");
    await page.route("**/scenario/compile", (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          code: "TEMP_UNAVAILABLE",
          message: "Compiler temporarily busy",
        }),
      })
    );
    await page.getByRole("button", { name: "Compare plans", exact: true }).click();
    const errCard = page.locator(".step-ask .error-card");
    await expect(errCard).toBeVisible();
    await expect(errCard).toContainText("Compiler temporarily busy");
    await expect(errCard).toContainText("TEMP_UNAVAILABLE");

    await page.unroute("**/scenario/compile");
    await errCard.getByRole("button", { name: "Retry" }).click();
    await expect(errCard).toHaveCount(0);

    // Cancel planner run stops client waiting cleanly
    await page.locator("#nl-query-input").fill("Rush order plus 25 percent");
    await page.getByRole("button", { name: "Compare plans" }).click();
    const progressBanner = page.locator(".progress-banner");
    await expect(progressBanner).toBeVisible({ timeout: 10_000 });
    await expect(progressBanner).toContainText(/Checking your plan/);
    await expect(progressBanner).toContainText(/% complete/);
    await page.getByTestId("cancel-run-btn").click();
    await expect(page.getByText(/Stopped waiting for results/)).toBeVisible();

    // Run full rush-order comparison
    await page
      .getByRole("button", {
        name: "Delay press maintenance 36 hours and run 15 percent faster",
      })
      .click();
    await page.getByRole("button", { name: "Compare plans" }).click();

    const comparePanel = page.locator('section[aria-label="Compare plans"]');
    await expect(comparePanel.locator(".branch-card")).toHaveCount(3, {
      timeout: 30_000,
    });

    const firstCard = comparePanel.locator(".branch-card").first();
    await expect(firstCard.locator(".branch-ontime-nowrap")).toHaveCSS(
      "white-space",
      "nowrap"
    );
    await expect(firstCard).toContainText(/% on time, range \d+ to \d+%/);
    await expect(firstCard).toContainText(/% breakdown risk, range \d+ to \d+%/);
    await expect(firstCard).toContainText(/Units by due time/);
    await expect(firstCard).toContainText(/Energy cost/);
    await expect(firstCard).toContainText(/cost units/);
    await expect(firstCard).toContainText("Saved demo results");

    // Bottom Details dock has ScenarioSpec, Gate rules, Outcome Spread, extra KPIs, Alternatives, Explainer
    const detailsDockBtn = page.locator(
      'section[aria-label="Details"] button.dock-toggle'
    );
    await detailsDockBtn.click();
    const detailsDock = page.locator('section[aria-label="Details"]');
    await expect(detailsDock).toContainText("Compiled ScenarioSpec");
    await expect(detailsDock).toContainText("Outcome Spread");
    await expect(detailsDock).toContainText("Unplanned downtime");
    await expect(detailsDock).toContainText("Decision Brief (Explainer Text)");
    await expect(detailsDock).toContainText("Alternatives Scatter & Table");
    await detailsDockBtn.click();

    // Approve Recommended and verify double-press prevention + Verify ledger flow
    const ackBox = page.getByRole("checkbox", {
      name: "I have read the trust warnings",
    });
    if (await ackBox.isVisible()) {
      await ackBox.check();
    }
    await expect(approveBtn).toBeEnabled();
    await approveBtn.click();

    await expect(
      page.locator(".approve-panel .success-box")
    ).toContainText(/Work Order Created: wo_/);
    const issuedBtn = page.getByRole("button", {
      name: "Work Order Issued",
      exact: true,
    });
    await expect(issuedBtn).toBeDisabled();
    await expect(page.locator(".approve-disabled-reason")).toContainText(
      /Already approved/
    );

    await page.getByRole("button", { name: "Verify ledger" }).click();
    const ledgerSection = page.locator('section[aria-label="Audit Ledger"]');
    await expect(ledgerSection).toBeVisible();
    await expect(ledgerSection.locator(".success-box")).toContainText(
      "CHAIN VERIFIED"
    );

    const payloadToggle = ledgerSection
      .getByRole("button", { name: "Show payload" })
      .first();
    await payloadToggle.click();
    await expect(ledgerSection.locator(".json-pre-compact").first()).toBeVisible();
  });

  test("04. Empty ledger state, Block banner with API next step, toasts, and axe accessibility scan across all 3 tabs", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 15_000 });

    // 1. Axe scan on Cockpit (healthy state + 3D + inspector open)
    await page.getByRole("group", { name: "Plant view mode" }).getByRole("button", { name: "3D" }).click();
    await page.getByTestId("plant3d-container").waitFor({ state: "visible" });
    await page.getByTestId("plant3d-chip-PRS1").click();
    await expect(page.getByTestId("plant3d-inspector")).toBeVisible();

    const axeCockpit = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .exclude("canvas")
      .analyze();
    expect(axeCockpit.violations).toEqual([]);

    // 2. Shock -> Toast + Block banner + Trust drawer with R chart
    const demoToggle = page.locator(
      'section[aria-label="Demo controls"] button.dock-toggle'
    );
    await demoToggle.click();
    await page
      .locator('section[aria-label="Demo controls"]')
      .getByRole("button", { name: "Inject Drift", exact: true })
      .click();
    await expect(page.getByTestId("toast-item").first()).toContainText(
      "Drift injected"
    );

    await expect(page.locator(".unverified-banner")).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.locator(".unverified-banner")).toContainText(
      "UNVERIFIED, advisory only"
    );
    await expect(page.locator(".unverified-banner")).toContainText("Next step:");

    const trustBtn = page.locator("button.trust-trigger-pill");
    await expect(trustBtn).toContainText("Unverified");
    await trustBtn.click();
    const drawer = page.locator("#model-health-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer.locator(".r-chart-box svg")).toBeVisible();
    await expect(page.getByText("DRIFT FLAG ACTIVE")).toBeVisible({
      timeout: 20_000,
    });

    const axeDrawer = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .exclude("canvas")
      .analyze();
    expect(axeDrawer.violations).toEqual([]);

    // Recalibrate to recover & show toast with before/after residual
    await page
      .locator('section[aria-label="Demo controls"]')
      .getByRole("button", { name: "Recalibrate Twin" })
      .click();
    await expect(page.getByTestId("toast-item").last()).toContainText(
      /Twin recalibrated/
    );
    await expect(page.getByTestId("toast-item").last()).toContainText(
      /Residual [0-9.]+ → [0-9.]+ °C/
    );

    // Rollback toast & 5s auto-dismiss check
    await page
      .locator('section[aria-label="Demo controls"]')
      .getByRole("button", { name: "Rollback", exact: true })
      .click();
    await expect(page.getByTestId("toast-item").last()).toContainText(
      /Twin parameters rolled back|Rollback/
    );
    await expect(page.getByTestId("toast-item")).toHaveCount(0, {
      timeout: 8_000,
    });

    // Restore calibrated trust state so subsequent tests start Pass/Warn
    await page
      .locator('section[aria-label="Demo controls"]')
      .getByRole("button", { name: "Recalibrate Twin" })
      .click();
    await expect(page.getByTestId("toast-item").last()).toContainText(
      /Twin recalibrated/
    );

    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);

    // 3. Axe scan on Ledger & Validation tabs
    await page.getByRole("button", { name: "Ledger", exact: true }).click();
    await expect(page.getByRole("region", { name: "Audit Ledger" })).toBeVisible();
    const axeLedger = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(axeLedger.violations).toEqual([]);

    await page.getByRole("button", { name: "Validation", exact: true }).click();
    await expect(
      page.getByRole("region", { name: "Validation results" })
    ).toBeVisible();
    const axeValidation = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(axeValidation.violations).toEqual([]);
  });

  test("05. WebSocket drop shows Reconnecting pill & greys live values, then restores automatically", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const NativeWS = window.WebSocket;
      const instances: WebSocket[] = [];
      (window as unknown as { __dropWsForTest?: () => void }).__dropWsForTest =
        () => {
          for (const ws of instances) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.close();
            }
          }
        };
      window.WebSocket = class extends NativeWS {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          instances.push(this);
        }
      } as typeof WebSocket;
    });

    await page.goto("/");
    await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => {
      (window as unknown as { __dropWsForTest?: () => void }).__dropWsForTest?.();
    });

    await expect(page.getByText("WS: Reconnecting")).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.locator(".rail-card-stack")).toHaveClass(
      /live-reconnecting/
    );

    // Automatic reconnect restores LIVE state
    await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator(".rail-card-stack")).not.toHaveClass(
      /live-reconnecting/
    );
  });

  test("06. Keyboard-only complete flow and arrow-key chip navigation", async ({
    page,
  }) => {
    const tabUntilFocused = async (
      targetTestIdOrRole: () => Promise<boolean>
    ) => {
      for (let i = 0; i < 40; i++) {
        if (await targetTestIdOrRole()) return;
        await page.keyboard.press("Tab");
      }
      throw new Error("Target control was not reachable via Tab key navigation");
    };

    await page.goto("/");
    await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 15_000 });

    // Arrow key navigation on machine selector chips + Enter + Esc
    const firstChip = page.getByTestId("plant3d-chip-CNC1");
    await firstChip.focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId("plant3d-chip-PRS1")).toBeFocused();
    await page.keyboard.press("Enter");
    const prsInspector = page.getByRole("region", { name: "PRS1 inspector" });
    await expect(prsInspector).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(prsInspector).toHaveCount(0);

    // Tab cleanly through Step 1 controls -> Example chip -> Run -> Step 3 Approve
    const firstExChip = page.getByRole("button", {
      name: "Delay press maintenance 36 hours and run 15 percent faster",
    });
    await tabUntilFocused(async () =>
      await firstExChip.evaluate((el) => document.activeElement === el)
    );
    await page.keyboard.press("ArrowRight");
    const offPeakChip = page.getByRole("button", {
      name: "Move the batch to off-peak",
    });
    await expect(offPeakChip).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#nl-query-input")).toHaveValue(
      "Move the batch to off-peak"
    );

    const runBtn = page.getByRole("button", { name: "Compare plans" });
    await tabUntilFocused(async () =>
      await runBtn.evaluate((el) => document.activeElement === el)
    );
    await page.keyboard.press("Enter");

    await expect(
      page.locator('section[aria-label="Compare plans"] .branch-card')
    ).toHaveCount(3, { timeout: 30_000 });

    const ackBox = page.getByRole("checkbox", {
      name: "I have read the trust warnings",
    });
    if (await ackBox.isVisible()) {
      await tabUntilFocused(async () =>
        await ackBox.evaluate((el) => document.activeElement === el)
      );
      await page.keyboard.press("Space");
    }

    const approveBtn = page.getByRole("button", { name: "Approve", exact: true });
    await expect(approveBtn).toBeEnabled();
    await tabUntilFocused(async () =>
      await approveBtn.evaluate((el) => document.activeElement === el)
    );
    await page.keyboard.press("Enter");

    await expect(
      page.locator(".approve-panel .success-box")
    ).toContainText(/Work Order Created: wo_/, { timeout: 10_000 });
  });
});

test.describe("Empty Ledger State (Fresh DB)", () => {
  let servers: RunningServers;

  test.beforeAll(async () => {
    servers = await startTwinPilotServers({
      enableWebsockets: true,
      warmStart: false,
      tickRateHz: 5,
    });
  });

  test.afterAll(async () => {
    if (servers) {
      await servers.stop();
    }
  });

  test("07. Empty Ledger renders 'No decisions recorded yet'", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 15_000 });
    await page.getByRole("button", { name: "Ledger", exact: true }).click();
    await expect(
      page.getByRole("region", { name: "Audit Ledger" })
    ).toContainText("No decisions recorded yet");
  });
});
