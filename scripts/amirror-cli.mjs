#!/usr/bin/env node
// AMirror universal CLI:
//   amirror init [--host antigravity|claude|codex|cursor|print] [--provider auto|agy|codex] [--no-hooks]
//   amirror live <workspace> --url <http://127.0.0.1:PORT> [--provider auto|agy|codex] [--no-shadow]
//   amirror verify <workspace> --url <http://127.0.0.1:PORT> [--viewports desktop,mobile] [--json]
//   amirror pr-card <workspace> [--out <dir>] [--before <id>] [--after <id>]
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SERVER_JS = path.join(ROOT, "packages", "mcp-adapter", "dist", "server.js");
const HOOK_CLI_JS = path.join(ROOT, "packages", "mcp-adapter", "dist", "hook-cli.js");
const SERVICE_CLI_JS = path.join(ROOT, "packages", "service", "dist", "cli.js");
const VIEWER_MJS = path.join(ROOT, "scripts", "viewer.mjs");
const SKILL_MD = path.join(ROOT, "plugin", "skills", "amirror", "SKILL.md");

function toSlash(p) {
  return p.replaceAll("\\", "/");
}

function getFlag(args, name, fallback = undefined) {
  const idx = args.indexOf(name);
  if (idx === -1) return fallback;
  const next = args[idx + 1];
  if (!next || next.startsWith("--")) return fallback;
  return next;
}

function printHelp() {
  console.log(`AMirror CLI v0.6.0 — Live Split Full-Stack Sandbox & Visual Diff

Usage:
  amirror init [--host antigravity|claude|codex|cursor|print] [--provider auto|agy|codex] [--no-hooks]
      Install or print portable MCP configuration for Antigravity, Claude Code, Codex, or Cursor.

  amirror live [workspace] --url <http://127.0.0.1:PORT> [--provider auto|agy|codex] [--no-shadow]
      Launch the zero-touch full-window Live Split Workbench with universal full-stack shadow preview.

  amirror verify [workspace] --url <http://127.0.0.1:PORT> [--viewports desktop,mobile] [--json]
      Run closed-loop UI verification (console errors, network 4xx/5xx, overflow, broken media, layout shifts).

  amirror pr-card [workspace] [--out <dir>] [--before <id>] [--after <id>] [--publish] [--cloud-url <url>]
      Export a self-contained interactive Before/After HTML Visual PR Card and GitHub Markdown summary (optionally publishing live to Cloudflare R2).
`);
}

async function ensureServiceRunning() {
  const { callLocalService } = await import(pathToFileURL(path.join(ROOT, "packages", "service", "dist", "pipe-client.js")).href);
  try {
    const pong = await callLocalService("ping", {}, { timeoutMs: 800 });
    if (pong.ok) return callLocalService;
  } catch {
    // spawn detached background daemon
  }
  if (!fs.existsSync(SERVICE_CLI_JS)) {
    throw new Error("AMirror is not built yet. Run `npm run build` in " + ROOT);
  }
  const child = spawn(process.execPath, [SERVICE_CLI_JS], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: process.env,
  });
  child.unref();
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      const pong = await callLocalService("ping", {}, { timeoutMs: 500 });
      if (pong.ok) return callLocalService;
    } catch {
      // retry
    }
  }
  throw new Error("Could not connect to AMirror local service.");
}

function buildAntigravityAssets(provider, noHooks) {
  const nodeSlash = toSlash(process.execPath);
  const serverSlash = toSlash(SERVER_JS);
  const hookSlash = toSlash(HOOK_CLI_JS);

  const pluginJson = {
    name: "amirror",
    displayName: "AMirror",
    version: "0.6.0",
    description:
      "AMirror — live split-screen full-stack sandbox, visual and code diff review, closed-loop UI verification, PR evidence cards, and 1-click Undo.",
    logo: "assets/logo.svg",
    suggestedPrompts: [
      "Open AMirror for this project and watch live changes",
      "Launch the AMirror live split workbench for my local dev server",
      "Run AMirror UI verification across desktop and mobile",
      "Export an AMirror Visual PR Evidence Card for this workspace",
    ],
  };

  const mcpConfig = {
    mcpServers: {
      amirror: {
        command: nodeSlash,
        args: [serverSlash],
        env: {
          VCR_PROVIDER: provider,
          VCR_HOST: "antigravity",
        },
      },
    },
  };

  const hookBase = `"${nodeSlash}" "${hookSlash}" --host antigravity`;
  const hooksJson = noHooks
    ? null
    : {
        amirror: {
          SessionStart: [{ type: "command", command: `${hookBase} SessionStart`, timeout: 5 }],
          PreToolUse: [
            {
              matcher: "edit_file|write_file|run_command",
              hooks: [{ type: "command", command: `${hookBase} PreToolUse`, timeout: 5 }],
            },
          ],
          PostToolUse: [
            {
              matcher: "edit_file|write_file|run_command",
              hooks: [{ type: "command", command: `${hookBase} PostToolUse`, timeout: 5 }],
            },
          ],
          Stop: [{ type: "command", command: `${hookBase} Stop`, timeout: 5 }],
        },
      };

  return { pluginJson, mcpConfig, hooksJson };
}

function cmdInit(args) {
  const host = (getFlag(args, "--host", "print") || "print").toLowerCase();
  const provider = getFlag(args, "--provider", "auto") || "auto";
  const noHooks = args.includes("--no-hooks");

  if (!fs.existsSync(SERVER_JS)) {
    console.warn("Warning: dist build not found at " + SERVER_JS + ". Run `npm run build` first.");
  }

  const nodeSlash = toSlash(process.execPath);
  const serverSlash = toSlash(SERVER_JS);

  if (host === "antigravity") {
    const pluginDir = path.join(os.homedir(), ".gemini", "config", "plugins", "amirror");
    fs.mkdirSync(path.join(pluginDir, "assets"), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, "skills", "amirror"), { recursive: true });
    const { pluginJson, mcpConfig, hooksJson } = buildAntigravityAssets(provider, noHooks);
    fs.writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify(pluginJson, null, 2), "utf8");
    fs.writeFileSync(path.join(pluginDir, "mcp_config.json"), JSON.stringify(mcpConfig, null, 2), "utf8");
    if (hooksJson) {
      fs.writeFileSync(path.join(pluginDir, "hooks.json"), JSON.stringify(hooksJson, null, 2), "utf8");
    } else if (fs.existsSync(path.join(pluginDir, "hooks.json"))) {
      fs.unlinkSync(path.join(pluginDir, "hooks.json"));
    }
    if (fs.existsSync(SKILL_MD)) {
      fs.copyFileSync(SKILL_MD, path.join(pluginDir, "skills", "amirror", "SKILL.md"));
    }
    console.log(`Installed AMirror for Antigravity at ${pluginDir} (hooks: ${noHooks ? "disabled (public-safe)" : "enabled"}).`);
    return;
  }

  if (host === "claude") {
    console.log("# Run this command to add AMirror to Claude Code:");
    console.log(`claude mcp add amirror -- "${nodeSlash}" "${serverSlash}"`);
    return;
  }

  if (host === "cursor") {
    const snippet = {
      mcpServers: {
        amirror: {
          command: nodeSlash,
          args: [serverSlash],
          env: { VCR_PROVIDER: provider, VCR_HOST: "cursor" },
        },
      },
    };
    console.log("# Add this to ~/.cursor/mcp.json (or .cursor/mcp.json):");
    console.log(JSON.stringify(snippet, null, 2));
    return;
  }

  if (host === "codex") {
    console.log("# Run the Codex Desktop installer from the AMirror repo root:");
    console.log(`powershell -ExecutionPolicy Bypass -File "${path.join(ROOT, "scripts", "install-desktop.ps1")}"`);
    return;
  }

  // Default: print portable config for all supported hosts
  console.log(
    JSON.stringify(
      {
        runtimeRoot: ROOT,
        antigravity: buildAntigravityAssets(provider, noHooks).mcpConfig,
        claudeCodeCommand: `claude mcp add amirror -- "${nodeSlash}" "${serverSlash}"`,
        cursorMcpJson: {
          mcpServers: {
            amirror: { command: nodeSlash, args: [serverSlash], env: { VCR_PROVIDER: provider } },
          },
        },
      },
      null,
      2,
    ),
  );
}

function cmdLive(args) {
  const pos = args.filter((a, i) => !a.startsWith("--") && (i === 0 || !["--url", "--provider"].includes(args[i - 1])));
  const workspace = path.resolve(pos[0] || process.cwd());
  const url = getFlag(args, "--url");
  if (!url) {
    throw new Error("Provide --url http://127.0.0.1:<port>");
  }
  const provider = getFlag(args, "--provider", "auto");
  const viewerArgs = [VIEWER_MJS, workspace, "--live", url, "--source", "--provider", provider, "--open"];
  if (args.includes("--no-shadow")) {
    viewerArgs.push("--no-shadow");
  } else {
    viewerArgs.push("--shadow-preview", "--fullstack");
  }
  const child = spawn(process.execPath, viewerArgs, { stdio: "inherit", env: process.env });
  child.on("exit", (code) => process.exit(code ?? 0));
}

async function cmdVerify(args) {
  const pos = args.filter((a, i) => !a.startsWith("--") && (i === 0 || !["--url", "--viewports"].includes(args[i - 1])));
  const workspacePath = path.resolve(pos[0] || process.cwd());
  const url = getFlag(args, "--url");
  if (!url) {
    throw new Error("Provide --url http://127.0.0.1:<port>");
  }
  const vpRaw = getFlag(args, "--viewports", "desktop,mobile");
  const viewports = vpRaw.split(",").map((s) => s.trim()).filter(Boolean);
  const asJson = args.includes("--json");

  const callLocalService = await ensureServiceRunning();
  const res = await callLocalService("verify_ui", { workspacePath, url, viewports }, { timeoutMs: 60000 });
  if (!res.ok) throw new Error(res.error || "Verification failed");
  const report = res.result;

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(report.summary);
    for (const vp of report.viewports) {
      console.log(
        `  - ${vp.viewport} (${vp.width}x${vp.height}): HTTP ${vp.httpStatus}, consoleErr=${vp.consoleErrorCount}, netErr=${vp.networkErrorCount}, overflow=${vp.horizontalOverflowPx}px, brokenImg=${vp.brokenImageCount}`,
      );
    }
    for (const issue of report.issues) {
      console.log(`  [${issue.severity.toUpperCase()} · ${issue.viewport} · ${issue.category}] ${issue.message}${issue.selector ? " (" + issue.selector + ")" : ""}`);
    }
  }
  process.exit(report.passed ? 0 : 1);
}

async function cmdPrCard(args) {
  const pos = args.filter((a, i) => !a.startsWith("--") && (i === 0 || !["--out", "--before", "--after", "--cloud-url"].includes(args[i - 1])));
  const workspacePath = path.resolve(pos[0] || process.cwd());
  const outDir = getFlag(args, "--out");
  const beforeId = getFlag(args, "--before");
  const afterId = getFlag(args, "--after");
  const shouldPublish = args.includes("--publish");
  const cloudUrl = getFlag(args, "--cloud-url");

  const callLocalService = await ensureServiceRunning();
  const tlRes = await callLocalService("list_checkpoints", { workspacePath }, { timeoutMs: 30000 });
  if (!tlRes.ok) throw new Error(tlRes.error || "Could not load checkpoints");
  const timeline = tlRes.result;
  if (!timeline.checkpoints?.length) {
    throw new Error("No checkpoints saved for " + workspacePath + ". Run a capture first.");
  }
  const afterCp = afterId ? timeline.checkpoints.find((c) => c.id === afterId) : timeline.checkpoints.at(-1);
  const baselineId = timeline.keptCheckpointId ?? timeline.keptBaselineId;
  const beforeCp = beforeId
    ? timeline.checkpoints.find((c) => c.id === beforeId)
    : timeline.checkpoints.find((c) => c.id === baselineId) ?? timeline.checkpoints[0];
  if (!beforeCp || !afterCp) throw new Error("Requested checkpoint ID not found.");

  const cmpRes = await callLocalService(
    "compare_checkpoints",
    { workspacePath, beforeCheckpointId: beforeCp.id, afterCheckpointId: afterCp.id },
    { timeoutMs: 45000 },
  );
  if (!cmpRes.ok) throw new Error(cmpRes.error || "Comparison failed");

  const { writePrEvidenceCard, publishPrEvidenceCard } = await import(pathToFileURL(path.join(ROOT, "scripts", "pr-card.mjs")).href);
  const card = writePrEvidenceCard({
    workspacePath,
    beforeLabel: `#${beforeCp.seq}`,
    afterLabel: `#${afterCp.seq}`,
    comparison: cmpRes.result,
    outDir,
  });
  let published = null;
  if (shouldPublish) {
    published = await publishPrEvidenceCard(card, { cloudUrl });
  }
  console.log(
    JSON.stringify(
      {
        htmlPath: card.htmlPath,
        markdownPath: card.markdownPath,
        changeCount: card.changeCount,
        fileDiffCount: card.fileDiffCount,
        ...(published ? { liveUrl: published.url, markdownUrl: published.markdownUrl, expiresAt: published.expiresAt } : {}),
      },
      null,
      2,
    ),
  );
}

const [, , cmd, ...rest] = process.argv;
if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
  printHelp();
  process.exit(0);
}

try {
  if (cmd === "init") cmdInit(rest);
  else if (cmd === "live") cmdLive(rest);
  else if (cmd === "verify") await cmdVerify(rest);
  else if (cmd === "pr-card") await cmdPrCard(rest);
  else {
    console.error(`Unknown command: ${cmd}\n`);
    printHelp();
    process.exit(1);
  }
} catch (err) {
  console.error("AMirror error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
}
