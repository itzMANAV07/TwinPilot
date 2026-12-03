import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiClientError,
  WS_TELEMETRY_URL,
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
import { HeaderTrust } from "./components/HeaderTrust";
import { LedgerTab } from "./components/LedgerTab";
import { LeftPlantRail, PlantMonitor } from "./components/PlantMonitor";
import { ScenarioPlanner } from "./components/ScenarioPlanner";
import { ValidationTab } from "./components/ValidationTab";
import type {
  AssetId,
  BranchResult,
  CompileResponse,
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
    reason: "Waiting for /state",
    active: false,
  },
  {
    name: "E",
    label: "Envelope coverage",
    status: "n/a",
    score: null,
    reason: "Waiting for /state",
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

function errText(err: unknown): string {
  if (err instanceof ApiClientError) {
    return `${err.code}: ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<"cockpit" | "ledger" | "validation">(
    "cockpit"
  );
  const [expandedSteps, setExpandedSteps] = useState<{
    step1: boolean;
    step2: boolean;
    step3: boolean;
  }>({
    step1: true,
    step2: true,
    step3: true,
  });

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [stateData, setStateData] = useState<StateResponse | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [wsProbeKey, setWsProbeKey] = useState(0);
  const [liveFrames, setLiveFrames] = useState<Partial<Record<AssetId, TelemetryFrame>>>({});
  const [rHistory, setRHistory] = useState<ResidualPoint[]>([]);
  const [globalError, setGlobalError] = useState<string | null>(null);

  const [queryText, setQueryText] = useState("");
  const [manualSpec, setManualSpec] = useState<ScenarioSpec>(INITIAL_SPEC);
  const [compileResult, setCompileResult] = useState<CompileResponse | null>(null);
  const [compiling, setCompiling] = useState(false);
  const [compileError, setCompileError] = useState<string | null>(null);

  const [runResponse, setRunResponse] = useState<RunResponse | null>(null);
  const [progress, setProgress] = useState<ProgressResponse | null>(null);
  const [running, setRunning] = useState(false);
  const [runElapsedMs, setRunElapsedMs] = useState(0);
  const [lastRunWallMs, setLastRunWallMs] = useState<number | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [selectedBranchId, setSelectedBranchId] = useState<string>("");

  const [shockBusy, setShockBusy] = useState<string | null>(null);
  const [shockResult, setShockResult] = useState<ShockResponse | null>(null);
  const [shockError, setShockError] = useState<string | null>(null);

  const [recalBusy, setRecalBusy] = useState(false);
  const [recalResult, setRecalResult] = useState<RecalibrateResponse | null>(null);
  const [recalError, setRecalError] = useState<string | null>(null);

  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [rollbackResult, setRollbackResult] = useState<RollbackResponse | null>(null);
  const [rollbackError, setRollbackError] = useState<string | null>(null);

  const [approveBusy, setApproveBusy] = useState(false);
  const [approvedOrder, setApprovedOrder] = useState<WorkOrder | null>(null);
  const [approveError, setApproveError] = useState<string | null>(null);

  const [virtualBusy, setVirtualBusy] = useState(false);
  const [virtualError, setVirtualError] = useState<string | null>(null);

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
      setGlobalError(`API connection issue: ${errText(err)}`);
    }
  }, []);

  useEffect(() => {
    void syncHealthAndState();
  }, [syncHealthAndState]);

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

    connect();
    return () => {
      closedByCleanup = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      if (ws) {
        ws.close();
      }
    };
  }, [wsProbeKey, syncHealthAndState]);

  const executeRun = useCallback(
    async (spec: ScenarioSpec) => {
      let cancelled = false;
      setRunning(true);
      setRunError(null);
      setApprovedOrder(null);
      setApproveError(null);
      setExpandedSteps((prev) => ({ ...prev, step2: true }));
      setProgress({
        scenario_id: spec.scenario_id,
        phase: "Phase A",
        runs_done: 0,
        runs_total: 660,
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
            if (!cancelled) {
              setProgress(prog);
            }
          })
          .catch(() => {
            // Progress may lag by 1 tick before first callback fires
          });
      }, 180);

      try {
        const res = await runScenario(spec);
        cancelled = true;
        window.clearInterval(timerId);
        window.clearInterval(pollId);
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
        cancelled = true;
        window.clearInterval(timerId);
        window.clearInterval(pollId);
        setProgress(null);
        setRunError(errText(err));
      } finally {
        cancelled = true;
        window.clearInterval(timerId);
        window.clearInterval(pollId);
        setRunning(false);
      }
    },
    [syncHealthAndState]
  );

  // Ref-stabilized handlers keep React.memo step panels completely insulated from 5 Hz telemetry ticks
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
      setCompileError(errText(err));
      return null;
    } finally {
      setCompiling(false);
    }
  }, []);

  const handleCompileAndRun = useCallback(async () => {
    const comp = await handleCompileOnly();
    if (comp?.valid && comp.scenario) {
      await executeRun(comp.scenario);
    }
  }, [handleCompileOnly, executeRun]);

  const handleRunManual = useCallback(async () => {
    const specToRun: ScenarioSpec = {
      ...latestStateRef.current.manualSpec,
      scenario_id: `manual_${Date.now().toString(36)}`,
    };
    setManualSpec(specToRun);
    await executeRun(specToRun);
  }, [executeRun]);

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
      } catch (err) {
        setShockError(errText(err));
      } finally {
        setShockBusy(null);
      }
    },
    [syncHealthAndState]
  );

  const handleRecalibrate = useCallback(async () => {
    setRecalBusy(true);
    setRecalError(null);
    setRollbackResult(null);
    try {
      const res = await recalibrateTwin(true);
      setRecalResult(res);
      setRHistory(res.r_history);
      await syncHealthAndState();
    } catch (err) {
      setRecalError(errText(err));
      await syncHealthAndState();
    } finally {
      setRecalBusy(false);
    }
  }, [syncHealthAndState]);

  const handleRollback = useCallback(async () => {
    setRollbackBusy(true);
    setRollbackError(null);
    try {
      const res = await rollbackTwin();
      setRollbackResult(res);
      await syncHealthAndState();
    } catch (err) {
      setRollbackError(errText(err));
    } finally {
      setRollbackBusy(false);
    }
  }, [syncHealthAndState]);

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
      } catch (err) {
        setApproveError(errText(err));
      } finally {
        setApproveBusy(false);
      }
    },
    []
  );

  const handleToggleVirtualSensor = useCallback(
    async (enabled: boolean) => {
      setVirtualBusy(true);
      setVirtualError(null);
      try {
        await toggleVirtualSensor(enabled);
        await syncHealthAndState();
      } catch (err) {
        setVirtualError(errText(err));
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
  const openLedgerTab = useCallback(() => setActiveTab("ledger"), []);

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

  const displayResultLabel =
    displayOverallStatus === "Block"
      ? "UNVERIFIED, advisory only"
      : displayOverallStatus === "Warn"
        ? "Caution"
        : "Normal";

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
        overallStatus={displayOverallStatus}
        resultLabel={displayResultLabel}
        heuristicIndex={
          stateData?.trust_index ?? runResponse?.trust_summary.index ?? 0
        }
        heuristicLabel={
          stateData?.trust_index_label ??
          runResponse?.trust_summary.index_label ??
          "heuristic, not calibrated"
        }
        policyReason={displayPolicyReason}
        driftFlag={Boolean(stateData?.drift_flag ?? health?.drift_flag)}
        consecutiveNonPassTicks={stateData?.consecutive_non_pass_ticks ?? 0}
        sensorHealth={stateData?.sensor_health ?? null}
        lastCompilePath={compileResult?.compile_path ?? null}
        offlineCached={Boolean(runResponse?.offline_cached)}
        onRefreshState={handleRefreshState}
      />

      {globalError && (
        <div className="error-box" role="alert">
          {globalError}
        </div>
      )}

      {health?.ledger_verified === false && (
        <div className="error-box" role="alert">
          Audit ledger verification failed on startup:{" "}
          {health.ledger_verify_reason ?? "hash chain check failed"}.
        </div>
      )}

      {activeTab === "cockpit" && (
        <div className="cockpit-layout">
          <main className="cockpit-main-grid">
            <LeftPlantRail
              snapshot={stateData?.snapshot ?? null}
              summary={stateData?.snapshot_summary ?? null}
              frames={liveFrames}
              activeGateResult={activeGateResult}
            />

            <div className="center-column">
              <PlantMonitor
                snapshot={stateData?.snapshot ?? null}
                summary={stateData?.snapshot_summary ?? null}
                frames={liveFrames}
                overallTrustStatus={displayOverallStatus}
                trustPolicyReason={displayPolicyReason}
                sensorHealth={stateData?.sensor_health ?? null}
                activeGateResult={activeGateResult}
                runResponse={runResponse}
                progress={progress}
                running={running}
              />
            </div>

            <div className="right-column steps-stack">
              <ScenarioPlanner
                expanded={expandedSteps.step1}
                hasRun={Boolean(runResponse)}
                onExpand={toggleStep1}
                queryText={queryText}
                onQueryTextChange={setQueryText}
                manualSpec={manualSpec}
                onManualSpecChange={setManualSpec}
                compileResult={compileResult}
                activeGateResult={activeGateResult}
                gateSourceLabel={
                  compileMatchesRun && selectedBranch
                    ? "Run Verdict"
                    : "Compile Pre-check"
                }
                compiling={compiling}
                running={running}
                offlineCached={Boolean(runResponse?.offline_cached)}
                goldenFallback={Boolean(
                  runResponse?.degradation_applied.includes("cached_golden_result")
                )}
                llmFallbackActive={Boolean(health?.llm_fallback_active)}
                compileError={compileError}
                runError={runError}
                onCompileOnly={handleCompileOnly}
                onCompileAndRun={handleCompileAndRun}
                onRunManual={handleRunManual}
              />

              <BranchDiffDeck
                expanded={expandedSteps.step2}
                onExpand={toggleStep2}
                runResponse={runResponse}
                progress={progress}
                running={running}
                selectedBranchId={selectedBranchId}
                onSelectBranch={handleSelectBranch}
              />

              <ApprovePanel
                expanded={expandedSteps.step3}
                onExpand={toggleStep3}
                selectedBranch={selectedBranch}
                liveTrustStatus={liveTrustStatus}
                liveTrustReason={stateData?.trust_policy_reason ?? ""}
                approveBusy={approveBusy}
                approvedOrder={approvedOrder}
                approveError={approveError}
                onApprove={handleApprove}
                onOpenLedger={openLedgerTab}
              />
            </div>
          </main>

          <div className="bottom-docks">
            <DemoControlsDock
              driftFlag={Boolean(stateData?.drift_flag)}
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
            />
          </div>
        </div>
      )}

      {activeTab === "ledger" && <LedgerTab />}
      {activeTab === "validation" && <ValidationTab />}
    </div>
  );
};

export default App;
