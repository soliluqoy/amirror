import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { IsolationRunnerRequest, IsolationRunnerResult } from "@vcr/contracts";

const execFileAsync = promisify(execFile);

export const DEFAULT_DOCKER_IMAGE = "node:24-alpine";
const MAX_OUTPUT_CHARS = 2 * 1024 * 1024;
const dockerAvailCache = new Map<string, { value: { available: boolean; serverVersion?: string; error?: string }; expiresAt: number }>();

function appendBounded(current: string, chunk: Buffer): string {
  if (current.length >= MAX_OUTPUT_CHARS) return current;
  const text = chunk.toString("utf8");
  const remaining = MAX_OUTPUT_CHARS - current.length;
  if (text.length <= remaining) return current + text;
  return current + text.slice(0, remaining) + "\n...[output truncated at 2MB]";
}

export async function isDockerAvailable(dockerBin = "docker"): Promise<{
  available: boolean;
  serverVersion?: string;
  error?: string;
}> {
  const now = Date.now();
  const cached = dockerAvailCache.get(dockerBin);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  try {
    const { stdout } = await execFileAsync(dockerBin, [
      "info",
      "--format",
      "{{.ServerVersion}}",
    ], { timeout: 6000 });
    const value = { available: true, serverVersion: stdout.trim() };
    dockerAvailCache.set(dockerBin, { value, expiresAt: now + 60_000 });
    return value;
  } catch (err) {
    const value = { available: false, error: String(err) };
    dockerAvailCache.set(dockerBin, { value, expiresAt: now + 5_000 });
    return value;
  }
}

export async function runInDockerContainer(
  req: IsolationRunnerRequest,
  options?: { image?: string; dockerBin?: string },
): Promise<IsolationRunnerResult> {
  const start = Date.now();
  const dockerBin = options?.dockerBin || "docker";
  const image = options?.image || DEFAULT_DOCKER_IMAGE;
  const containerName = `vcr-iso-${req.runId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40)}`;
  const absCopy = path.resolve(req.copyDir);
  const workDir = req.cwdRelative
    ? path.posix.join("/workspace", req.cwdRelative.replace(/\\/g, "/"))
    : "/workspace";

  const dockerArgs = [
    "run",
    "--rm",
    "--name",
    containerName,
    "--user",
    "1000:1000",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    "--cap-drop=ALL",
    "--security-opt",
    "no-new-privileges:true",
    "--network=none",
    "--pids-limit=128",
    "--memory=512m",
    "-v",
    `${absCopy}:/workspace:rw`,
    "-w",
    workDir,
  ];

  if (req.env) {
    for (const [k, v] of Object.entries(req.env)) {
      dockerArgs.push("-e", `${k}=${v}`);
    }
  }

  dockerArgs.push(image, ...req.command);

  return new Promise<IsolationRunnerResult>((resolve) => {
    const child = spawn(dockerBin, dockerArgs, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      execFile(dockerBin, ["rm", "-f", containerName], () => {});
      child.kill("SIGKILL");
    }, req.timeoutMs ?? 30000);

    child.stdout.on("data", (d) => (stdout = appendBounded(stdout, d)));
    child.stderr.on("data", (d) => (stderr = appendBounded(stderr, d)));

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        runId: req.runId,
        backend: "docker",
        reason: `Disposable Docker container (${image}, non-root, cap-drop=ALL, network=none)`,
        exitCode: code,
        timedOut,
        stdout,
        stderr,
        durationMs: Date.now() - start,
        cleanedUp: true,
      });
    });
  });
}
