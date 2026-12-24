import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { callLocalService } from "@vcr/service/client";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const SERVICE_CLI_PATH = path.join(REPO_ROOT, "packages", "service", "dist", "cli.js");

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function ensureService(): Promise<void> {
  try {
    const res = await callLocalService("ping", {}, { timeoutMs: 400 });
    if (res.ok) return;
  } catch {
    // start detached
  }
  if (fs.existsSync(SERVICE_CLI_PATH)) {
    const child = spawn(process.execPath, [SERVICE_CLI_PATH], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: process.env,
    });
    child.unref();
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 120));
      try {
        const res = await callLocalService("ping", {}, { timeoutMs: 400 });
        if (res.ok) return;
      } catch {
        // retry
      }
    }
  }
}

const rawStdin = await readStdin();
let stdinJson: Record<string, unknown> = {};
if (rawStdin.trim()) {
  try {
    stdinJson = JSON.parse(rawStdin);
  } catch {
    stdinJson = { rawText: rawStdin.trim() };
  }
}

const hookEventName =
  process.argv[2] ||
  String(stdinJson.hook_event_name || stdinJson.event || process.env.HOOK_EVENT_NAME || "Unknown");
const workspacePath =
  String(stdinJson.cwd || stdinJson.workspace_path || process.env.PWD || process.cwd());

await ensureService();
const resp = await callLocalService("record_hook", {
  hookEventName,
  sessionId: stdinJson.session_id,
  turnId: stdinJson.turn_id,
  workspacePath,
  toolName: stdinJson.tool_name,
  raw: stdinJson,
});

console.log(JSON.stringify({ ok: resp.ok, hookEventName, workspacePath }));
