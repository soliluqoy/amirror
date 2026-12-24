import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { IsolationRunnerRequest, IsolationRunnerResult } from "@vcr/contracts";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NATIVE_DIR = path.resolve(__dirname, "..", "native");
const CS_SOURCE = path.join(NATIVE_DIR, "VcrAppContainerRunner.cs");
const EXE_PATH = path.join(NATIVE_DIR, "VcrAppContainerRunner.exe");
const CSC_PATH = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";

export async function ensureAppContainerHelperBuilt(): Promise<string> {
  if (process.platform !== "win32") {
    throw new Error("Windows AppContainer runner is only supported on Windows");
  }
  if (!fs.existsSync(CSC_PATH)) {
    throw new Error(`Windows .NET Framework C# compiler not found at ${CSC_PATH}`);
  }

  const needsBuild =
    !fs.existsSync(EXE_PATH) ||
    fs.statSync(CS_SOURCE).mtimeMs > fs.statSync(EXE_PATH).mtimeMs;

  if (needsBuild) {
    await execFileAsync(CSC_PATH, [
      "/nologo",
      "/target:exe",
      "/optimize+",
      `/out:${EXE_PATH}`,
      CS_SOURCE,
    ]);
  }
  return EXE_PATH;
}

export async function runInWindowsAppContainer(
  req: IsolationRunnerRequest,
): Promise<IsolationRunnerResult> {
  const start = Date.now();
  const helperExe = await ensureAppContainerHelperBuilt();
  const [cmdExe, ...cmdArgs] = req.command;
  const isNode = cmdExe === "node" || path.basename(cmdExe).toLowerCase() === "node.exe";
  const resolvedExe = cmdExe === "node" ? process.execPath : cmdExe;
  const effectiveCmdArgs =
    isNode && !cmdArgs.includes("--preserve-symlinks-main")
      ? ["--preserve-symlinks-main", ...cmdArgs]
      : cmdArgs;
  const workDir = req.cwdRelative
    ? path.resolve(req.copyDir, req.cwdRelative)
    : path.resolve(req.copyDir);
  const profileName = `VcrIso.${req.runId.replace(/[^a-zA-Z0-9.-]/g, "")}`.slice(0, 60);
  const timeoutMs = req.timeoutMs ?? 20000;

  const args = [
    "--profile",
    profileName,
    "--workdir",
    workDir,
    "--exe",
    resolvedExe,
    "--timeout",
    String(timeoutMs),
    "--",
    ...effectiveCmdArgs,
  ];

  return new Promise<IsolationRunnerResult>((resolve) => {
    const child = spawn(helperExe, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));

    child.on("close", (code) => {
      resolve({
        runId: req.runId,
        backend: "windows_appcontainer",
        reason: "Native Windows AppContainer with zero network capabilities and Job Object teardown",
        exitCode: code,
        timedOut: code === 124,
        stdout,
        stderr,
        durationMs: Date.now() - start,
        cleanedUp: true,
      });
    });
  });
}
