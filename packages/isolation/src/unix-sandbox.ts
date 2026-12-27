import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { IsolationRunnerRequest, IsolationRunnerResult } from "@vcr/contracts";

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_CHARS = 2 * 1024 * 1024;
let bwrapCache: { available: boolean; error?: string } | null = null;

function appendBounded(current: string, chunk: Buffer): string {
  if (current.length >= MAX_OUTPUT_CHARS) return current;
  const text = chunk.toString("utf8");
  const remaining = MAX_OUTPUT_CHARS - current.length;
  if (text.length <= remaining) return current + text;
  return current + text.slice(0, remaining) + "\n...[output truncated at 2MB]";
}

export async function isMacosSeatbeltAvailable(): Promise<{ available: boolean; error?: string }> {
  if (process.platform !== "darwin") {
    return { available: false, error: "macOS Seatbelt is only supported on darwin." };
  }
  if (!fs.existsSync("/usr/bin/sandbox-exec")) {
    return { available: false, error: "/usr/bin/sandbox-exec not found." };
  }
  return { available: true };
}

export async function isLinuxBwrapAvailable(): Promise<{ available: boolean; error?: string }> {
  if (process.platform !== "linux") {
    return { available: false, error: "Bubblewrap is only supported on Linux." };
  }
  if (bwrapCache) return bwrapCache;
  try {
    await execFileAsync("bwrap", ["--version"], { timeout: 3000 });
    bwrapCache = { available: true };
    return bwrapCache;
  } catch (err) {
    return { available: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function escapeSbpl(p: string): string {
  return p.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

/**
 * Fail-closed native macOS Seatbelt (sandbox-exec) runner:
 * - Denies all network access (deny network*)
 * - Restricts file writes strictly to copyDir and /tmp
 * - Blocks reads of projectRoot (original workspace) and sensitive user credential directories
 */
export async function runInMacosSeatbelt(
  req: IsolationRunnerRequest,
): Promise<IsolationRunnerResult> {
  const start = Date.now();
  const status = await isMacosSeatbeltAvailable();
  if (!status.available) {
    throw new Error(status.error || "macOS Seatbelt unavailable");
  }

  const copyReal = fs.realpathSync(req.copyDir);
  const projectReal = fs.existsSync(req.projectRoot) ? fs.realpathSync(req.projectRoot) : path.resolve(req.projectRoot);
  const workDir = req.cwdRelative ? path.resolve(copyReal, req.cwdRelative) : copyReal;
  const home = os.homedir();
  const blockedDirs = [projectReal, path.join(home, ".ssh"), path.join(home, ".aws"), path.join(home, ".gnupg")];

  const profileLines = [
    "(version 1)",
    "(deny default)",
    "(allow process*)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow file-read*)",
    ...blockedDirs.map((dir) => `(deny file-read* (subpath "${escapeSbpl(dir)}"))`),
    `(allow file-read* (subpath "${escapeSbpl(copyReal)}"))`,
    `(allow file-write* (subpath "${escapeSbpl(copyReal)}") (subpath "/tmp") (subpath "/private/tmp") (literal "/dev/null"))`,
    "(deny network*)",
  ];
  const profile = profileLines.join("\n");

  const [cmdExe, ...cmdArgs] = req.command;
  const resolvedExe = cmdExe === "node" ? process.execPath : cmdExe;
  const timeoutMs = req.timeoutMs ?? 20000;

  return new Promise<IsolationRunnerResult>((resolve) => {
    const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, resolvedExe, ...cmdArgs], {
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
        HOME: copyReal,
        TMPDIR: "/tmp",
        ...(req.env ?? {}),
      },
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (d) => (stdout = appendBounded(stdout, d)));
    child.stderr.on("data", (d) => (stderr = appendBounded(stderr, d)));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        runId: req.runId,
        backend: "macos_seatbelt",
        reason: "Native macOS Seatbelt sandbox with deny-network and copyDir-only write policy",
        exitCode: timedOut ? 124 : code,
        timedOut,
        stdout,
        stderr,
        durationMs: Date.now() - start,
        cleanedUp: true,
      });
    });
  });
}

/**
 * Fail-closed native Linux Bubblewrap (bwrap) runner:
 * - Unshares network namespace (--unshare-net)
 * - Mounts system runtime paths read-only, binds ONLY copyDir read-write
 * - Never mounts projectRoot or user home credentials
 */
export async function runInLinuxBwrap(
  req: IsolationRunnerRequest,
): Promise<IsolationRunnerResult> {
  const start = Date.now();
  const status = await isLinuxBwrapAvailable();
  if (!status.available) {
    throw new Error(status.error || "Linux Bubblewrap unavailable");
  }

  const copyReal = fs.realpathSync(req.copyDir);
  const workDir = req.cwdRelative ? path.resolve(copyReal, req.cwdRelative) : copyReal;
  const [cmdExe, ...cmdArgs] = req.command;
  const resolvedExe = cmdExe === "node" ? process.execPath : cmdExe;
  const timeoutMs = req.timeoutMs ?? 20000;

  const bwrapArgs: string[] = [
    "--unshare-net",
    "--unshare-pid",
    "--die-with-parent",
    "--new-session",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ];

  for (const roPath of ["/usr", "/bin", "/lib", "/lib64", "/etc"]) {
    if (fs.existsSync(roPath)) {
      bwrapArgs.push("--ro-bind", roPath, roPath);
    }
  }
  // If Node binary lives outside /usr (e.g., nvm / volta / fnm), expose its install prefix read-only
  const exeDir = path.dirname(path.dirname(resolvedExe));
  if (!exeDir.startsWith("/usr") && !exeDir.startsWith("/bin") && fs.existsSync(exeDir)) {
    bwrapArgs.push("--ro-bind", exeDir, exeDir);
  }

  bwrapArgs.push("--bind", copyReal, copyReal, "--chdir", workDir, "--", resolvedExe, ...cmdArgs);

  return new Promise<IsolationRunnerResult>((resolve) => {
    const child = spawn("bwrap", bwrapArgs, {
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
        HOME: copyReal,
        TMPDIR: "/tmp",
        ...(req.env ?? {}),
      },
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (d) => (stdout = appendBounded(stdout, d)));
    child.stderr.on("data", (d) => (stderr = appendBounded(stderr, d)));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        runId: req.runId,
        backend: "linux_bwrap",
        reason: "Native Linux Bubblewrap sandbox with unshared network and copyDir-only bind mount",
        exitCode: timedOut ? 124 : code,
        timedOut,
        stdout,
        stderr,
        durationMs: Date.now() - start,
        cleanedUp: true,
      });
    });
  });
}
