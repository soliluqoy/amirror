import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { callLocalService } from "@vcr/service/client";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const PANEL_HTML_PATH = path.join(REPO_ROOT, "packages", "panel-ui", "dist", "panel.html");
const SERVICE_CLI_PATH = path.join(REPO_ROOT, "packages", "service", "dist", "cli.js");

const PANEL_URI = "ui://vcr/panel.html";
const PANEL_MIME = "text/html;profile=mcp-app";

async function ensureLocalServiceRunning(): Promise<void> {
  try {
    const pong = await callLocalService("ping", {}, { timeoutMs: 800 });
    if (pong.ok) return;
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

    for (let i = 0; i < 15; i++) {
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

const server = new Server(
  { name: "visual-change-review", version: "0.1.0" },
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
      name: "Visual Change Review Panel",
      description: "Side-by-side visual comparison and element selection canvas",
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
    : "<html><body><h1>Visual Change Review Panel not built yet</h1></body></html>";

  return {
    contents: [
      {
        uri: PANEL_URI,
        mimeType: PANEL_MIME,
        text: html,
        _meta: {
          ui: {
            prefersBorder: true,
            csp: {
              connectDomains: ["http://127.0.0.1:*", "http://localhost:*"],
              frameDomains: ["http://127.0.0.1:*", "http://localhost:*"],
            },
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "vcr_open_panel",
      description:
        "Open the Visual Change Review conversation panel to compare checkpoints, inspect live views, and select elements for isolated revision.",
      inputSchema: {
        type: "object",
        properties: {
          workspacePath: { type: "string", description: "Workspace root directory to monitor" },
        },
      },
      _meta: {
        ui: { resourceUri: PANEL_URI },
        "openai/ui": { resourceUri: PANEL_URI, surface: "conversation_panel" },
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
        "Attach a selected UI element and its approved comparison context to the current review session while omitting excluded regions.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          appId: { type: "string" },
          checkpointId: { type: "string" },
          compareBeforeCheckpointId: { type: "string" },
          scope: { type: "string" },
          element: { type: "object" },
          excludedCount: { type: "number" },
        },
        required: ["checkpointId", "element"],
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
  const { name, arguments: args = {} } = request.params;
  await ensureLocalServiceRunning();

  switch (name) {
    case "vcr_open_panel": {
      if (args.workspacePath) {
        await callLocalService("register_project", {
          workspacePath: String(args.workspacePath),
        });
      }
      const status = await callLocalService("status");
      const panelState = await callLocalService("get_panel_state");
      // Keep raw/rich local service state in _meta (panel-only) and concise summary in content (model-visible)
      return {
        content: [
          {
            type: "text",
            text: `Visual Change Review panel ready. Active projects: ${
              ((status.result as any)?.projects ?? []).length
            }.`,
          },
        ],
        _meta: {
          ui: { resourceUri: PANEL_URI },
          panelOnlyData: {
            service: status.result,
            panelState: panelState.result,
          },
        },
      };
    }

    case "vcr_status": {
      if (args.workspacePath) {
        await callLocalService("register_project", {
          workspacePath: String(args.workspacePath),
        });
      }
      const status = await callLocalService("status");
      const hooks = await callLocalService("list_hooks");
      const tabEvents = await callLocalService("list_tab_events");
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: status.ok,
                projects: (status.result as any)?.projects ?? [],
                apps: (status.result as any)?.apps ?? [],
                hookCount: Array.isArray(hooks.result) ? hooks.result.length : 0,
                tabEventCount: Array.isArray(tabEvents.result) ? tabEvents.result.length : 0,
              },
              null,
              2,
            ),
          },
        ],
        _meta: {
          panelOnlyRawStatus: status.result,
        },
      };
    }

    case "vcr_record_hook": {
      const res = await callLocalService("record_hook", {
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
      const res = await callLocalService("attach_selection", args as Record<string, unknown>);
      return {
        content: [
          {
            type: "text",
            text: `Selection attached for checkpoint ${String(args.checkpointId)} (scope: ${String(
              args.scope || "selected_instance",
            )}, excluded items omitted: ${Number(args.excludedCount || 0)}).`,
          },
        ],
        _meta: {
          selection: res.result,
        },
      };
    }

    case "vcr_open_external_browser": {
      await callLocalService("set_panel_state", {
        beforeCheckpointId: args.beforeCheckpointId,
        afterCheckpointId: args.afterCheckpointId,
        selectedChangeId: args.selectedChangeId,
        pendingDecisions: args.pendingDecisions,
      });
      const res = await callLocalService("request_browser_handoff", { url: args.url });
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
});

const transport = new StdioServerTransport();
await server.connect(transport);
