import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
export const FRONTEND_DIR = path.resolve(E2E_DIR, "..");
export const REPO_ROOT = path.resolve(FRONTEND_DIR, "..");
const API_PORT = Number(process.env.TWINPILOT_E2E_API_PORT ?? 8001);
const FRONTEND_PORT = Number(process.env.TWINPILOT_E2E_FRONTEND_PORT ?? 5174);

async function assertPortAvailable(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", () => reject(new Error(`E2E port ${port} is already in use; refusing to test against an existing service.`)));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve()));
  });
}

export interface RunningServers {
  apiUrl: string;
  frontendUrl: string;
  stop: () => Promise<void>;
}

function getVenvPython(): string {
  const winPy = path.join(REPO_ROOT, ".venv", "Scripts", "python.exe");
  if (fs.existsSync(winPy)) return winPy;
  const posixPy = path.join(REPO_ROOT, ".venv", "bin", "python");
  if (fs.existsSync(posixPy)) return posixPy;
  return process.platform === "win32" ? "python" : "python3";
}

function copyDirectoryWithoutPyd(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "__pycache__" || entry.name.endsWith(".pyd")) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirectoryWithoutPyd(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function resolvePurePythonWebsocketsDir(venvPython: string, tempRoot: string): string | null {
  try {
    const out = execFileSync(
      venvPython,
      ["-c", "import importlib.util; print(importlib.util.find_spec('websockets') is not None)"],
      { cwd: REPO_ROOT, encoding: "utf8" }
    ).trim();
    if (out === "True") {
      return "";
    }
  } catch {
    // Fall through to system Python lookup
  }

  for (const candidatePy of ["python", "python3", "py"]) {
    try {
      const wsPkgPath = execFileSync(
        candidatePy,
        [
          "-c",
          "import os, websockets; print(os.path.dirname(websockets.__file__))",
        ],
        { cwd: REPO_ROOT, encoding: "utf8" }
      ).trim();
      if (wsPkgPath && fs.existsSync(wsPkgPath)) {
        const isolatedPyPath = path.join(tempRoot, "py_ws");
        copyDirectoryWithoutPyd(wsPkgPath, path.join(isolatedPyPath, "websockets"));
        return isolatedPyPath;
      }
    } catch {
      // Try next Python executable
    }
  }
  return null;
}

async function waitForHttpOk(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

async function killProcessTree(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.pid === undefined) return;
  if (proc.exitCode !== null) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], {
        stdio: "ignore",
      });
    } catch {
      // Ignore already exited processes
    }
  } else {
    proc.kill("SIGKILL");
  }
  await new Promise((r) => setTimeout(r, 300));
}

export async function startTwinPilotServers(options?: {
  enableWebsockets?: boolean;
  warmStart?: boolean;
  tickRateHz?: number;
}): Promise<RunningServers> {
  await assertPortAvailable(API_PORT);
  await assertPortAvailable(FRONTEND_PORT);
  const enableWebsockets = options?.enableWebsockets ?? true;
  const warmStart = options?.warmStart ?? true;
  const tickRateHz = options?.tickRateHz ?? 5;

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "twinpilot_e2e_"));
  const dbPath = path.join(tempRoot, "ledger.db");
  const workOrdersDir = path.join(tempRoot, "work_orders");
  fs.mkdirSync(workOrdersDir, { recursive: true });

  const venvPy = getVenvPython();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OFFLINE_MODE: "true",
    TP_E2E_DB: dbPath,
    TP_E2E_WO: workOrdersDir,
    TP_E2E_WARM: warmStart ? "1" : "0",
    TP_E2E_TICK_HZ: String(tickRateHz),
    TP_E2E_BLOCK_WS: enableWebsockets ? "0" : "1",
    TP_MC_WORKERS: "4",
    API_CORS_ORIGINS: `http://localhost:${FRONTEND_PORT}`,
  };

  if (enableWebsockets) {
    const wsPath = resolvePurePythonWebsocketsDir(venvPy, tempRoot);
    if (wsPath === null) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      throw new Error(
        "Unable to locate Python websockets package for WebSocket-enabled E2E run."
      );
    }
    if (wsPath) {
      env.PYTHONPATH = env.PYTHONPATH
        ? `${wsPath}${path.delimiter}${env.PYTHONPATH}`
        : wsPath;
    }
  }

  const pyCode = [
    "import os, sys, uvicorn",
    "if os.environ.get('TP_E2E_BLOCK_WS') == '1':",
    "    sys.modules['websockets'] = None",
    "    sys.modules['wsproto'] = None",
    "from backend.api.app import create_app",
    "app = create_app(",
    "    ledger_db_path=os.environ['TP_E2E_DB'],",
    "    work_orders_dir=os.environ['TP_E2E_WO'],",
    "    warm_start=(os.environ.get('TP_E2E_WARM', '1') == '1'),",
    "    tick_rate_hz=float(os.environ.get('TP_E2E_TICK_HZ', '5')),",
    "    offline_mode=True,",
    ")",
    `uvicorn.run(app, host='127.0.0.1', port=${API_PORT}, log_level='warning')`,
  ].join("\n");

  const backendLogs: string[] = [];
  const backendProc = spawn(venvPy, ["-c", pyCode], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  backendProc.stdout?.on("data", (d) => backendLogs.push(String(d)));
  backendProc.stderr?.on("data", (d) => backendLogs.push(String(d)));

  const viteBin = path.join(FRONTEND_DIR, "node_modules", "vite", "bin", "vite.js");
  const frontendLogs: string[] = [];
  const frontendProc = spawn(
    process.execPath,
    [viteBin, "preview", "--host", "localhost", "--port", String(FRONTEND_PORT), "--strictPort"],
    {
      cwd: FRONTEND_DIR,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  frontendProc.stdout?.on("data", (d) => frontendLogs.push(String(d)));
  frontendProc.stderr?.on("data", (d) => frontendLogs.push(String(d)));

  try {
    // Allow 60s headroom for warmStart:true boots (20-worker SimPy pool + 1,440 warm-start ticks on Windows)
    const healthTimeoutMs = warmStart ? 60_000 : 25_000;
    await waitForHttpOk(`http://127.0.0.1:${API_PORT}/health`, healthTimeoutMs);
    await waitForHttpOk(`http://localhost:${FRONTEND_PORT}/`, 20_000);
  } catch (err) {
    await killProcessTree(frontendProc);
    await killProcessTree(backendProc);
    fs.rmSync(tempRoot, { recursive: true, force: true });
    throw new Error(
      `Server startup failed: ${String(err)}\nBackend logs:\n${backendLogs.join("")}\nFrontend logs:\n${frontendLogs.join("")}`
    );
  }

  return {
    apiUrl: `http://127.0.0.1:${API_PORT}`,
    frontendUrl: `http://localhost:${FRONTEND_PORT}`,
    stop: async () => {
      await killProcessTree(frontendProc);
      await killProcessTree(backendProc);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}
