import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { PipeRequest } from "@vcr/contracts";
import { callLocalService } from "@vcr/service/client";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const PANEL_HTML_PATH = path.join(REPO_ROOT, "packages", "panel-ui", "dist", "panel.html");
const SERVICE_CLI_PATH = path.join(REPO_ROOT, "packages", "service", "dist", "cli.js");
const VIEWER_SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "viewer.mjs");
const LIVE_FRAME_PATH = path.join(REPO_ROOT, "scripts", "live-frame.html");
const PR_CARD_SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "pr-card.mjs");

const PANEL_URI = "ui://vcr/panel.html";
const PANEL_MIME = "text/html;profile=mcp-app";
const EXPECTED_SERVICE_VERSION = "0.6.0";
const activeViewers = new Set<ChildProcess>();

function cleanupViewers() {
  for (const child of activeViewers) {
    try {
      if (!child.killed && child.exitCode === null) child.kill();
    } catch {
      // best effort
    }
  }
  activeViewers.clear();
}
process.on("exit", cleanupViewers);

async function ensureLocalServiceRunning(): Promise<void> {
  try {
    const pong = await callLocalService("ping", {}, { timeoutMs: 800 });
    const res = pong.result as { pid?: number; serviceVersion?: string } | undefined;
    if (pong.ok && res?.serviceVersion === EXPECTED_SERVICE_VERSION) return;
    if (pong.ok && res?.pid && res.pid !== process.pid) {
      // Stale daemon from an earlier build — request graceful shutdown, else terminate cleanly
      await callLocalService("shutdown", {}, { timeoutMs: 500 }).catch(() => {});
      try {
        process.kill(res.pid, "SIGTERM");
      } catch {
        // already exited
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  } catch {
    // Spawn single-per-user background daemon detached
  }

  if (fs.existsSync(SERVICE_CLI_PATH)) {
    const child = spawn(process.execPath, [SERVICE_CLI_PATH], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: process.env,
    });
    child.unref();

    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        const pong = await callLocalService("ping", {}, { timeoutMs: 500 });
        if (pong.ok) return;
      } catch {
        // retry until pipe is listening
      }
    }
  }
}

async function service(method: PipeRequest["method"], args: Record<string, unknown> = {}) {
  const response = await callLocalService(method, args, { timeoutMs: 55000 });
  if (!response.ok) throw new Error(response.error || "Local service unavailable");
  return response;
}

function checkLiveBridge(workspacePath: string): { present: boolean; path?: string } {
  for (const rel of ["__vcr_live.html", path.join("public", "__vcr_live.html")]) {
    const candidate = path.join(workspacePath, rel);
    if (fs.existsSync(candidate)) return { present: true, path: candidate };
  }
  return { present: false };
}

async function launchViewer(args: {
  workspacePath: string;
  liveUrl?: string;
  sourceMode?: boolean;
  fullStack?: boolean;
  interactivePreview?: boolean;
  provider?: string;
  openBrowser?: boolean;
  installLiveBridge?: boolean;
}): Promise<Record<string, unknown>> {
  if (!fs.existsSync(VIEWER_SCRIPT_PATH)) {
    throw new Error("External viewer script is not bundled in this runtime.");
  }
  const workspacePath = fs.realpathSync(args.workspacePath);
  let bridge = checkLiveBridge(workspacePath);
  if (args.liveUrl && args.installLiveBridge && !bridge.present && fs.existsSync(LIVE_FRAME_PATH)) {
    const targetDir = fs.existsSync(path.join(workspacePath, "public")) && !fs.existsSync(path.join(workspacePath, "index.html"))
      ? path.join(workspacePath, "public")
      : workspacePath;
    const targetPath = path.join(targetDir, "__vcr_live.html");
    fs.copyFileSync(LIVE_FRAME_PATH, targetPath);
    bridge = { present: true, path: targetPath };
  }

  const cliArgs = [VIEWER_SCRIPT_PATH, workspacePath, "--json"];
  const liveOrigin = args.liveUrl ? new URL(args.liveUrl).origin : "";
  if (liveOrigin) {
    cliArgs.push("--live", liveOrigin);
    if (args.sourceMode !== false) {
      cliArgs.push("--source");
      const enableShadow = args.interactivePreview !== false;
      if (enableShadow) {
        cliArgs.push("--shadow-preview", "--fullstack");
      } else {
        cliArgs.push("--no-shadow");
        if (args.fullStack) cliArgs.push("--fullstack");
      }
    }
  }
  const provider = String(args.provider || process.env.VCR_PROVIDER || "auto");
  cliArgs.push("--provider", provider);
  if (args.openBrowser !== false) {
    cliArgs.push("--open");
  }

  const child = spawn(process.execPath, cliArgs, {
    cwd: REPO_ROOT,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, VCR_PROVIDER: provider },
  });
  activeViewers.add(child);
  child.once("exit", () => activeViewers.delete(child));

  const info = await new Promise<Record<string, unknown>>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error("Viewer startup timed out." + (stderr ? " " + stderr.trim() : "")));
    }, 10000);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 4000) stderr += chunk;
    });
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
      const nl = stdout.indexOf("\n");
      if (nl !== -1) {
        const line = stdout.slice(0, nl).trim();
        if (line.startsWith("{")) {
          clearTimeout(timer);
          try {
            resolve(JSON.parse(line));
          } catch (e) {
            reject(e);
          }
        }
      }
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Viewer exited early (code ${code ?? "null"}): ${stderr.trim() || "check local service"}`));
    });
  });

  return {
    ...info,
    pid: child.pid,
    zeroTouchProxy: !!args.liveUrl,
  };
}

const reviewMethods = {
  vcr_capture: "capture_page",
  vcr_timeline: "list_checkpoints",
  vcr_compare: "compare_checkpoints",
  vcr_pause: "pause_capture",
  vcr_keep_checkpoint: "keep_checkpoint",
} as const;

const workspace = { type: "string", description: "Absolute path of the local project being reviewed" };
const reviewTools = [
  {
    name: "vcr_capture",
    description:
      "Capture a local HTTP dev page in a fresh Chromium session. Only pass monitor=true when the user requests follow-up captures after coding tools.",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: workspace,
        url: { type: "string" },
        viewport: { type: "string", enum: ["desktop", "tablet", "mobile"] },
        monitor: { type: "boolean" },
      },
      required: ["workspacePath", "url"],
    },
    _meta: { ui: { resourceUri: PANEL_URI } },
  },
  {
    name: "vcr_timeline",
    description: "List saved visual checkpoints for a project.",
    inputSchema: { type: "object", properties: { workspacePath: workspace, thumbnailIds: {type:"array", maxItems:8, items:{type:"string"}} }, required: ["workspacePath"] },
  },
  {
    name: "vcr_pause",
    description: "Stop automatic recording for this project.",
    inputSchema: { type: "object", properties: { workspacePath: workspace }, required: ["workspacePath"] },
  },
  {
    name: "vcr_compare",
    description: "Compare two recorded checkpoints and view their visual changes and source diffs.",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: workspace,
        beforeCheckpointId: { type: "string" },
        afterCheckpointId: { type: "string" },
      },
      required: ["workspacePath", "beforeCheckpointId", "afterCheckpointId"],
    },
    _meta: { ui: { resourceUri: PANEL_URI } },
  },
  {
    name: "vcr_restore_checkpoint",
    description:
      "Restore workspace source files back to a saved checkpoint (1-click Undo) or redo the previous undo (redo=true), then refresh the preview.",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: workspace,
        checkpointId: { type: "string", description: "Optional target checkpoint ID to restore source files from." },
        undo: { type: "boolean", description: "Set true to undo the most recent change." },
        redo: { type: "boolean", description: "Set true to redo the last undone change." },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of relative file paths to restore.",
        },
      },
      required: ["workspacePath"],
    },
  },
  {
    name: "vcr_keep_checkpoint",
    description: "Mark a checkpoint as kept/accepted so it becomes the new baseline for future comparisons.",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: workspace,
        checkpointId: { type: "string" },
      },
      required: ["workspacePath"],
    },
  },
];

const server = new Server(
  { name: "amirror", version: "0.6.0" },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: PANEL_URI,
      name: "AMirror Panel",
      description: "Live split visual diff, code diff, Undo/Redo, and element selection canvas",
      mimeType: PANEL_MIME,
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== PANEL_URI) {
    throw new Error(`Unknown resource: ${request.params.uri}`);
  }
  const html = fs.existsSync(PANEL_HTML_PATH)
    ? fs.readFileSync(PANEL_HTML_PATH, "utf8")
    : "<html><body><h1>AMirror Panel not built yet</h1></body></html>";

  return {
    contents: [
      {
        uri: PANEL_URI,
        mimeType: PANEL_MIME,
        text: html,
        _meta: {
          "openai/ui": { availableDisplayModes: ["fullscreen"] },
          ui: {
            prefersBorder: true,
            csp: { connectDomains: [], frameDomains: [] },
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    ...reviewTools,
    {
      name: "vcr_open_panel",
      description:
        "Open the AMirror interactive panel in the side pane or sidebar to watch live edits, inspect before/after diffs, Undo/Redo, and target elements.",
      inputSchema: {
        type: "object",
        properties: {
          workspacePath: workspace,
          autoWatch: { type: "boolean", description: "Automatically detect a running dev server and start watching (default true)." },
        },
      },
      _meta: {
        ui: { resourceUri: PANEL_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "AMirror", hideFloatingComposer: false },
            { type: "global", title: "AMirror" },
          ],
        },
        "openai/ui": { resourceUri: PANEL_URI, surface: "conversation_panel" },
      },
    },
    {
      name: "vcr_open_live_viewer",
      description:
        "Launch the AMirror full-window interactive split workbench (original site untouched on the left, live mirror and isolated full-stack shadow preview with API inspector on the right).",
      inputSchema: {
        type: "object",
        properties: {
          workspacePath: workspace,
          liveUrl: {
            type: "string",
            description: "Optional loopback dev server origin (e.g. http://127.0.0.1:5173) for interactive split editing.",
          },
          sourceMode: {
            type: "boolean",
            description: "Enable numbered source-code edit proposals with diff review and Accept/Reject/Undo (default true when liveUrl is set).",
          },
          interactivePreview: {
            type: "boolean",
            description: "Enable universal isolated right-pane full-stack shadow preview before accepting (default true for all workspaces).",
          },
          provider: {
            type: "string",
            enum: ["auto", "agy", "codex"],
            description: "AI CLI provider for live edit proposals (default auto; uses Antigravity agy or Codex).",
          },
          openBrowser: {
            type: "boolean",
            description: "Open the private one-time local viewer link in the desktop browser (default true).",
          },
          installLiveBridge: {
            type: "boolean",
            description: "If __vcr_live.html is not yet present in the workspace, copy live-frame.html there.",
          },
        },
        required: ["workspacePath"],
      },
    },
    {
      name: "vcr_status",
      description:
        "Check local Visual Change Review service status, detected web apps, hook counts, and active monitoring spans.",
      inputSchema: {
        type: "object",
        properties: {
          workspacePath: { type: "string" },
        },
      },
    },
    {
      name: "vcr_record_hook",
      description: "Record a trusted desktop lifecycle event (SessionStart, PreToolUse, PostToolUse, Stop).",
      inputSchema: {
        type: "object",
        properties: {
          hook_event_name: { type: "string" },
          session_id: { type: "string" },
          turn_id: { type: "string" },
          workspace_path: { type: "string" },
          tool_name: { type: "string" },
        },
        required: ["hook_event_name"],
      },
    },
    {
      name: "vcr_attach_selection",
      description:
        "Attach one or multiple selected UI elements and their approved comparison context to the current review session while omitting excluded regions.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          appId: { type: "string" },
          checkpointId: { type: "string" },
          compareBeforeCheckpointId: { type: "string" },
          scope: { type: "string" },
          element: { type: "object" },
          targets: {
            type: "array",
            items: {
              type: "object",
              properties: {
                element: { type: "object" },
                scope: { type: "string" },
              },
              required: ["element"],
            },
            description: "Multiple selected UI targets with individual scopes.",
          },
          excludedCount: { type: "number" },
        },
        required: ["checkpointId"],
      },
    },
    {
      name: "vcr_verify_ui",
      description:
        "Closed-loop self-verification check for AI coding agents: inspects local web app across responsive viewports for console errors, failed network requests, horizontal overflow, broken images, accessibility issues, and baseline layout shifts.",
      inputSchema: {
        type: "object",
        properties: {
          workspacePath: workspace,
          url: { type: "string", description: "Loopback HTTP dev URL (e.g. http://127.0.0.1:5173)" },
          viewports: {
            type: "array",
            items: { type: "string", enum: ["desktop", "tablet", "mobile"] },
            description: "Viewports to audit (default ['desktop', 'mobile']).",
          },
          compareToBaseline: {
            type: "boolean",
            description: "Compare live render against latest saved checkpoint of the same viewport (default true).",
          },
        },
        required: ["workspacePath", "url"],
      },
    },
    {
      name: "vcr_export_pr_card",
      description:
        "Export a self-contained interactive Before/After HTML Visual PR Evidence Card and GitHub/GitLab Pull Request Markdown summary, optionally publishing it live to AMirror PR Cloud (Cloudflare R2).",
      inputSchema: {
        type: "object",
        properties: {
          workspacePath: workspace,
          beforeCheckpointId: { type: "string", description: "Optional baseline checkpoint ID (defaults to kept baseline or first checkpoint)." },
          afterCheckpointId: { type: "string", description: "Optional target checkpoint ID (defaults to latest checkpoint)." },
          outDir: { type: "string", description: "Optional output directory (defaults to <workspacePath>/.amirror-pr)." },
          publish: { type: "boolean", description: "When true, uploads the interactive PR card to AMirror PR Cloud (Cloudflare R2) and returns a live shareable URL." },
          cloudUrl: { type: "string", description: "Optional custom AMirror PR Cloud Worker URL." },
        },
        required: ["workspacePath"],
      },
    },
    {
      name: "vcr_open_external_browser",
      description:
        "Preserve comparison pair, selected change, and pending decisions when an embedded preview is blocked and requires browser handoff.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string" },
          beforeCheckpointId: { type: "string" },
          afterCheckpointId: { type: "string" },
          selectedChangeId: { type: "string" },
          pendingDecisions: { type: "object" },
        },
        required: ["url"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    return await handleTool(request.params);
  } catch (err) {
    return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] };
  }
});

async function resolveWorkspacePath(explicit?: unknown): Promise<{
  workspacePath: string;
  recentProjects: Array<{
    workspacePath: string;
    name: string;
    devUrl?: string;
    checkpointCount: number;
    monitoring: boolean;
    updatedAt: string;
  }>;
}> {
  const status = (await service("status")).result as {
    recentProjects?: Array<{
      workspacePath: string;
      name: string;
      devUrl?: string;
      checkpointCount: number;
      monitoring: boolean;
      updatedAt: string;
    }>;
    projects?: Array<{ workspacePaths?: string[] }>;
  };
  const recentProjects = status.recentProjects ?? [];

  if (typeof explicit === "string" && explicit.trim()) {
    return { workspacePath: explicit.trim(), recentProjects };
  }
  if (process.env.VCR_DEFAULT_WORKSPACE && fs.existsSync(process.env.VCR_DEFAULT_WORKSPACE)) {
    return { workspacePath: process.env.VCR_DEFAULT_WORKSPACE, recentProjects };
  }
  if (recentProjects.length > 0 && fs.existsSync(recentProjects[0].workspacePath)) {
    return { workspacePath: recentProjects[0].workspacePath, recentProjects };
  }
  const fallback = status.projects?.at(-1)?.workspacePaths?.[0];
  if (fallback && fs.existsSync(fallback)) {
    return { workspacePath: fallback, recentProjects };
  }
  return { workspacePath: "", recentProjects };
}

async function handleTool(params: { name: string; arguments?: Record<string, unknown> }) {
  const { name, arguments: args = {} } = params;
  await ensureLocalServiceRunning();

  if (Object.hasOwn(reviewMethods, name)) {
    const method = reviewMethods[name as keyof typeof reviewMethods];
    const { result } = await service(method, args);
    const data = result as any;
    const summary =
      name === "vcr_compare"
        ? { changes: data.changes.length, pixelDiffRatio: data.ratio, uncertainMatches: data.uncertain.length }
        : {
            monitoring: !!data.monitoring,
            checkpoints: data.checkpoints.map(({ id, seq, cause, timestamp, completeness }: any) => ({
              id,
              seq,
              cause,
              timestamp,
              completeness,
            })),
          };
    const panelOnlyData = {
      workspacePath: args.workspacePath,
      data,
      beforeCheckpointId: args.beforeCheckpointId,
      afterCheckpointId: args.afterCheckpointId,
    };
    return {
      content: [{ type: "text", text: JSON.stringify(summary) }],
      structuredContent: { panelOnlyData },
      _meta: { panelOnlyData },
    };
  }

  switch (name) {
    case "vcr_open_panel": {
      const { workspacePath, recentProjects } = await resolveWorkspacePath(args.workspacePath);
      if (!workspacePath) {
        const emptyData = { workspacePath: "", checkpoints: [], recentProjects };
        const panelOnlyData = { workspacePath: "", data: emptyData };
        return {
          content: [{ type: "text", text: "AMirror ready. Choose a project or enter a project folder to start watching." }],
          structuredContent: { panelOnlyData },
          _meta: { ui: { resourceUri: PANEL_URI }, panelOnlyData },
        };
      }
      const { result } = await service("auto_connect", {
        workspacePath,
        autoWatch: args.autoWatch !== false,
      });
      const data = result as any;
      const panelOnlyData = { workspacePath, data };
      return {
        content: [
          {
            type: "text",
            text:
              "AMirror ready for " +
              path.basename(workspacePath) +
              (data.autoConnected ? " (auto-connected & watching " + data.detectedUrl + ")" : "") +
              ". Saved checkpoints: " +
              (data.checkpoints?.length ?? 0) +
              ".",
          },
        ],
        structuredContent: { panelOnlyData },
        _meta: { ui: { resourceUri: PANEL_URI }, panelOnlyData },
      };
    }

    case "vcr_restore_checkpoint": {
      const { result } = await service("restore_checkpoint", args);
      const data = result as any;
      const panelOnlyData = {
        workspacePath: args.workspacePath,
        data: data.timeline,
        restoreResult: {
          action: data.action,
          targetLabel: data.targetLabel,
          restoredFiles: data.restoredFiles,
          removedFiles: data.removedFiles,
        },
      };
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              action: data.action,
              targetLabel: data.targetLabel,
              restoredFiles: data.restoredFiles,
              removedFiles: data.removedFiles,
              restoredCheckpointId: data.restoredCheckpointId,
            }),
          },
        ],
        structuredContent: { panelOnlyData },
        _meta: { panelOnlyData },
      };
    }

    case "vcr_open_live_viewer": {
      const { workspacePath } = await resolveWorkspacePath(args.workspacePath);
      if (!workspacePath) throw new Error("Provide workspacePath to launch the live viewer.");
      const info = await launchViewer({
        workspacePath,
        liveUrl: typeof args.liveUrl === "string" ? args.liveUrl : undefined,
        sourceMode: typeof args.sourceMode === "boolean" ? args.sourceMode : undefined,
        fullStack: typeof args.fullStack === "boolean" ? args.fullStack : undefined,
        interactivePreview: typeof args.interactivePreview === "boolean" ? args.interactivePreview : undefined,
        provider: typeof args.provider === "string" ? args.provider : undefined,
        openBrowser: typeof args.openBrowser === "boolean" ? args.openBrowser : undefined,
        installLiveBridge: typeof args.installLiveBridge === "boolean" ? args.installLiveBridge : undefined,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(info) }],
        structuredContent: info,
      };
    }

    case "vcr_status": {
      const registration = args.workspacePath ? ((await service("register_project", args)).result as any) : null;
      const status = (await service("status")).result as any;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              projects: registration ? [registration.project] : status.projects ?? [],
              apps: registration?.apps ?? [],
              hookCount: status.hookCount,
              tabEventCount: status.tabEventCount,
              checkpointCount: status.checkpointCount,
            }),
          },
        ],
      };
    }

    case "vcr_record_hook": {
      const res = await service("record_hook", {
        hookEventName: args.hook_event_name,
        sessionId: args.session_id,
        turnId: args.turn_id,
        workspacePath: args.workspace_path,
        toolName: args.tool_name,
      });
      return {
        content: [{ type: "text", text: JSON.stringify({ recorded: res.ok, event: res.result }) }],
      };
    }

    case "vcr_attach_selection": {
      const targets = Array.isArray(args.targets) ? args.targets : [];
      const primaryElement = args.element ?? (targets[0] as any)?.element;
      if (!primaryElement) {
        throw new Error("Provide at least one target element to attach.");
      }
      const res = await service("attach_selection", {
        ...args,
        element: primaryElement,
        ...(targets.length ? { targets } : {}),
      } as Record<string, unknown>);
      const count = targets.length > 0 ? targets.length : 1;
      return {
        content: [
          {
            type: "text",
            text: `${count} target${count === 1 ? "" : "s"} attached for checkpoint ${String(args.checkpointId)} (scope: ${String(
              args.scope || "selected_instance",
            )}, excluded items omitted: ${Number(args.excludedCount || 0)}).`,
          },
        ],
        _meta: {
          selection: res.result,
        },
      };
    }

    case "vcr_verify_ui": {
      const { workspacePath } = await resolveWorkspacePath(args.workspacePath);
      if (!workspacePath) throw new Error("Provide workspacePath to verify UI.");
      const res = await service("verify_ui", { ...args, workspacePath });
      return {
        content: [{ type: "text", text: JSON.stringify(res.result) }],
        structuredContent: res.result as Record<string, unknown>,
      };
    }

    case "vcr_export_pr_card": {
      const { workspacePath } = await resolveWorkspacePath(args.workspacePath);
      if (!workspacePath) throw new Error("Provide workspacePath to export a PR card.");
      const timeline = (await service("list_checkpoints", { workspacePath })).result as {
        checkpoints: Array<{ id: string; seq: number }>;
        keptCheckpointId?: string;
        keptBaselineId?: string;
      };
      if (!timeline.checkpoints || timeline.checkpoints.length === 0) {
        throw new Error("No saved checkpoints found for this workspace. Capture at least one checkpoint first.");
      }
      const afterCp = args.afterCheckpointId
        ? timeline.checkpoints.find((c) => c.id === args.afterCheckpointId)
        : timeline.checkpoints.at(-1);
      const baselineId = timeline.keptCheckpointId ?? timeline.keptBaselineId;
      const beforeCp = args.beforeCheckpointId
        ? timeline.checkpoints.find((c) => c.id === args.beforeCheckpointId)
        : timeline.checkpoints.find((c) => c.id === baselineId) ?? timeline.checkpoints[0];
      if (!beforeCp || !afterCp) throw new Error("Requested checkpoint ID not found in workspace history.");
      const comparison = (
        await service("compare_checkpoints", {
          workspacePath,
          beforeCheckpointId: beforeCp.id,
          afterCheckpointId: afterCp.id,
        })
      ).result;
      const prMod = await import(pathToFileURL(PR_CARD_SCRIPT_PATH).href);
      const card = prMod.writePrEvidenceCard({
        workspacePath,
        beforeLabel: `#${beforeCp.seq}`,
        afterLabel: `#${afterCp.seq}`,
        comparison,
        outDir: typeof args.outDir === "string" ? args.outDir : undefined,
      });
      const { html: _omitHtml, ...summaryCard } = card;
      let published: Record<string, unknown> | undefined;
      if (args.publish === true) {
        published = await prMod.publishPrEvidenceCard(card, {
          cloudUrl: typeof args.cloudUrl === "string" ? args.cloudUrl : undefined,
        });
      }
      const payload = {
        ...summaryCard,
        ...(published
          ? {
              liveUrl: published.url,
              markdownUrl: published.markdownUrl,
              expiresAt: published.expiresAt,
              markdown: published.markdown,
            }
          : {}),
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    }

    case "vcr_open_external_browser": {
      await service("set_panel_state", {
        beforeCheckpointId: args.beforeCheckpointId,
        afterCheckpointId: args.afterCheckpointId,
        selectedChangeId: args.selectedChangeId,
        pendingDecisions: args.pendingDecisions,
      });
      const res = await service("request_browser_handoff", { url: args.url });
      return {
        content: [
          {
            type: "text",
            text: `Prepared browser handoff for ${String(
              args.url,
            )} while preserving comparison pair and pending decisions.`,
          },
        ],
        _meta: {
          handoff: res.result,
        },
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const transport = new StdioServerTransport();
await server.connect(transport);
