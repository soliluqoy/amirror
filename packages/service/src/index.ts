import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import {
  getDefaultPipePath,
  getDefaultStoreDir,
  type AppRecord,
  type HookEventPayload,
  type MonitoringSpan,
  type PanelSessionState,
  type PipeRequest,
  type PipeResponse,
  type ProjectRecord,
  type SelectionContext,
} from "@vcr/contracts";
import { DesktopReview, localUrl } from "./review.js";
import { discoverWorkspace } from "./discovery.js";

export interface TabEventRecord {
  id: string;
  kind: string;
  route: string;
  url: string;
  viewport: { width: number; height: number };
  scroll: { x: number; y: number };
  timestamp: string;
  detail?: Record<string, unknown>;
  elementCount: number;
  elements?: unknown[];
}

export const SERVICE_PROTOCOL_VERSION = "0.6.0";

export class LocalVcrService {
  readonly pipePath: string;
  readonly storeDir: string;
  readonly bridgeToken: string;
  readonly startedAt: string;

  private pipeServer: net.Server | null = null;
  private bridgeServer: http.Server | null = null;
  private bridgePort = 0;

  private projects = new Map<string, ProjectRecord>();
  private apps = new Map<string, AppRecord>();
  private spans = new Map<string, MonitoringSpan>();
  private hooks: HookEventPayload[] = [];
  private tabEvents: TabEventRecord[] = [];
  private review!: DesktopReview;
  private lastSelection: SelectionContext | null = null;
  private panelState: PanelSessionState = {
    navigatorScrollTop: 0,
    pendingDecisions: {},
  };
  private persistTimer: NodeJS.Timeout | null = null;
  private persistDirty = false;
  private hasPersistedLogFile = false;
  private discoveryCache = new Map<
    string,
    { at: number; result: ReturnType<typeof discoverWorkspace> }
  >();

  constructor(options?: { pipePath?: string; storeDir?: string; bridgePort?: number }) {
    this.pipePath = options?.pipePath || process.env.VCR_PIPE_PATH || getDefaultPipePath();
    this.storeDir = options?.storeDir || getDefaultStoreDir();
    this.bridgePort = options?.bridgePort ?? Number(process.env.VCR_BRIDGE_PORT || 0);
    this.bridgeToken = crypto.randomBytes(16).toString("hex");
    this.startedAt = new Date().toISOString();
  }

  async start(): Promise<{ pipePath: string; bridgeUrl: string; bridgeToken: string }> {
    fs.mkdirSync(this.storeDir, { recursive: true });
    this.loadPersistedLog();

    this.review = new DesktopReview(this.storeDir);
    this.review.resumePersistedMonitors();
    await this.startBridgeServer();
    await this.startPipeServer();

    return {
      pipePath: this.pipePath,
      bridgeUrl: `http://127.0.0.1:${this.bridgePort}/bridge/event`,
      bridgeToken: this.bridgeToken,
    };
  }

  async stop(): Promise<void> {
    this.flushPersistedLog();
    if (this.pipeServer) {
      await new Promise<void>((resolve) => this.pipeServer!.close(() => resolve()));
      this.pipeServer = null;
    }
    await this.review.close();
    if (this.bridgeServer) {
      await new Promise<void>((resolve) => this.bridgeServer!.close(() => resolve()));
      this.bridgeServer = null;
    }
  }

  private getStateFilePath(): string {
    return path.join(this.storeDir, "phase1-runtime-state.json");
  }

  private loadPersistedLog(): void {
    const file = this.getStateFilePath();
    if (!fs.existsSync(file)) return;
    this.hasPersistedLogFile = true;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(parsed.hooks)) this.hooks = parsed.hooks.slice(-500).map(({ raw, ...safe }: HookEventPayload) => safe);
      if (Array.isArray(parsed.tabEvents)) this.tabEvents = parsed.tabEvents;
      if (parsed.panelState) this.panelState = { ...this.panelState, ...parsed.panelState };
      if (parsed.lastSelection) this.lastSelection = parsed.lastSelection;
    } catch {
      // Ignore corrupt phase-1 scratch log; Phase 3 replaces with atomic SQLite+CAS
    }
  }

  private writePersistedLogNow(): void {
    const file = this.getStateFilePath();
    const tmp = `${file}.tmp`;
    const compactTabEvents = this.tabEvents
      .slice(-500)
      .map(({ elements: _omit, ...safe }) => safe);
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        hooks: this.hooks.slice(-500),
        tabEvents: compactTabEvents,
        panelState: this.panelState,
        lastSelection: this.lastSelection,
      }),
      "utf8",
    );
    fs.renameSync(tmp, file);
    this.hasPersistedLogFile = true;
    this.persistDirty = false;
  }

  private flushPersistedLog(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.persistDirty) {
      try {
        this.writePersistedLogNow();
      } catch {
        // best effort on shutdown
      }
    }
  }

  private persistLog(): void {
    this.persistDirty = true;
    if (!this.hasPersistedLogFile) {
      // Write immediately once so the state file exists on disk for first-run readers
      this.writePersistedLogNow();
      return;
    }
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      if (!this.persistDirty) return;
      try {
        this.writePersistedLogNow();
      } catch {
        // best effort
      }
    }, 1000);
    this.persistTimer.unref();
  }

  private discoverWorkspaceCached(
    workspacePath: string,
    forceRefresh = false,
  ): { discovered: ReturnType<typeof discoverWorkspace>; fresh: boolean } {
    const cacheKey =
      process.platform === "win32"
        ? path.resolve(workspacePath).toLowerCase()
        : path.resolve(workspacePath);
    const now = Date.now();
    const cached = this.discoveryCache.get(cacheKey);
    if (!forceRefresh && cached && now - cached.at < 30_000) {
      return { discovered: cached.result, fresh: false };
    }
    const result = discoverWorkspace(workspacePath);
    this.discoveryCache.set(cacheKey, { at: now, result });
    return { discovered: result, fresh: true };
  }

  private startBridgeServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.bridgeServer = http.createServer((req, res) => {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-VCR-Token");
        res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");

        if (req.method === "OPTIONS") {
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.url === "/health" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              pid: process.pid,
              pipePath: this.pipePath,
              bridgePort: this.bridgePort,
            }),
          );
          return;
        }

        if (req.url === "/bridge/event" && req.method === "POST") {
          const token = req.headers["x-vcr-token"];
          if (token !== this.bridgeToken) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Invalid bridge token" }));
            return;
          }
          let body = "";
          req.on("data", (chunk) => {
            body += chunk.toString("utf8");
          });
          req.on("end", () => {
            try {
              const data = JSON.parse(body);
              const record: TabEventRecord = {
                id: crypto.randomUUID(),
                kind: String(data.kind || "unknown"),
                route: String(data.route || "/"),
                url: String(data.url || ""),
                viewport: data.viewport || { width: 0, height: 0 },
                scroll: data.scroll || { x: 0, y: 0 },
                timestamp: String(data.timestamp || new Date().toISOString()),
                detail: data.detail,
                elementCount: Array.isArray(data.elements) ? data.elements.length : 0,
                elements: Array.isArray(data.elements) ? data.elements : undefined,
              };
              this.tabEvents.push(record);
              if (this.tabEvents.length > 500) this.tabEvents.shift();
              this.persistLog();
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: true, id: record.id }));
            } catch (err) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: String(err) }));
            }
          });
          return;
        }

        res.writeHead(404);
        res.end();
      });

      this.bridgeServer.on("error", reject);
      this.bridgeServer.listen(this.bridgePort, "127.0.0.1", () => {
        const addr = this.bridgeServer!.address();
        if (addr && typeof addr === "object") {
          this.bridgePort = addr.port;
        }
        resolve();
      });
    });
  }

  private startPipeServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (process.platform !== "win32" && fs.existsSync(this.pipePath)) {
        fs.unlinkSync(this.pipePath);
      }

      this.pipeServer = net.createServer((socket) => {
        socket.on("error", () => socket.destroy());
        socket.setEncoding("utf8");
        let buffer = "";
        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          let nl: number;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            if (!line.trim()) continue;
            this.handleMessage(line)
              .then((resp) => socket.write(JSON.stringify(resp) + "\n"))
              .catch((err) =>
                socket.write(
                  JSON.stringify({ id: "unknown", ok: false, error: String(err) }) + "\n",
                ),
              );
          }
        });
      });

      this.pipeServer.on("error", reject);
      this.pipeServer.listen(this.pipePath, () => {
        resolve();
      });
    });
  }

  private async handleMessage(raw: string): Promise<PipeResponse> {
    const req = JSON.parse(raw) as PipeRequest;
    const params = req.params ?? {};

    switch (req.method) {
      case "ping":
        return {
          id: req.id,
          ok: true,
          result: { pong: true, pid: process.pid, serviceVersion: SERVICE_PROTOCOL_VERSION },
        };

      case "shutdown":
        setTimeout(() => {
          void this.stop().finally(() => process.exit(0));
        }, 25).unref();
        return { id: req.id, ok: true, result: { stopping: true, pid: process.pid } };

      case "status":
        return {
          id: req.id,
          ok: true,
          result: {
            pid: process.pid,
            startedAt: this.startedAt,
            pipePath: this.pipePath,
            storeDir: this.storeDir,
            bridgeUrl: `http://127.0.0.1:${this.bridgePort}/bridge/event`,
            bridgeToken: this.bridgeToken,
            projects: Array.from(this.projects.values()),
            recentProjects: this.review.recentProjects(),
            apps: Array.from(this.apps.values()),
            activeSpans: Array.from(this.spans.values()),
            hookCount: this.hooks.length,
            tabEventCount: this.tabEvents.length,
            checkpointCount: this.review.store.checkpointCount(),
          },
        };

      case "register_project": {
        const workspacePath = String(params.workspacePath || process.cwd());
        const {
          discovered: { project, apps },
        } = this.discoverWorkspaceCached(workspacePath, true);
        this.projects.set(project.projectId, project);
        this.review.store.upsertProject(project);
        for (const app of apps) {
          this.apps.set(app.appId, app);
          this.review.store.upsertApp(app);
        }
        const active = Array.from(this.spans.values()).find(span => span.projectId === project.projectId && span.sessionId === String(params.sessionId || "local"));
        if (active) return {id: req.id, ok: true, result: {project, apps, span: active}};
        const spanId = crypto.randomUUID();
        const span: MonitoringSpan = {
          spanId,
          projectId: project.projectId,
          sessionId: String(params.sessionId || "local"),
          startedAt: new Date().toISOString(),
          reconnectCount: 0,
        };
        this.spans.set(spanId, span);
        return { id: req.id, ok: true, result: { project, apps, span } };
      }

      case "record_hook": {
        const event: HookEventPayload = {
          eventId: crypto.randomUUID(),
          hookEventName: String(params.hookEventName || "Unknown"),
          sessionId: params.sessionId ? String(params.sessionId) : undefined,
          turnId: params.turnId ? String(params.turnId) : undefined,
          workspacePath: params.workspacePath ? String(params.workspacePath) : undefined,
          toolName: params.toolName ? String(params.toolName) : undefined,
          timestamp: new Date().toISOString(),
        };
        this.hooks.push(event);
        if (this.hooks.length > 500) this.hooks.shift();
        if (event.workspacePath) {
          if (!event.toolName?.includes("vcr_")) this.review.onHook(event.workspacePath, event.hookEventName);
          const {
            discovered: { project, apps },
            fresh,
          } = this.discoverWorkspaceCached(event.workspacePath);
          if (fresh || !this.projects.has(project.projectId)) {
            this.projects.set(project.projectId, project);
            this.review.store.runInTransaction(() => {
              this.review.store.upsertProject(project);
              for (const app of apps) {
                this.apps.set(app.appId, app);
                this.review.store.upsertApp(app);
              }
            });
          }
        }
        this.persistLog();
        return { id: req.id, ok: true, result: event };
      }

      case "list_hooks":
        return { id: req.id, ok: true, result: this.hooks };

      case "record_tab_event": {
        const record: TabEventRecord = {
          id: crypto.randomUUID(),
          kind: String(params.kind || "manual"),
          route: String(params.route || "/"),
          url: String(params.url || ""),
          viewport: (params.viewport as { width: number; height: number }) || { width: 0, height: 0 },
          scroll: (params.scroll as { x: number; y: number }) || { x: 0, y: 0 },
          timestamp: new Date().toISOString(),
          detail: params.detail as Record<string, unknown> | undefined,
          elementCount: Number(params.elementCount || 0),
        };
        this.tabEvents.push(record);
        if (this.tabEvents.length > 500) this.tabEvents.shift();
        this.persistLog();
        return { id: req.id, ok: true, result: record };
      }

      case "list_tab_events":
        return { id: req.id, ok: true, result: this.tabEvents };

      case "list_checkpoints":
        return { id: req.id, ok: true, result: this.review.list(params.workspacePath, params.thumbnailIds) };
      case "auto_connect":
        return { id: req.id, ok: true, result: await this.review.autoConnect(params, [this.bridgePort]) };
      case "capture_page":
        return { id: req.id, ok: true, result: await this.review.capture(params) };
      case "pause_capture":
        return { id: req.id, ok: true, result: this.review.pause(params.workspacePath) };
      case "allow_session_origin":
        return { id: req.id, ok: true, result: await this.review.allowSessionOrigin(params) };
      case "compare_checkpoints":
        return { id: req.id, ok: true, result: await this.review.compare(params) };
      case "restore_checkpoint":
        return { id: req.id, ok: true, result: await this.review.restore(params) };
      case "keep_checkpoint":
        return { id: req.id, ok: true, result: this.review.keep(params) };
      case "verify_ui":
        return { id: req.id, ok: true, result: await this.review.verifyUi(params) };

      case "get_panel_state":
        return { id: req.id, ok: true, result: this.panelState };

      case "set_panel_state": {
        this.panelState = {
          ...this.panelState,
          ...(params as Partial<PanelSessionState>),
        };
        this.persistLog();
        return { id: req.id, ok: true, result: this.panelState };
      }

      case "attach_selection": {
        const ctx = params as unknown as SelectionContext;
        this.lastSelection = {
          ...ctx,
          attachedAt: new Date().toISOString(),
        };
        this.persistLog();
        return { id: req.id, ok: true, result: this.lastSelection };
      }

      case "get_last_selection":
        return { id: req.id, ok: true, result: this.lastSelection };

      case "request_browser_handoff": {
        const targetUrl = localUrl(params.url).href;
        this.panelState = {
          ...this.panelState,
          embedBlocked: true,
          browserHandoffUrl: targetUrl,
        };
        this.persistLog();
        return {
          id: req.id,
          ok: true,
          result: {
            preservedState: this.panelState,
            targetUrl,
            handoffMode: "panel-link-or-host-openLink",
          },
        };
      }

      default:
        return { id: req.id, ok: false, error: `Unknown method: ${req.method}` };
    }
  }
}

export { discoverWorkspace } from "./discovery.js";
export { callLocalService } from "./pipe-client.js";
