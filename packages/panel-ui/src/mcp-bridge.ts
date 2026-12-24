/**
 * Minimal MCP Apps JSON-RPC over postMessage bridge (ui/initialize, tools/call,
 * ui/message, ui/open-link, ui/update-model-context) with standalone fallback.
 */

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export class McpHostBridge {
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private connected = false;
  private hostCapabilities: Record<string, unknown> = {};

  constructor() {
    window.addEventListener("message", (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      }
    });
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get capabilities(): Record<string, unknown> {
    return this.hostCapabilities;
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
        appInfo: { name: "visual-change-review-panel", version: "0.1.0" },
        appCapabilities: {},
        protocolVersion: "2026-01-26",
      })) as Record<string, unknown>;
      this.connected = true;
      this.hostCapabilities = (res?.hostCapabilities as Record<string, unknown>) || {};
      window.parent.postMessage(
        { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} },
        "*",
      );
      return { connected: true, hostInfo: res };
    } catch {
      this.connected = false;
      return { connected: false };
    }
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    return this.request("tools/call", { name, arguments: args }, 10000);
  }

  async sendChatMessage(text: string): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.request("ui/message", {
        role: "user",
        content: [{ type: "text", text }],
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async updateModelContext(text: string): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.request("ui/update-model-context", {
        content: [{ type: "text", text }],
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async openExternalLink(url: string): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.request("ui/open-link", { url });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }
}
