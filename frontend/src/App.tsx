import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  WS_TELEMETRY_URL,
  applyDemoSetup,
  approveWorkOrder,
  compileScenario,
  fetchHealth,
  fetchScenarioProgress,
  fetchState,
  recalibrateTwin,
  rollbackTwin,
  runScenario,
  toggleVirtualSensor,
  triggerShock,
} from "./api/client";
import { ApprovePanel, DemoControlsDock } from "./components/ActionControls";
import { BranchDiffDeck } from "./components/BranchDiffDeck";
import { DetailsDock } from "./components/DetailsDock";
import {
  ErrorCard,
  ToastRegion,
  type ToastItem,
} from "./components/FeedbackUi";
import { HeaderTrust } from "./components/HeaderTrust";
import { LedgerTab } from "./components/LedgerTab";
import { LeftPlantRail, PlantMonitor } from "./components/PlantMonitor";
import { ScenarioPlanner } from "./components/ScenarioPlanner";
import type { ScenarioStarter } from "./components/scenarioStarters";
import { ValidationTab } from "./components/ValidationTab";
import type { SemanticTone } from "./components/statusUtils";
import type {
  AssetId,
  BranchResult,
  CompileResponse,
  DemoSetupRequest,
  DemoSetupResponse,
  HealthResponse,
  OverallTrustStatus,
  ProgressResponse,
  RecalibrateResponse,
  ResidualPoint,
  RollbackResponse,
  RunResponse,
  ScenarioSpec,
  ShockResponse,
  StateResponse,
  TelemetryFrame,
  TrustChip,
  WorkOrder,
  WsTelemetryMessage,
} from "./types/api";
import { SCENARIO_BOUNDS } from "./types/api";
import {
  formatGroupedInt,
  toFriendlyError,
  type FriendlyErrorInfo,
} from "./utils/format";

const LAST_QUERY_STORAGE_KEY = "twinpilot.lastQuery";

const INITIAL_SPEC: ScenarioSpec = {
  scenario_id: "manual_001",
  decision_type: "combined",
  asset_id: "PRS1",
  shift_hours: SCENARIO_BOUNDS.shift_hours.defaultValue,
  speed_multiplier: SCENARIO_BOUNDS.speed_multiplier.defaultValue,
  batch_offset_hours: SCENARIO_BOUNDS.batch_offset_hours.defaultValue,
  order_quantity_delta_pct: SCENARIO_BOUNDS.order_quantity_delta_pct.defaultValue,
  horizon_hours: SCENARIO_BOUNDS.horizon_hours.defaultValue,
  source_text: "",
};

const DEFAULT_R_CHIPS: TrustChip[] = [
  {
    name: "R",
    label: "Residual health",
    status: "n/a",
    score: null,
    reason: "waiting for data",
    active: false,
  },
  {
    name: "E",
    label: "Envelope coverage",
    status: "n/a",
    score: null,
    reason: "waiting for data",
    active: false,
  },
  {
    name: "D",
    label: "Surrogate agreement",
    status: "n/a",
    score: null,
    reason: "D=n/a",
    active: false,
  },
];

function readSavedQuery(): string {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage.getItem(LAST_QUERY_STORAGE_KEY) ?? "";
    }
  } catch {
    // Ignore storage unavailability safely
  }
  return "";
}

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<"cockpit" | "ledger" | "validation">(
    "cockpit"
  );
  const [ledgerVerifyTrigger, setLedgerVerifyTrigger] = useState(0);
  const [demoDockOpen, setDemoDockOpen] = useState(false);
  const toggleDemoDock = useCallback(() => setDemoDockOpen((open) => !open), []);
  const [expandedSteps, setExpandedSteps] = useState<{
    step1: boolean;
    step2: boolean;
    step3: boolean;
  }>({
    step1: true,
    step2: true,
    step3: false,
  });

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [stateData, setStateData] = useState<StateResponse | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [wsProbeKey, setWsProbeKey] = useState(0);
  const [liveFrames, setLiveFrames] = useState<Partial<Record<AssetId, TelemetryFrame>>>({});
  const [rHistory, setRHistory] = useState<ResidualPoint[]>([]);
  const [globalError, setGlobalError] = useState<FriendlyErrorInfo | null>(null);

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(1);
  const toastTimersRef = useRef<Map<number, number>>(new Map());

  const [queryText, setQueryTextState] = useState<string>(readSavedQuery);
  const setQueryText = useCallback((nextText: string) => {
    setQueryTextState(nextText);
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.setItem(LAST_QUERY_STORAGE_KEY, nextText);
      }
    } catch {
      // Ignore storage failures cleanly
    }
  }, []);

  const [manualSpec, setManualSpec] = useState<ScenarioSpec>(INITIAL_SPEC);
  const [compileResult, setCompileResult] = useState<CompileResponse | null>(null);
  const [compiling, setCompiling] = useState(false);
  const [compileError, setCompileError] = useState<FriendlyErrorInfo | null>(null);

  const [runResponse, setRunResponse] = useState<RunResponse | null>(null);
  const [progress, setProgress] = useState<ProgressResponse | null>(null);
  const [running, setRunning] = useState(false);
  const [runElapsedMs, setRunElapsedMs] = useState(0);
  const [lastRunWallMs, setLastRunWallMs] = useState<number | null>(null);
  const [runError, setRunError] = useState<FriendlyErrorInfo | null>(null);
  const [cancelNotice, setCancelNotice] = useState<string | null>(null);
  const [selectedBranchId, setSelectedBranchId] = useState<string>("");
  const runAbortRef = useRef<AbortController | null>(null);

  const [shockBusy, setShockBusy] = useState<string | null>(null);
  const [shockResult, setShockResult] = useState<ShockResponse | null>(null);
  const [shockError, setShockError] = useState<FriendlyErrorInfo | null>(null);

  const [demoSetupBusy, setDemoSetupBusy] = useState(false);
  const [demoSetupResult, setDemoSetupResult] = useState<DemoSetupResponse | null>(null);
  const [demoSetupError, setDemoSetupError] = useState<FriendlyErrorInfo | null>(null);

  const [recalBusy, setRecalBusy] = useState(false);
  const [recalResult, setRecalResult] = useState<RecalibrateResponse | null>(null);
  const [recalError, setRecalError] = useState<FriendlyErrorInfo | null>(null);

  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [rollbackAvailable, setRollbackAvailable] = useState(false);
  const [rollbackResult, setRollbackResult] = useState<RollbackResponse | null>(null);
  const [rollbackError, setRollbackError] = useState<FriendlyErrorInfo | null>(null);

  const [approveBusy, setApproveBusy] = useState(false);
  const [approvedOrder, setApprovedOrder] = useState<WorkOrder | null>(null);
  const [approveError, setApproveError] = useState<FriendlyErrorInfo | null>(null);

  const [virtualBusy, setVirtualBusy] = useState(false);
  const [virtualError, setVirtualError] = useState<FriendlyErrorInfo | null>(null);

  const dismissToast = useCallback((id: number) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (tone: SemanticTone, title: string, detail?: string) => {
      const id = toastIdRef.current++;
      setToasts((prev) => [...prev.slice(-3), { id, tone, title, detail }]);
      const timer = window.setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 5000);
      toastTimersRef.current.set(id, timer);
    },
    []
  );

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const lastWsFlagsRef = useRef<{
    drift: boolean;
    healthy: boolean;
    rStatus: string;
    tick: number;
  }>({
    drift: false,
    healthy: true,
    rStatus: "",
    tick: -1,
  });

  const syncHealthAndState = useCallback(async () => {
    try {
      const [h, st] = await Promise.all([fetchHealth(), fetchState()]);
      setHealth(h);
      setStateData(st);
      setLiveFrames(st.latest_frames);
      setRHistory(st.r_history);
      setGlobalError(null);
    } catch (err) {
      setGlobalError(
        toFriendlyError(err, "Unable to connect to the TwinPilot backend service.")
      );
    }
  }, []);

  useEffect(() => {
    void syncHealthAndState();
  }, [syncHealthAndState]);

  useEffect(() => {
    if (!wsConnected) return;
    const freshnessTimer = window.setInterval(() => {
      void fetchHealth().then(setHealth).catch(() => undefined);
    }, 1500);
    return () => window.clearInterval(freshnessTimer);
  }, [wsConnected]);

  // Fallback live polling when WebSocket cannot connect (e.g. uvicorn without websockets extra)
  useEffect(() => {
    if (wsConnected) return;
    const pollId = window.setInterval(() => {
      void syncHealthAndState();
    }, 600);
    return () => window.clearInterval(pollId);
  }, [wsConnected, syncHealthAndState]);

  useEffect(() => {
    let closedByCleanup = false;
    let reconnectTimer: number | null = null;
    let ws: WebSocket | null = null;
    let hasEverOpened = false;

    const connect = () => {
      if (closedByCleanup) return;
      let openedThisAttempt = false;
      try {
        ws = new WebSocket(WS_TELEMETRY_URL);
      } catch {
        setWsConnected(false);
        return;
      }

      ws.onopen = () => {
        openedThisAttempt = true;
        hasEverOpened = true;
        if (!closedByCleanup) {
          setWsConnected(true);
          void syncHealthAndState();
        }
      };

      ws.onmessage = (event) => {
        if (closedByCleanup) return;
        try {
          const msg = JSON.parse(String(event.data)) as WsTelemetryMessage;
          setLiveFrames(msg.frames);
          setHealth((prev) =>
            prev
              ? {
                  ...prev,
                  tick: msg.tick,
                  drift_flag: msg.drift_flag,
                  sensor_healthy: msg.sensor_healthy,
                }
              : prev
          );

          const rChip = msg.r_chip;
          if (rChip && rChip.score !== null) {
            const point: ResidualPoint = {
              tick: msg.frame_tick,
              r_value: rChip.score,
              status:
                rChip.status === "n/a"
                  ? "Pass"
                  : (rChip.status as OverallTrustStatus),
              event_marker: null,
              tag_errors: {},
            };
            setRHistory((prev) => {
              if (prev.length > 0 && prev[prev.length - 1].tick === point.tick) {
                return prev;
              }
              const next = [...prev, point];
              return next.length > 300 ? next.slice(next.length - 300) : next;
            });
          }

          const last = lastWsFlagsRef.current;
          const nextRStatus = rChip ? String(rChip.status) : last.rStatus;
          const flagChanged =
            last.tick >= 0 &&
            (last.drift !== msg.drift_flag || last.healthy !== msg.sensor_healthy);
          const rStatusChanged =
            last.tick >= 0 &&
            last.rStatus !== "" &&
            nextRStatus !== "" &&
            last.rStatus !== nextRStatus &&
            (nextRStatus === "Warn" ||
              nextRStatus === "Block" ||
              last.rStatus === "Warn" ||
              last.rStatus === "Block");
          lastWsFlagsRef.current = {
            drift: msg.drift_flag,
            healthy: msg.sensor_healthy,
            rStatus: nextRStatus,
            tick: msg.tick,
          };
          if (flagChanged || rStatusChanged) {
            void fetchState()
              .then((st) => {
                if (!closedByCleanup) {
                  setStateData(st);
                  setRHistory(st.r_history);
                }
              })
              .catch(() => {
                // Silent background refresh ignore; WS remains connected
              });
          }
        } catch {
          // Ignore malformed WS frame safely
        }
      };

      ws.onclose = () => {
        if (closedByCleanup) return;
        setWsConnected(false);
        if (openedThisAttempt || hasEverOpened) {
          reconnectTimer = window.setTimeout(connect, 1500);
        }
      };

      ws.onerror = () => {
        // Closed handler settles fallback cleanly without uncaught noise
      };
    };

    const onWindowOnline = () => {
      if (!closedByCleanup && (!ws || ws.readyState === WebSocket.CLOSED)) {
        connect();
      }
    };
    window.addEventListener("online", onWindowOnline);

    connect();
    return () => {
      closedByCleanup = true;
      window.removeEventListener("online", onWindowOnline);
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      if (ws) {
        ws.close();
      }
    };
  }, [wsProbeKey, syncHealthAndState]);

  const executeRun = useCallback(
    async (
      spec: ScenarioSpec,
      requestContext?: Pick<
        CompileResponse,
        "request_supported" | "message" | "operator_guidance"
      >
    ) => {
      if (runAbortRef.current) {
        runAbortRef.current.abort();
      }
      const controller = new AbortController();
      runAbortRef.current = controller;
      let stopped = false;

      setRunning(true);
      setRunError(null);
      setCancelNotice(null);
      setApprovedOrder(null);
      setApproveError(null);
      setExpandedSteps((prev) => ({ ...prev, step2: true }));
      setProgress({
        scenario_id: spec.scenario_id,
        phase: "Phase A",
        runs_done: 0,
        runs_total: requestContext?.request_supported === false ? 100 : 660,
        completed: false,
        budget_exceeded: false,
        partial_branches: [],
      });

      const started = performance.now();
      setRunElapsedMs(0);
      const timerId = window.setInterval(() => {
        setRunElapsedMs(performance.now() - started);
      }, 100);
      const pollId = window.setInterval(() => {
        void fetchScenarioProgress(spec.scenario_id)
          .then((prog) => {
            if (!stopped && !controller.signal.aborted) {
              setProgress(prog);
            }
          })
          .catch(() => {
            // Progress may lag by 1 tick before first callback fires
          });
      }, 180);

      try {
        const res = await runScenario(spec, controller.signal, {
          request_supported: requestContext?.request_supported ?? true,
          request_message: requestContext?.message ?? "",
          operator_guidance: requestContext?.operator_guidance ?? "",
        });
        stopped = true;
        window.clearInterval(timerId);
        window.clearInterval(pollId);
        if (controller.signal.aborted) return;

        setRunResponse(res);
        setProgress((prev) => ({
          scenario_id: res.scenario_id,
          phase: "Complete",
          runs_done: prev?.runs_total ?? 660,
          runs_total: prev?.runs_total ?? 660,
          completed: true,
          budget_exceeded: res.budget_exceeded,
          partial_branches: res.branches,
        }));
        setSelectedBranchId(res.recommended_plan.branch_id);
        setLastRunWallMs(performance.now() - started);
        await syncHealthAndState();
      } catch (err) {
        stopped = true;
        window.clearInterval(timerId);
        window.clearInterval(pollId);
        setProgress(null);
        if (controller.signal.aborted) {
          setCancelNotice(
            "Stopped waiting for results. Any running backend simulation continues independently."
          );
          return;
        }
        setRunError(
          toFriendlyError(err, "Unable to complete the simulation run.")
        );
      } finally {
        stopped = true;
        window.clearInterval(timerId);
        window.clearInterval(pollId);
        if (runAbortRef.current === controller) {
          runAbortRef.current = null;
        }
        setRunning(false);
      }
    },
    [syncHealthAndState]
  );

  const handleCancelRun = useCallback(() => {
    if (runAbortRef.current) {
      runAbortRef.current.abort();
      runAbortRef.current = null;
    }
    setRunning(false);
    setProgress(null);
    setCancelNotice(
      "Stopped waiting for results. Any running backend simulation continues independently."
    );
  }, []);

  // Ref-stabilized handlers keep React.memo step panels insulated from 5 Hz telemetry ticks
  const latestStateRef = useRef({
    queryText,
    manualSpec,
    runResponse,
    selectedBranchId,
    wsConnected,
  });
  latestStateRef.current = {
    queryText,
    manualSpec,
    runResponse,
    selectedBranchId,
    wsConnected,
  };

  const handleCompileOnly = useCallback(async (): Promise<CompileResponse | null> => {
    setCompiling(true);
    setCompileError(null);
    try {
      const comp = await compileScenario(latestStateRef.current.queryText);
      setCompileResult(comp);
      if (comp.scenario) {
        setManualSpec(comp.scenario);
      }
      return comp;
    } catch (err) {
      setCompileError(toFriendlyError(err, "Could not compile instruction."));
      return null;
    } finally {
      setCompiling(false);
    }
  }, []);

  const handleCompileAndRun = useCallback(async () => {
    const comp = await handleCompileOnly();
    if (comp?.valid && comp.scenario) {
      await executeRun(comp.scenario, {
        request_supported: comp.request_supported,
        message: comp.message,
        operator_guidance: comp.operator_guidance,
      });
    }
  }, [handleCompileOnly, executeRun]);

  const handleApplyDemoSetup = useCallback(async (setup: DemoSetupRequest) => {
    setDemoSetupBusy(true);
    setDemoSetupError(null);
    setApprovedOrder(null);
    try {
      const result = await applyDemoSetup(setup);
      setDemoSetupResult(result);
      setRunResponse(null);
      setProgress(null);
      setRunError(null);
      setSelectedBranchId("");
      await syncHealthAndState();
      pushToast(
        "pass",
        "Demo setup applied",
        `Scenario wear ${Math.round(setup.scenario_press_wear * 100)}% · ${setup.tariff_tier === "auto" ? "current tariff schedule" : `tariff starts ${setup.tariff_tier.replace("_", "-")}`} · order due in ${setup.order_due_hours}h`
      );
    } catch (err) {
      const friendly = toFriendlyError(err, "Unable to apply the demo setup.");
      setDemoSetupError(friendly);
      pushToast("block", "Demo setup failed", friendly.message);
    } finally {
      setDemoSetupBusy(false);
    }
  }, [pushToast, syncHealthAndState]);

  const handleSelectScenarioStarter = useCallback(async (starter: ScenarioStarter) => {
    setQueryText(starter.text);
    if (starter.setup) {
      await handleApplyDemoSetup(starter.setup);
    }
  }, [handleApplyDemoSetup]);

  const handleTriggerShock = useCallback(
    async (
      name: "rush_order" | "peak_tariff" | "inject_drift" | "sensor_fault",
      faultOpts?: {
        fault_type?: "stuck" | "dropout" | "spike";
        clear?: boolean;
      }
    ) => {
      setShockBusy(name);
      setShockError(null);
      setApprovedOrder(null);
      try {
        const res = await triggerShock(name, faultOpts);
        setShockResult(res);
        await syncHealthAndState();
        const label =
          name === "rush_order"
            ? "Rush order applied"
            : name === "peak_tariff"
              ? "Peak tariff scenario"
              : name === "inject_drift"
                ? "Drift injected"
                : faultOpts?.clear
                  ? "Sensor fault cleared"
                  : "Sensor fault injected";
        const peakScenario: ScenarioSpec | null =
          name === "peak_tariff"
            ? {
                ...latestStateRef.current.manualSpec,
                scenario_id: `peak_tariff_${Date.now().toString(36)}`,
                decision_type: "tariff_shift",
                batch_offset_hours: 6,
                source_text:
                  "Move the scheduled batch 6 hours later into the off-peak tariff window",
              }
            : null;
        if (peakScenario) setManualSpec(peakScenario);
        pushToast(
          name === "inject_drift" || (name === "sensor_fault" && !faultOpts?.clear)
            ? "warn"
            : "pass",
          label,
          peakScenario
            ? "Comparing the current batch time with a 6-hour shift into off-peak."
            : `Tick ${formatGroupedInt(res.tick)} · Order ${formatGroupedInt(res.snapshot_summary.order_quantity)} units`
        );
        if (peakScenario) await executeRun(peakScenario);
      } catch (err) {
        const friendly = toFriendlyError(err, `Failed to apply shock ${name}.`);
        setShockError(friendly);
        pushToast("block", "Shock failed", friendly.message);
      } finally {
        setShockBusy(null);
      }
    },
    [syncHealthAndState, pushToast, executeRun]
  );

  const handleRecalibrate = useCallback(async () => {
    setRecalBusy(true);
    setRecalError(null);
    setRollbackResult(null);
    try {
      const res = await recalibrateTwin(true);
      setRecalResult(res);
      if (res.accepted) setRollbackAvailable(true);
      setRHistory(res.r_history);
      await syncHealthAndState();
      pushToast(
        res.accepted ? "pass" : "warn",
        res.accepted ? "Twin recalibrated" : "Recalibration check completed",
        `Residual ${res.temp_residual_before.toFixed(3)} → ${res.temp_residual_after.toFixed(3)} °C (${res.residual_improvement_pct.toFixed(1)}% improvement)`
      );
    } catch (err) {
      const friendly = toFriendlyError(err, "Recalibration was refused.");
      setRecalError(friendly);
      pushToast("block", "Recalibration failed", friendly.message);
      await syncHealthAndState();
    } finally {
      setRecalBusy(false);
    }
  }, [syncHealthAndState, pushToast]);

  const handleRollback = useCallback(async () => {
    setRollbackBusy(true);
    setRollbackError(null);
    try {
      const res = await rollbackTwin();
      setRollbackResult(res);
      if (res.rolled_back) setRollbackAvailable(false);
      await syncHealthAndState();
      pushToast(
        res.rolled_back ? "pass" : "warn",
        res.rolled_back ? "Twin parameters rolled back" : "Rollback notice",
        res.rolled_back
          ? `Bias ${res.restored_theta.temp_bias_c.toFixed(3)} °C, wear ${res.restored_theta.wear_multiplier.toFixed(3)}`
          : res.reason
      );
    } catch (err) {
      const friendly = toFriendlyError(err, "Rollback failed.");
      setRollbackError(friendly);
      pushToast("block", "Rollback failed", friendly.message);
    } finally {
      setRollbackBusy(false);
    }
  }, [syncHealthAndState, pushToast]);

  const handleApprove = useCallback(
    async (operatorName: string, acknowledgedWarnings: boolean) => {
      const currentRun = latestStateRef.current.runResponse;
      if (!currentRun) return;
      setApproveBusy(true);
      setApproveError(null);
      try {
        const wo = await approveWorkOrder({
          scenario_id: currentRun.scenario_id,
          branch_id:
            latestStateRef.current.selectedBranchId ||
            currentRun.recommended_plan.branch_id,
          operator: operatorName,
          acknowledged_warnings: acknowledgedWarnings,
          notes: "Approved from TwinPilot cockpit",
        });
        setApprovedOrder(wo);
        pushToast(
          "pass",
          "Work order issued",
          `${wo.work_order_id} (${wo.branch_label})`
        );
      } catch (err) {
        setApproveError(
          toFriendlyError(err, "Backend refused work-order approval.")
        );
      } finally {
        setApproveBusy(false);
      }
    },
    [pushToast]
  );

  const handleToggleVirtualSensor = useCallback(
    async (enabled: boolean) => {
      setVirtualBusy(true);
      setVirtualError(null);
      try {
        await toggleVirtualSensor(enabled);
        await syncHealthAndState();
      } catch (err) {
        setVirtualError(
          toFriendlyError(err, "Unable to toggle virtual sensor.")
        );
      } finally {
        setVirtualBusy(false);
      }
    },
    [syncHealthAndState]
  );

  const handleSelectBranch = useCallback((branchId: string) => {
    setSelectedBranchId(branchId);
    setExpandedSteps((prev) => ({ ...prev, step3: true }));
  }, []);

  const handleRefreshState = useCallback(() => {
    void syncHealthAndState();
    if (!latestStateRef.current.wsConnected) {
      setWsProbeKey((k) => k + 1);
    }
  }, [syncHealthAndState]);

  const toggleStep1 = useCallback(
    () => setExpandedSteps((prev) => ({ ...prev, step1: !prev.step1 })),
    []
  );
  const toggleStep2 = useCallback(
    () => setExpandedSteps((prev) => ({ ...prev, step2: !prev.step2 })),
    []
  );
  const toggleStep3 = useCallback(
    () => setExpandedSteps((prev) => ({ ...prev, step3: !prev.step3 })),
    []
  );
  const handleVerifyLedger = useCallback(() => {
    setActiveTab("ledger");
    setLedgerVerifyTrigger((n) => n + 1);
  }, []);

  const selectedBranch: BranchResult | null = runResponse
    ? runResponse.branches.find((b) => b.branch_id === selectedBranchId) ??
      runResponse.recommended_plan
    : null;

  const activeChips =
    runResponse?.trust_summary.chips ?? stateData?.trust_chips ?? DEFAULT_R_CHIPS;
  const mergedChips = activeChips.map((chip) => {
    if (chip.name === "R" && stateData) {
      const liveR = stateData.trust_chips.find((c) => c.name === "R");
      return liveR ?? chip;
    }
    return chip;
  });

  const liveTrustStatus: OverallTrustStatus = stateData?.trust_status ?? "Pass";
  const displayOverallStatus: OverallTrustStatus = (() => {
    const rank: Record<OverallTrustStatus, number> = {
      Pass: 0,
      Warn: 1,
      Block: 2,
    };
    const runStatus = runResponse?.trust_summary.status ?? "Pass";
    return rank[liveTrustStatus] >= rank[runStatus] ? liveTrustStatus : runStatus;
  })();

  const trustReady = stateData !== null;
  const [stableTrustStatus, setStableTrustStatus] = useState<OverallTrustStatus | null>(null);
  const stableTrustStatusRef = useRef<OverallTrustStatus | null>(null);
  useEffect(() => {
    if (!trustReady) return;
    const rank: Record<OverallTrustStatus, number> = { Pass: 0, Warn: 1, Block: 2 };
    const current = stableTrustStatusRef.current;
    if (current === null || rank[displayOverallStatus] >= rank[current]) {
      stableTrustStatusRef.current = displayOverallStatus;
      setStableTrustStatus(displayOverallStatus);
      return;
    }
    const timer = window.setTimeout(() => {
      stableTrustStatusRef.current = displayOverallStatus;
      setStableTrustStatus(displayOverallStatus);
    }, 2600);
    return () => window.clearTimeout(timer);
  }, [displayOverallStatus, trustReady]);
  const cockpitTrustStatus = stableTrustStatus ?? displayOverallStatus;
  const telemetryStale = (health?.stale_ticks ?? 0) > 10;

  const displayPolicyReason =
    liveTrustStatus === "Block"
      ? stateData?.trust_policy_reason ?? ""
      : runResponse?.trust_summary.policy_reason ??
        stateData?.trust_policy_reason ??
        "";

  const compileMatchesRun =
    !compileResult ||
    (compileResult.scenario !== null &&
      runResponse !== null &&
      compileResult.scenario.scenario_id === runResponse.scenario_id);

  const activeGateResult = compileMatchesRun
    ? (selectedBranch?.gate_result ?? compileResult?.gate_precheck ?? null)
    : (compileResult?.gate_precheck ?? null);

  return (
    <div className="app-shell">
      <HeaderTrust
        health={health}
        wsConnected={wsConnected}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        trustChips={mergedChips}
        overallStatus={cockpitTrustStatus}
        trustReady={trustReady}
        heuristicIndex={
          stateData?.trust_index ?? runResponse?.trust_summary.index ?? 0
        }
        heuristicLabel={
          stateData?.trust_index_label ??
          runResponse?.trust_summary.index_label ??
          "heuristic, not calibrated"
        }
        policyReason={displayPolicyReason}
        driftFlag={Boolean(
          stateData?.snapshot.drift_active ||
          stateData?.drift_flag ||
          health?.drift_flag
        )}
        consecutiveNonPassTicks={stateData?.consecutive_non_pass_ticks ?? 0}
        sensorHealth={stateData?.sensor_health ?? null}
        rHistory={rHistory}
        lastCompilePath={compileResult?.compile_path ?? null}
        onRefreshState={handleRefreshState}
        onToggleDemoDock={toggleDemoDock}
      />

      {globalError && (
        <ErrorCard error={globalError} onRetry={handleRefreshState} />
      )}

      {health?.ledger_verified === false && (
        <div className="error-box" role="alert">
          Audit ledger verification failed on startup:{" "}
          {health.ledger_verify_reason ?? "hash chain check failed"}.
        </div>
      )}

      <ToastRegion toasts={toasts} onDismiss={dismissToast} />

      <div className="cockpit-layout" hidden={activeTab !== "cockpit"}>
        <main className="cockpit-main-grid">
          <section className="plant-workspace" aria-label="Live cell workspace">
            <LeftPlantRail
              snapshot={stateData?.snapshot ?? null}
              summary={stateData?.snapshot_summary ?? null}
              frames={liveFrames}
              activeGateResult={activeGateResult}
              wsConnected={wsConnected}
            />
            <PlantMonitor
              snapshot={stateData?.snapshot ?? null}
              summary={stateData?.snapshot_summary ?? null}
              frames={liveFrames}
              overallTrustStatus={cockpitTrustStatus}
              trustPolicyReason={displayPolicyReason}
              sensorHealth={stateData?.sensor_health ?? null}
              activeGateResult={activeGateResult}
              runResponse={runResponse}
              progress={progress}
              running={running}
              wsConnected={wsConnected}
              hidden={activeTab !== "cockpit"}
            />
          </section>

          <section className="decision-workspace" aria-label="Plan comparison and decision">
            <div className="right-column steps-stack">
            <ScenarioPlanner
              expanded={expandedSteps.step1}
              hasRun={Boolean(runResponse)}
              onExpand={toggleStep1}
              queryText={queryText}
              onQueryTextChange={setQueryText}
              onSelectStarter={handleSelectScenarioStarter}
              demoSetupBusy={demoSetupBusy}
              compileResult={compileResult}
              compiling={compiling}
              running={running}
              compileError={compileError}
              runError={runError}
              onCompileAndRun={handleCompileAndRun}
            />
            </div>

            <BranchDiffDeck
            expanded={expandedSteps.step2}
            onExpand={toggleStep2}
            runResponse={runResponse}
            compileResult={
              compileResult?.scenario?.scenario_id === runResponse?.scenario_id
                ? compileResult
                : null
            }
            progress={progress}
            running={running}
            cancelNotice={cancelNotice}
            runError={runError}
            onCancelRun={handleCancelRun}
            onRetryRun={handleCompileAndRun}
            selectedBranchId={selectedBranchId}
            onSelectBranch={handleSelectBranch}
          />

            <ApprovePanel
            expanded={expandedSteps.step3}
            onExpand={toggleStep3}
            selectedBranch={selectedBranch}
            requestSupported={runResponse?.request_supported ?? true}
            running={running}
            telemetryStale={telemetryStale}
            liveTrustStatus={liveTrustStatus}
            liveTrustReason={stateData?.trust_policy_reason ?? ""}
            approveBusy={approveBusy}
            approvedOrder={approvedOrder}
            approveError={approveError}
            onApprove={handleApprove}
            onVerifyLedger={handleVerifyLedger}
          />
          </section>
        </main>

        <div className="bottom-docks">
          <DemoControlsDock
            open={demoDockOpen}
            onToggleOpen={toggleDemoDock}
            setupBusy={demoSetupBusy}
            setupResult={demoSetupResult}
            setupError={demoSetupError}
            onApplyDemoSetup={handleApplyDemoSetup}
            driftFlag={Boolean(
              stateData?.snapshot.drift_active || stateData?.drift_flag
            )}
            sensorHealthy={stateData?.sensor_health.healthy ?? true}
            virtualSensorActive={Boolean(
              stateData?.virtual_sensor_active ??
                health?.virtual_sensor_active ??
                true
            )}
            virtualBusy={virtualBusy}
            virtualError={virtualError}
            shockBusy={shockBusy}
            shockResult={shockResult}
            shockError={shockError}
            recalBusy={recalBusy}
            recalResult={recalResult}
            recalError={recalError}
            rollbackBusy={rollbackBusy}
            rollbackAvailable={rollbackAvailable}
            rollbackResult={rollbackResult}
            rollbackError={rollbackError}
            onTriggerShock={handleTriggerShock}
            onRecalibrate={handleRecalibrate}
            onRollback={handleRollback}
            onToggleVirtualSensor={handleToggleVirtualSensor}
          />

          <DetailsDock
            activeGateResult={activeGateResult}
            gateSourceLabel={
              compileMatchesRun && selectedBranch
                ? "Run Verdict"
                : "Compile Pre-check"
            }
            rHistory={rHistory}
            runResponse={runResponse}
            running={running}
            runElapsedMs={runElapsedMs}
            lastRunWallMs={lastRunWallMs}
            selectedBranchId={selectedBranchId}
            onSelectBranch={handleSelectBranch}
          />
        </div>
      </div>

      <div hidden={activeTab !== "ledger"}>
        <LedgerTab
          active={activeTab === "ledger"}
          verifyTriggerCount={ledgerVerifyTrigger}
        />
      </div>

      <div hidden={activeTab !== "validation"}>
        <ValidationTab active={activeTab === "validation"} />
      </div>
    </div>
  );
};

export default App;
