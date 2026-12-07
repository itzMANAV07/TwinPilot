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
      // Keep the demo's seeded drift event outside this UX suite so approval
      // prerequisites stay deterministic across the longer browser flow.
      tickRateHz: 1,
    });
  });

  test.afterAll(async () => {
    if (servers) {
      await servers.stop();
    }
  });

  test("01. Responsive grid, stacked mobile order (Plant/Ask/Compare/Decide), horizontal strip, and zero overflow across all 4 viewports", async ({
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
        expect(layout.left!.width).toBeGreaterThan(0);
        const rightCol = await page
          .locator(".right-column")
          .evaluate((el) => el.getBoundingClientRect().width);
        expect(rightCol).toBeGreaterThan(0);
        expect(layout.plantRatio).toBeGreaterThan(1.2);
        expect(layout.plantRatio).toBeLessThan(2.6);
      } else {
        // Horizontal readout strip preserved even on 390x844
        expect(layout.stripCards[0].left).toBeLessThan(layout.stripCards[1].left);
        expect(layout.stripCards[1].left).toBeLessThan(layout.stripCards[2].left);
        // Stacked order: Live cell -> Ask -> Compare -> Decide
        expect(layout.plant!.top).toBeLessThan(layout.ask!.top);
        expect(layout.ask!.top).toBeLessThan(layout.compare!.top);
        expect(layout.compare!.top).toBeLessThan(layout.decide!.top);
      }
    }
  });

  test("02. Textarea wraps & auto-grows, example chips persist query across reload, and tabs retain state", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 15_000 });

    const chip = page.getByRole("button", { name: "Rush Order +25%" });
    await expect(chip).toBeVisible();
    await chip.click();

    const textarea = page.locator("#nl-query-input");
    await expect(textarea).toHaveValue(
      "Rush order plus 25 percent"
    );
    const initialHeight = await textarea.evaluate(
      (el: HTMLTextAreaElement) => el.clientHeight
    );
    await textarea.fill(
      "Rush order plus 25 percent and move the batch to off-peak overnight so energy cost drops while the deadline stays achievable. ".repeat(2)
    );
    await expect.poll(() => textarea.evaluate((el: HTMLTextAreaElement) => el.clientHeight)).toBeGreaterThan(initialHeight);
    const boxMetrics = await textarea.evaluate((el: HTMLTextAreaElement) => ({
      height: el.clientHeight,
      scrollHeight: el.scrollHeight,
    }));
    expect(boxMetrics.height).toBeGreaterThan(initialHeight);
    expect(boxMetrics.height).toBeGreaterThanOrEqual(84);
    expect(boxMetrics.height).toBeLessThanOrEqual(126);

    // Query persists across reload
    await page.reload();
    await expect(page.locator("#nl-query-input")).toHaveValue(
      /Rush order plus 25 percent/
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

  test("03. Retry a failed comparison, review the three plans, approve once, and verify the ledger", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 15_000 });

    await page.getByRole("button", { name: "Open scenario simulator dock" }).click();
    const dueSlider = page.getByRole("slider", { name: "Hours until the order is due" });
    await dueSlider.focus();
    await dueSlider.press("End");
    await page.getByRole("button", { name: "Apply demo setup" }).click();
    await expect(page.locator(".demo-setup-result")).toContainText("due in 72h");
    await page.getByRole("button", { name: "Close scenario simulator" }).click();

    const query = page.locator("#nl-query-input");
    await query.fill("Rush order plus 25 percent");
    await page.route("**/scenario/compile", (route) =>
      route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "TEMP_UNAVAILABLE", message: "Compiler temporarily busy" }) })
    );
    await page.getByRole("button", { name: "Compare plans", exact: true }).click();
    const errCard = page.locator(".step-ask .error-card");
    await expect(errCard).toContainText("Compiler temporarily busy");
    await page.unroute("**/scenario/compile");
    await errCard.getByRole("button", { name: "Retry" }).click();

    const comparePanel = page.locator('section[aria-label="Compare plans"]');
    const progress = comparePanel.locator(".progress-banner");
    await expect(progress).toBeVisible({ timeout: 10_000 });
    await expect(progress).toHaveCount(0, { timeout: 60_000 });
    await expect(comparePanel.locator(".plan-review")).toBeVisible({ timeout: 60_000 });
    await expect(comparePanel.getByText("Current plan", { exact: true }).first()).toBeVisible();
    await expect(comparePanel.locator('[data-status="recommended"]')).toBeVisible();
    await expect(comparePanel.getByText("Units by deadline", { exact: true }).first()).toBeVisible();
    await expect(comparePanel.getByText("Typical delivery:", { exact: false })).toHaveCount(0);
    await expect(comparePanel.getByText("Press risk", { exact: true }).first()).toBeVisible();
    await expect(comparePanel.getByText("Energy cost", { exact: true }).first()).toBeVisible();
    await expect(comparePanel.locator(".decision-takeaway")).toContainText(
      /Vs your change|Your change is the recommendation/
    );
    await expect(comparePanel.locator(".ai-insight-teaser, .ai-insight-details")).toHaveCount(0);

    const detailsButton = comparePanel.getByRole("button", { name: /Details/ });
    await detailsButton.click();
    await expect(comparePanel.locator(".compare-details-drawer")).toBeVisible();

    const decideHeader = page.locator('section[aria-label="Approve"] button.step-header');
    if (await decideHeader.getAttribute("aria-expanded") !== "true") await decideHeader.click();
    const ackBox = page.getByRole("checkbox", { name: "I have read the trust warnings" });
    if (await ackBox.isVisible()) await ackBox.check();
    const approve = page.getByRole("button", { name: "Approve", exact: true });
    await expect(approve).toBeEnabled();
    await approve.click();
    await expect(page.locator(".approve-panel .success-box")).toContainText(/Work Order Created: wo_/);
    await expect(page.getByRole("button", { name: "Work Order Issued", exact: true })).toBeDisabled();

    await page.getByRole("button", { name: "Ledger", exact: true }).click();
    const ledger = page.locator('section[aria-label="Audit Ledger"]');
    await expect(ledger).toBeVisible();
    await ledger.getByRole("button", { name: "Verify", exact: true }).click();
    await expect(ledger.locator(".success-box")).toContainText("CHAIN VERIFIED");
  });

  test("04. Empty ledger state, Block banner with API next step, toasts, and axe accessibility scan across all 3 tabs", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByText("WS: LIVE")).toBeVisible({ timeout: 15_000 });

    // 1. Axe scan on Cockpit (healthy state + 3D + inspector open)
    await page.getByRole("group", { name: "Plant view mode" }).getByRole("button", { name: "3D" }).click();
    await page.getByTestId("plant3d-container").waitFor({ state: "visible" });
    await page.getByTestId("plant3d-autorotate-btn").click();
    await page.getByTestId("plant3d-label-PRS1").click();
    await expect(page.getByTestId("plant3d-inspector")).toBeVisible();

    const axeCockpit = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .exclude("canvas")
      .analyze();
    expect(axeCockpit.violations).toEqual([]);

    // 2. Shock -> Toast + Block banner + Trust drawer with R chart
    await page.getByRole("button", { name: "Open scenario simulator dock" }).click();
    await page
      .locator('section[aria-label="Scenario simulator dock"]')
      .getByRole("button", { name: "Inject Drift", exact: true })
      .click();
    await expect(page.getByTestId("toast-item").first()).toContainText(
      "Drift injected"
    );

    await expect(page.locator(".unverified-banner")).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.locator(".unverified-banner")).toContainText(
      /before approving|relying on this forecast/i
    );

    const trustBtn = page.locator("button.trust-trigger-pill");
    await expect(trustBtn).toContainText(/Envelope Lockout|Advisory Caution/);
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

    // Recalibration can update the temperature fit or refuse an update when
    // the post-drift sample is not ready. Both outcomes must be explicit.
    const simulator = page.locator('section[aria-label="Scenario simulator dock"]');
    await simulator.getByRole("button", { name: "Recalibrate Twin" }).click();
    const recalibration = simulator.locator(".recal-readout");
    await expect(recalibration).toBeVisible();
    await expect(recalibration).toContainText("Temperature fit:");
    await expect(recalibration).toContainText(/post-drift ticks/);
    const rollback = simulator.getByRole("button", { name: "Rollback", exact: true });
    if (await rollback.isEnabled()) {
      await rollback.click();
      await expect(simulator).toContainText("Rollback complete");
    }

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

  test("06. Keyboard plan selection respects a live safety lockout", async ({
    page,
  }) => {
    test.setTimeout(120_000);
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
    const firstExChip = page.getByRole("button", { name: "Rush Order +25%" });
    await tabUntilFocused(async () =>
      await firstExChip.evaluate((el) => document.activeElement === el)
    );
    await page.keyboard.press("ArrowRight");
    const offPeakChip = page.getByRole("button", { name: "Shift Batch to Off-Peak" });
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

    const comparison = page.locator('section[aria-label="Compare plans"]');
    await expect(comparison.locator(".plan-review")).toBeVisible({ timeout: 60_000 });
    // Select the current, safe plan while finalists are still being verified.
    // The recommendation label can vary with the deadline score.
    const currentPlan = comparison.getByRole("button", { name: "Choose Current plan", exact: true });
    await expect(currentPlan).toBeVisible();
    await currentPlan.focus();
    await page.keyboard.press("Enter");
    await expect(comparison.getByRole("button", { name: "Selected Current plan", exact: true })).toBeVisible();

    const ackBox = page.getByRole("checkbox", {
      name: "I have read the trust warnings",
    });
    if (await ackBox.isVisible()) {
      await tabUntilFocused(async () =>
        await ackBox.evaluate((el) => document.activeElement === el)
      );
      await page.keyboard.press("Space");
    }

    const decideHeader = page.locator('section[aria-label="Approve"] button.step-header');
    if (await decideHeader.getAttribute("aria-expanded") !== "true") await decideHeader.click();
    const approveBtn = page.getByRole("button", { name: "Approve", exact: true });
    if (await approveBtn.isDisabled()) {
      // The previous test intentionally injects drift. Selection remains
      // keyboard accessible, but approval must stay locked until trust recovers.
      const disabledReason = page.locator(".approve-disabled-reason");
      await expect(disabledReason).toBeVisible();
      await expect(disabledReason).toContainText(
        /trust|drift|sensor|telemetry|safety|blocked|review/i
      );
      return;
    }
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
