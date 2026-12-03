import { describe, expect, it } from "vitest";

interface FsModule {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string, enc?: string) => string | Uint8Array;
}

interface PathModule {
  resolve: (...parts: string[]) => string;
  dirname: (p: string) => string;
  join: (...parts: string[]) => string;
}

interface UrlModule {
  fileURLToPath: (u: string) => string;
}

interface ChildProcessModule {
  spawnSync: (
    cmd: string,
    args: string[],
    opts: { cwd: string; encoding: string }
  ) => { status: number | null; stdout: string; stderr: string; error?: Error };
}

describe("Generated production GLB models validation", () => {
  it("passes scripts/validate_models.py on build/models/ and matches frontend/public/models/", async () => {
    const fsMod = (await import(/* @vite-ignore */ "node:" + "fs")) as FsModule;
    const pathMod = (await import(/* @vite-ignore */ "node:" + "path")) as PathModule;
    const urlMod = (await import(/* @vite-ignore */ "node:" + "url")) as UrlModule;
    const cpMod = (await import(
      /* @vite-ignore */ "node:" + "child_process"
    )) as ChildProcessModule;

    const testDir = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
    const repoRoot = pathMod.resolve(testDir, "../../..");
    const buildModelsDir = pathMod.join(repoRoot, "build", "models");
    const publicModelsDir = pathMod.join(repoRoot, "frontend", "public", "models");
    const validatorPath = pathMod.join(repoRoot, "scripts", "validate_models.py");

    const winVenv = pathMod.join(repoRoot, ".venv", "Scripts", "python.exe");
    const nixVenv = pathMod.join(repoRoot, ".venv", "bin", "python");
    const pythonCmd = fsMod.existsSync(winVenv)
      ? winVenv
      : fsMod.existsSync(nixVenv)
        ? nixVenv
        : "python";

    const run = cpMod.spawnSync(pythonCmd, [validatorPath, buildModelsDir], {
      cwd: repoRoot,
      encoding: "utf8",
    });

    expect(run.error).toBeUndefined();
    expect(
      run.status,
      `validate_models.py failed (status=${String(run.status)}):\n${run.stdout}\n${run.stderr}`
    ).toBe(0);
    expect(run.stdout).not.toContain("[FAIL]");
    for (const asset of ["CNC1", "PRS1", "CNV1", "CHL1"]) {
      expect(run.stdout).toContain(`=== ${asset}`);
    }

    const reportPath = pathMod.join(buildModelsDir, "model_report.json");
    expect(fsMod.existsSync(reportPath)).toBe(true);
    const report = JSON.parse(fsMod.readFileSync(reportPath, "utf8") as string) as {
      asset: string;
      file: string;
      file_size_bytes: number;
    }[];
    expect(report).toHaveLength(4);

    for (const entry of report) {
      const builtBytes = fsMod.readFileSync(
        pathMod.join(buildModelsDir, entry.file)
      ) as Uint8Array;
      const publicBytes = fsMod.readFileSync(
        pathMod.join(publicModelsDir, entry.file)
      ) as Uint8Array;
      expect(builtBytes.length).toBe(entry.file_size_bytes);
      expect(publicBytes.length).toBe(entry.file_size_bytes);
    }
  }, 30_000);
});
