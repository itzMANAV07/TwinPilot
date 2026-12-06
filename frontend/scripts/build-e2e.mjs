import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const apiPort = process.env.TWINPILOT_E2E_API_PORT ?? "8001";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const result = spawnSync(npm, ["run", "build"], {
  cwd: frontendDir,
  stdio: "inherit",
  shell: process.platform === "win32",
  env: {
    ...process.env,
    VITE_API_BASE_URL: `http://127.0.0.1:${apiPort}`,
  },
});

if (result.error) throw result.error;
process.exit(result.status ?? 1);
