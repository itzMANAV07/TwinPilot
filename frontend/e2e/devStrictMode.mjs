import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(E2E_DIR, "..");
const REPO_ROOT = path.resolve(FRONTEND_DIR, "..");

function parseArgs(argv) {
  let mode = "dev";
  let fpsSeconds = 30;
  for (const arg of argv) {
    if (arg.startsWith("--mode=")) {
      mode = arg.slice("--mode=".length);
    } else if (arg.startsWith("--fps-seconds=")) {
      fpsSeconds = Number(arg.slice("--fps-seconds=".length));
    }
  }
  if (mode !== "dev" && mode !== "preview") {
    throw new Error(`Invalid --mode=${mode} (expected dev or preview)`);
  }
  if (!Number.isFinite(fpsSeconds) || fpsSeconds <= 0) {
    throw new Error(`Invalid --fps-seconds=${fpsSeconds}`);
  }
  return { mode, fpsSeconds };
}

function getVenvPython() {
  const winPy = path.join(REPO_ROOT, ".venv", "Scripts", "python.exe");
  if (fs.existsSync(winPy)) return winPy;
  const posixPy = path.join(REPO_ROOT, ".venv", "bin", "python");
  if (fs.existsSync(posixPy)) return posixPy;
  return process.platform === "win32" ? "python" : "python3";
}

function copyDirectoryWithoutPyd(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "__pycache__" || entry.name.endsWith(".pyd")) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyDirectoryWithoutPyd(srcPath, dstPath);
    else if (entry.isFile()) fs.copyFileSync(srcPath, dstPath);
  }
}

function resolveWebsocketsEnvPath(venvPython, tempRoot) {
  try {
    const out = execFileSync(
      venvPython,
      ["-c", "import importlib.util; print(importlib.util.find_spec('websockets') is not None)"],
      { cwd: REPO_ROOT, encoding: "utf8" }
    ).trim();
    if (out === "True") return "";
  } catch {
    // Fall through
  }
  for (const candidatePy of ["python", "python3", "py"]) {
    try {
      const wsPkgPath = execFileSync(
        candidatePy,
        ["-c", "import os, websockets; print(os.path.dirname(websockets.__file__))"],
        { cwd: REPO_ROOT, encoding: "utf8" }
      ).trim();
      if (wsPkgPath && fs.existsSync(wsPkgPath)) {
        const isolatedPyPath = path.join(tempRoot, "py_ws");
        copyDirectoryWithoutPyd(wsPkgPath, path.join(isolatedPyPath, "websockets"));
        return isolatedPyPath;
      }
    } catch {
      // Try next
    }
  }
  throw new Error("Unable to locate websockets package");
}

async function waitForHttpOk(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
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

async function killProcessTree(proc) {
  if (!proc || proc.pid === undefined || proc.exitCode !== null) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], { stdio: "ignore" });
    } catch {
      // Ignore already exited
    }
  } else {
    proc.kill("SIGKILL");
  }
  await new Promise((r) => setTimeout(r, 300));
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function run() {
  const { mode, fpsSeconds } = parseArgs(process.argv.slice(2));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "twinpilot_dev3d_"));
  const dbPath = path.join(tempRoot, "ledger.db");
  const workOrdersDir = path.join(tempRoot, "work_orders");
  fs.mkdirSync(workOrdersDir, { recursive: true });

  const venvPy = getVenvPython();
  const wsPath = resolveWebsocketsEnvPath(venvPy, tempRoot);
  const env = {
    ...process.env,
    OFFLINE_MODE: "true",
    TP_E2E_DB: dbPath,
    TP_E2E_WO: workOrdersDir,
  };
  if (wsPath) {
    env.PYTHONPATH = env.PYTHONPATH ? `${wsPath}${path.delimiter}${env.PYTHONPATH}` : wsPath;
  }

  const pyCode = [
    "import os, uvicorn",
    "from backend.api.app import create_app",
    "app = create_app(",
    "    ledger_db_path=os.environ['TP_E2E_DB'],",
    "    work_orders_dir=os.environ['TP_E2E_WO'],",
    "    warm_start=True,",
    "    tick_rate_hz=5,",
    "    offline_mode=True,",
    ")",
    "uvicorn.run(app, host='127.0.0.1', port=8000, log_level='warning')",
  ].join("\n");

  const backendLogs = [];
  const backendProc = spawn(venvPy, ["-c", pyCode], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  backendProc.stdout?.on("data", (d) => backendLogs.push(String(d)));
  backendProc.stderr?.on("data", (d) => backendLogs.push(String(d)));

  const viteBin = path.join(FRONTEND_DIR, "node_modules", "vite", "bin", "vite.js");
  const viteArgs =
    mode === "dev"
      ? [viteBin, "--host", "localhost", "--port", "5173", "--strictPort"]
      : [viteBin, "preview", "--host", "localhost", "--port", "5173", "--strictPort"];
  const frontendLogs = [];
  const frontendProc = spawn(process.execPath, viteArgs, {
    cwd: FRONTEND_DIR,
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  frontendProc.stdout?.on("data", (d) => frontendLogs.push(String(d)));
  frontendProc.stderr?.on("data", (d) => frontendLogs.push(String(d)));

  let browser = null;
  try {
    try {
      await waitForHttpOk("http://127.0.0.1:8000/health", 60_000);
      await waitForHttpOk("http://localhost:5173/", 25_000);
    } catch (startupErr) {
      throw new Error(
        `${String(startupErr)}\nBackend logs:\n${backendLogs.join("")}\nFrontend logs:\n${frontendLogs.join("")}`
      );
    }

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();

    const consoleErrors = [];
    const pageErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.stack || err.message || String(err));
    });

    await page.goto("http://localhost:5173/");
    await page.getByRole("heading", { name: "TwinPilot Cockpit" }).waitFor({ state: "visible" });
    await page.getByText("WS: LIVE").waitFor({ state: "visible" });

    const glRenderer = await page.evaluate(() => {
      const c = document.createElement("canvas");
      const gl = c.getContext("webgl2") || c.getContext("webgl");
      if (!gl) return "none";
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      return dbg
        ? `${gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)} | ${gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)}`
        : String(gl.getParameter(gl.RENDERER));
    });

    const modeGroup = page.getByRole("group", { name: "Plant view mode" });
    await modeGroup.getByRole("button", { name: "3D" }).click();
    await page.getByTestId("plant3d-container").waitFor({ state: "visible", timeout: 15_000 });
    await page.locator('[data-testid="plant3d-container"] canvas').waitFor({ state: "visible" });

    // Wait briefly for initial frame render + post-StrictMode stabilization
    await page.waitForTimeout(300);
    const initialDebug = await page.evaluate(() => window.__TWINPILOT_PLANT3D_DEBUG__);
    assert(initialDebug !== undefined, "Missing __TWINPILOT_PLANT3D_DEBUG__");
    assert(initialDebug.mountCount >= 1, `Expected mountCount >= 1, got ${initialDebug.mountCount}`);
    assert(initialDebug.unmountCount === 0, `StrictMode replay caused premature unmountCount=${initialDebug.unmountCount}`);
    assert(initialDebug.activeGeometries > 0, `StrictMode replay destroyed scene geometries: activeGeometries=${initialDebug.activeGeometries}`);

    // Measure sustained FPS & track if/when fallback notice appears
    const fpsResult = await page.evaluate(async (durationSec) => {
      const targetMs = durationSec * 1000;
      return await new Promise((resolve) => {
        let frames = 0;
        let windowFrames = 0;
        const start = performance.now();
        let windowStart = start;
        const perSecFps = [];
        let fallbackAtMs = null;
        let fallbackText = null;
        function step(now) {
          frames += 1;
          windowFrames += 1;
          const noticeEl = document.querySelector('[data-testid="plant3d-fallback-notice"]');
          if (noticeEl && fallbackAtMs === null) {
            fallbackAtMs = Math.round(now - start);
            fallbackText = noticeEl.textContent || "";
          }
          if (now - windowStart >= 1000) {
            perSecFps.push(Number(((windowFrames * 1000) / (now - windowStart)).toFixed(1)));
            windowFrames = 0;
            windowStart = now;
          }
          const elapsed = now - start;
          if (elapsed >= targetMs) {
            resolve({
              frames,
              elapsedMs: elapsed,
              avgFps: (frames * 1000) / elapsed,
              perSecFps,
              fallbackAtMs,
              fallbackText,
            });
            return;
          }
          requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
      });
    }, fpsSeconds);

    const fallbackVisibleAfterSustained = await page.getByTestId("plant3d-fallback-notice").isVisible();
    const fallbackNoticeText = fallbackVisibleAfterSustained
      ? await page.getByTestId("plant3d-fallback-notice").innerText()
      : null;
    const still3dAfterSustained = await page.getByTestId("plant3d-container").isVisible();

    assert(!fallbackVisibleAfterSustained, `3D unexpectedly fell back to 2D during ${fpsSeconds}s ${mode} run: ${fallbackNoticeText}`);
    assert(still3dAfterSustained, `3D container disappeared during ${fpsSeconds}s ${mode} run`);

    // Exercise OrbitControls drag, Reset Camera, and viewport resize
    const canvasBox = await page.locator('[data-testid="plant3d-container"] canvas').boundingBox();
    assert(canvasBox && canvasBox.width > 100, "Canvas bounding box missing");
    await page.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(canvasBox.x + canvasBox.width / 2 + 80, canvasBox.y + canvasBox.height / 2 - 40);
    await page.mouse.up();
    await page.getByRole("button", { name: "Reset Camera" }).click();
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.waitForTimeout(200);

    // Toggle 2D/3D/2D 3 times to prove clean disposal and zero StrictMode leaks
    const btn2d = modeGroup.getByRole("button", { name: "2D" });
    const btn3d = modeGroup.getByRole("button", { name: "3D" });
    const baselineGeoms = initialDebug.activeGeometries;
    const baseMountOffset = initialDebug.mountCount - 1;

    await btn2d.click();
    await page.locator("svg.plant-svg").waitFor({ state: "visible" });
    await page.waitForTimeout(150);
    let postUnmount = await page.evaluate(() => window.__TWINPILOT_PLANT3D_DEBUG__);
    assert(postUnmount.lastUnmountGeometries === 0, `Expected lastUnmountGeometries === 0, got ${postUnmount.lastUnmountGeometries}`);
    assert(postUnmount.lastUnmountTextures === 0, `Expected lastUnmountTextures === 0, got ${postUnmount.lastUnmountTextures}`);

    for (let i = 2; i <= 4; i += 1) {
      await btn3d.click();
      await page.getByTestId("plant3d-container").waitFor({ state: "visible" });
      await page.waitForTimeout(250);
      const mounted = await page.evaluate(() => window.__TWINPILOT_PLANT3D_DEBUG__);
      assert(mounted.mountCount === i + baseMountOffset, `Expected mountCount ${i + baseMountOffset}, got ${mounted.mountCount}`);
      assert(mounted.activeGeometries === baselineGeoms, `Expected activeGeometries ${baselineGeoms}, got ${mounted.activeGeometries}`);

      await btn2d.click();
      await page.locator("svg.plant-svg").waitFor({ state: "visible" });
      await page.waitForTimeout(150);
      postUnmount = await page.evaluate(() => window.__TWINPILOT_PLANT3D_DEBUG__);
      assert(postUnmount.unmountCount === i, `Expected unmountCount ${i}, got ${postUnmount.unmountCount}`);
      assert(postUnmount.lastUnmountGeometries === 0, `Leak on toggle ${i}: geometries=${postUnmount.lastUnmountGeometries}`);
      assert(postUnmount.lastUnmountTextures === 0, `Leak on toggle ${i}: textures=${postUnmount.lastUnmountTextures}`);
    }

    assert(consoleErrors.length === 0, `Console errors in ${mode} mode:\n${consoleErrors.join("\n")}`);
    assert(pageErrors.length === 0, `Page errors in ${mode} mode:\n${pageErrors.join("\n")}`);

    console.log(
      JSON.stringify({
        mode,
        glRenderer,
        fpsSeconds,
        avgFps: Number(fpsResult.avgFps.toFixed(2)),
        perSecFps: fpsResult.perSecFps,
        frames: fpsResult.frames,
        elapsedMs: Math.round(fpsResult.elapsedMs),
        initialStrictModeStats: initialDebug,
        finalUnmountStats: postUnmount,
        fallbackTriggered: fallbackVisibleAfterSustained,
        consoleErrors: consoleErrors.length,
        pageErrors: pageErrors.length,
      })
    );
    await context.close();
  } finally {
    if (browser) await browser.close();
    await killProcessTree(frontendProc);
    await killProcessTree(backendProc);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
