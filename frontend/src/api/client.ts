import type {
  ApproveRequest,
  CompileResponse,
  DemoSetupRequest,
  DemoSetupResponse,
  HealthResponse,
  LedgerListResponse,
  LedgerVerifyResponse,
  ProgressResponse,
  RecalibrateResponse,
  RollbackResponse,
  RunResponse,
  ScenarioSpec,
  ShockName,
  ShockResponse,
  StateResponse,
  ValidationResults,
  VirtualSensorResponse,
  WorkOrder,
} from "../types/api";

const RAW_API_URL =
  import.meta.env.VITE_API_BASE_URL || "http://localhost:8000";

export const API_BASE_URL = RAW_API_URL.replace(/\/+$/, "");

export const WS_TELEMETRY_URL = (() => {
  const base = API_BASE_URL;
  if (base.startsWith("https://")) {
    return `${base.replace("https://", "wss://")}/ws/telemetry`;
  }
  if (base.startsWith("http://")) {
    return `${base.replace("http://", "ws://")}/ws/telemetry`;
  }
  return `ws://${base}/ws/telemetry`;
})();

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
      ...init,
    });
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : "Unable to reach TwinPilot API.";
    throw new ApiClientError(0, "NETWORK_ERROR", msg);
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok) {
    if (
      body &&
      typeof body === "object" &&
      "code" in body &&
      "message" in body
    ) {
      const errObj = body as { code: string; message: string };
      throw new ApiClientError(
        response.status,
        String(errObj.code),
        String(errObj.message)
      );
    }
    throw new ApiClientError(
      response.status,
      `HTTP_${response.status}`,
      response.statusText || "Request failed."
    );
  }

  return body as T;
}

export function fetchHealth(): Promise<HealthResponse> {
  return requestJson<HealthResponse>("/health");
}

export function fetchState(): Promise<StateResponse> {
  return requestJson<StateResponse>("/state");
}

export function compileScenario(text: string): Promise<CompileResponse> {
  return requestJson<CompileResponse>("/scenario/compile", {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

export function runScenario(
  scenario: ScenarioSpec,
  signal?: AbortSignal,
  requestContext?: {
    request_supported: boolean;
    request_message: string;
    operator_guidance: string;
  }
): Promise<RunResponse> {
  return requestJson<RunResponse>("/scenario/run", {
    method: "POST",
    body: JSON.stringify({
      scenario,
      request_supported: requestContext?.request_supported ?? true,
      request_message: requestContext?.request_message ?? "",
      operator_guidance: requestContext?.operator_guidance ?? "",
    }),
    signal,
  });
}

export function fetchScenarioProgress(
  scenarioId: string
): Promise<ProgressResponse> {
  return requestJson<ProgressResponse>(
    `/scenario/progress/${encodeURIComponent(scenarioId)}`
  );
}

export function triggerShock(
  name: ShockName,
  payload?: {
    fault_type?: "stuck" | "dropout" | "spike";
    asset_id?: "PRS1";
    tag?: "temperature" | "vibration" | "power_kw";
    clear?: boolean;
  }
): Promise<ShockResponse> {
  return requestJson<ShockResponse>(`/shock/${encodeURIComponent(name)}`, {
    method: "POST",
    body: payload ? JSON.stringify(payload) : undefined,
  });
}

export function applyDemoSetup(
  setup: DemoSetupRequest
): Promise<DemoSetupResponse> {
  return requestJson<DemoSetupResponse>("/demo/setup", {
    method: "POST",
    body: JSON.stringify(setup),
  });
}

export function recalibrateTwin(
  fitWear = true
): Promise<RecalibrateResponse> {
  return requestJson<RecalibrateResponse>("/twin/recalibrate", {
    method: "POST",
    body: JSON.stringify({ fit_wear: fitWear }),
  });
}

export function rollbackTwin(): Promise<RollbackResponse> {
  return requestJson<RollbackResponse>("/twin/rollback", {
    method: "POST",
  });
}

export function approveWorkOrder(req: ApproveRequest): Promise<WorkOrder> {
  return requestJson<WorkOrder>("/approve", {
    method: "POST",
    body: JSON.stringify(req),
  });
}

export function fetchLedger(eventType?: string): Promise<LedgerListResponse> {
  const qs = eventType
    ? `?event_type=${encodeURIComponent(eventType)}`
    : "";
  return requestJson<LedgerListResponse>(`/ledger${qs}`);
}

export function verifyLedger(): Promise<LedgerVerifyResponse> {
  return requestJson<LedgerVerifyResponse>("/ledger/verify");
}

export function fetchValidationResults(): Promise<ValidationResults> {
  return requestJson<ValidationResults>("/validation/results");
}

export function toggleVirtualSensor(
  enabled: boolean,
  simulateStaleTicks?: number
): Promise<VirtualSensorResponse> {
  return requestJson<VirtualSensorResponse>("/telemetry/virtual", {
    method: "POST",
    body: JSON.stringify(
      simulateStaleTicks === undefined
        ? { enabled }
        : { enabled, simulate_stale_ticks: simulateStaleTicks }
    ),
  });
}
