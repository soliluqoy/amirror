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

async function spawnServiceAndWait(): Promise<void> {
  if (!fs.existsSync(SERVICE_CLI_PATH)) return;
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
      // retry until pipe is listening
    }
  }
}

const args = process.argv.slice(2);
const hostIdx = args.indexOf("--host");
const explicitHost = hostIdx >= 0 ? String(args[hostIdx + 1] || "").toLowerCase() : "";
const positionalEvent = args.find((a, i) => !a.startsWith("--") && (hostIdx < 0 || i !== hostIdx + 1));

const rawStdin = await readStdin();
let stdinJson: Record<string, unknown> = {};
if (rawStdin.trim()) {
  try {
    stdinJson = JSON.parse(rawStdin);
  } catch {
    stdinJson = { rawText: rawStdin.trim() };
  }
}

const isAntigravity =
  explicitHost === "antigravity" ||
  (!explicitHost &&
    ("hookEventName" in stdinJson || "conversationId" in stdinJson || "workspacePaths" in stdinJson));

const hookEventName =
  positionalEvent ||
  String(
    stdinJson.hookEventName ||
      stdinJson.hook_event_name ||
      stdinJson.event ||
      process.env.HOOK_EVENT_NAME ||
      "Unknown",
  );

const workspacePaths = Array.isArray(stdinJson.workspacePaths) ? stdinJson.workspacePaths : [];
const workspacePath = String(
  stdinJson.cwd ||
    (typeof workspacePaths[0] === "string" ? workspacePaths[0] : "") ||
    stdinJson.workspace_path ||
    process.env.PWD ||
    process.cwd(),
);

const toolCall =
  stdinJson.toolCall && typeof stdinJson.toolCall === "object"
    ? (stdinJson.toolCall as Record<string, unknown>)
    : undefined;
const toolName =
  (typeof toolCall?.name === "string" ? toolCall.name : undefined) ||
  (typeof stdinJson.tool_name === "string" ? stdinJson.tool_name : undefined);

const sessionId =
  (typeof stdinJson.conversationId === "string" ? stdinJson.conversationId : undefined) ||
  (typeof stdinJson.session_id === "string" ? stdinJson.session_id : undefined);

const turnId =
  stdinJson.stepIdx !== undefined
    ? String(stdinJson.stepIdx)
    : typeof stdinJson.turn_id === "string"
      ? stdinJson.turn_id
      : undefined;

function emitHostOk() {
  if (isAntigravity) {
    // Antigravity parses stdout with strict protojson per event schema.
    if (hookEventName === "PreToolUse") {
      console.log(JSON.stringify({ decision: "allow" }));
    } else {
      console.log("{}");
    }
    return;
  }
  console.log(JSON.stringify({ continue: true }));
}

const hookPayload = {
  hookEventName,
  sessionId,
  turnId,
  workspacePath,
  toolName,
};

try {
  let resp: Awaited<ReturnType<typeof callLocalService>>;
  try {
    resp = await callLocalService("record_hook", hookPayload, { timeoutMs: 1200 });
  } catch {
    await spawnServiceAndWait();
    resp = await callLocalService("record_hook", hookPayload, { timeoutMs: 1500 });
  }
  if (!resp.ok) throw new Error(resp.error);
  emitHostOk();
} catch {
  if (isAntigravity) {
    emitHostOk();
  } else {
    console.error("AMirror could not record this event. Coding can continue.");
  }
}
