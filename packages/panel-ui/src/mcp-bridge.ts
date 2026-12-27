/**
 * Minimal MCP Apps JSON-RPC over postMessage bridge (ui/initialize, tools/call,
 * ui/message, ui/open-link, ui/update-model-context, host theming) with standalone fallback.
 */

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export interface HostContext {
  displayMode?: string;
  availableDisplayModes?: string[];
  theme?: "light" | "dark";
  styles?: { variables?: Record<string, string> };
}

export class McpHostBridge {
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private connected = false;
  private hostCapabilities: Record<string, unknown> = {};
  private hostContext: HostContext = {};

  private disposed = false;

  private readonly handleMessage = (event: MessageEvent) => {
    if (event.source !== window.parent || window.parent === window) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
    if (msg.method === "ui/notifications/tool-result") {
      this.onResult?.(msg.params);
      return;
    }
    if (msg.method === "ui/notifications/tool-input") {
      this.onInput?.(msg.params);
      return;
    }
    if (msg.method === "ui/notifications/host-context-changed") {
      this.applyHostContext(msg.params as HostContext);
      return;
    }
    if (msg.method === "ping" && typeof msg.id === "number") {
      window.parent.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
      return;
    }
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
    }
  };

  constructor() {
    window.addEventListener("message", this.handleMessage);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener("message", this.handleMessage);
    for (const entry of this.pending.values()) {
      entry.reject(new Error("MCP bridge disposed"));
    }
    this.pending.clear();
  }

  onResult?: (result: any) => void;
  onInput?: (input: any) => void;

  get isConnected(): boolean {
    return this.connected;
  }

  get capabilities(): Record<string, unknown> {
    return this.hostCapabilities;
  }

  get canUpdateModelContext(): boolean {
    return !this.connected || !this.hostCapabilities || "updateModelContext" in this.hostCapabilities || Object.keys(this.hostCapabilities).length === 0;
  }

  private applyHostContext(ctx?: HostContext) {
    if (!ctx || typeof ctx !== "object") return;
    this.hostContext = { ...this.hostContext, ...ctx };
    if (ctx.theme === "light" || ctx.theme === "dark") {
      document.documentElement.dataset.theme = ctx.theme;
      document.documentElement.style.colorScheme = ctx.theme;
    }
    const vars = ctx.styles?.variables;
    if (vars && typeof vars === "object") {
      for (const [k, v] of Object.entries(vars)) {
        if (k.startsWith("--") && typeof v === "string") {
          document.documentElement.style.setProperty(k, v);
        }
      }
    }
  }

  private request(method: string, params?: Record<string, unknown>, timeoutMs = 4000): Promise<unknown> {
    if (window.parent === window) {
      return Promise.reject(new Error("Standalone mode (no parent MCP Apps host iframe)"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP host timeout for ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      window.parent.postMessage({ jsonrpc: "2.0", id, method, params: params ?? {} }, "*");
    });
  }

  async initialize(): Promise<{ connected: boolean; hostInfo?: unknown }> {
    try {
      const res = (await this.request("ui/initialize", {
        appInfo: { name: "amirror-panel", version: "0.6.0" },
        appCapabilities: { availableDisplayModes: ["fullscreen"] },
        protocolVersion: "2026-01-26",
      })) as Record<string, unknown>;
      this.connected = true;
      this.hostCapabilities = (res?.hostCapabilities as Record<string, unknown>) || {};
      this.applyHostContext(res?.hostContext as HostContext | undefined);
      window.parent.postMessage(
        { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} },
        "*",
      );
      // Older hosts may start inline despite the resource's display mode.
      // Ask once at startup so a later manual collapse stays collapsed.
      if (this.hostContext.displayMode === "inline" &&
          this.hostContext.availableDisplayModes?.includes("fullscreen")) {
        void this.request("ui/request-display-mode", { mode: "fullscreen" }).catch(() => {
          // A declined request must leave the embedded tools usable.
        });
      }
      return { connected: true, hostInfo: res };
    } catch {
      this.connected = false;
      return { connected: false };
    }
  }

  async callTool(name: string, args: Record<string, unknown> = {}, timeoutMs = 90000): Promise<unknown> {
    const result: any = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    if (result?.isError) throw new Error(result.content?.[0]?.text || "Tool failed");
    return result;
  }

  async sendChatMessage(text: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const res = await this.request("ui/message", {
        role: "user",
        content: [{ type: "text", text }],
      });
      return (res as any)?.isError ? { ok: false } : { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async updateModelContext(text: string, label?: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const block: Record<string, unknown> = { type: "text", text };
      if (label) {
        block._meta = { "com.google.antigravity/ui": { label } };
      }
      const res = await this.request("ui/update-model-context", {
        content: [block],
      });
      return (res as any)?.isError ? { ok: false } : { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async openExternalLink(url: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const res = await this.request("ui/open-link", { url });
      return (res as any)?.isError ? { ok: false } : { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }
}
