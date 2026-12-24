import React, { useEffect, useRef, useState } from "react";
import { McpHostBridge } from "./mcp-bridge.js";

const bridge = new McpHostBridge();

interface ChangeDemo {
  id: string;
  section: string;
  label: string;
  kind: "added" | "moved" | "style_changed" | "content_changed";
  selector: string;
  textSnippet: string;
}

const SAMPLE_CHANGES: ChangeDemo[] = [
  {
    id: "chg-banner",
    section: "Header & Promo",
    label: "Seasonal promo banner added",
    kind: "added",
    selector: '[data-testid="promo-banner"]',
    textSnippet: "Seasonal Release Promotion",
  },
  {
    id: "chg-btn",
    section: "Checkout Actions",
    label: "Checkout Now button outline changed",
    kind: "style_changed",
    selector: '[data-testid="primary-checkout-btn"]',
    textSnippet: "Checkout Now",
  },
  {
    id: "chg-price-b",
    section: "Product Cards",
    label: "Pro Plan (Product B) price updated",
    kind: "content_changed",
    selector: '[data-testid="price-b"]',
    textSnippet: "$54.00",
  },
];

export function App() {
  const [hostConnected, setHostConnected] = useState(false);
  const [serviceStatus, setServiceStatus] = useState<string>("Connecting...");
  const [beforeId, setBeforeId] = useState("chk-001");
  const [afterId, setAfterId] = useState("chk-005");
  const [selectedId, setSelectedId] = useState("chg-btn");
  const [decisions, setDecisions] = useState<Record<string, "accept" | "reject" | "pending">>({
    "chg-banner": "pending",
    "chg-btn": "accept",
    "chg-price-b": "pending",
  });
  const [liveUrl, setLiveUrl] = useState("http://127.0.0.1:4173/");
  const [embedBlocked, setEmbedBlocked] = useState(false);
  const [handoffNotice, setHandoffNotice] = useState<string>("");
  const [attachmentLog, setAttachmentLog] = useState<string>("");
  const [scope, setScope] = useState<"selected_instance" | "section" | "component" | "global_style">(
    "selected_instance",
  );
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    bridge.initialize().then(async (res) => {
      setHostConnected(res.connected);
      if (res.connected) {
        try {
          const status = await bridge.callTool("vcr_status", {});
          setServiceStatus(`Connected via MCP (${JSON.stringify(status).slice(0, 120)}...)`);
        } catch (err) {
          setServiceStatus(`MCP initialized; tool error: ${String(err)}`);
        }
      } else {
        setServiceStatus("Standalone preview mode (open inside ChatGPT / Codex desktop for live MCP)");
      }
    });
  }, []);

  const selected = SAMPLE_CHANGES.find((c) => c.id === selectedId) ?? SAMPLE_CHANGES[0];

  async function handleCheckEmbed(urlToTest: string) {
    setLiveUrl(urlToTest);
    setEmbedBlocked(false);
    setHandoffNotice("");
    // Probe whether the route advertises frame-blocking semantics (e.g. /blocked)
    if (urlToTest.includes("/blocked")) {
      setEmbedBlocked(true);
      await triggerBrowserHandoff(urlToTest);
    }
  }

  async function triggerBrowserHandoff(url: string) {
    setEmbedBlocked(true);
    if (hostConnected) {
      await bridge
        .callTool("vcr_open_external_browser", {
          url,
          beforeCheckpointId: beforeId,
          afterCheckpointId: afterId,
          selectedChangeId: selectedId,
          pendingDecisions: decisions,
        })
        .catch(() => {});
      const linkRes = await bridge.openExternalLink(url);
      if (linkRes.ok) {
        setHandoffNotice(
          `Embedding blocked for ${url}. Handed off via host open-link while keeping comparison (${beforeId} -> ${afterId}), selection (${selectedId}), and pending decisions intact.`,
        );
        return;
      }
    }
    setHandoffNotice(
      `Embedding blocked for ${url}. Automatic host browser handoff unavailable in this host — use the direct link below. Comparison pair (${beforeId} -> ${afterId}), selection (${selectedId}), and decisions are preserved.`,
    );
  }

  async function handleAttachSelection() {
    const payload = {
      projectId: "proj_checkout_demo",
      appId: "app_checkout",
      checkpointId: afterId,
      compareBeforeCheckpointId: beforeId,
      scope,
      element: {
        nodeId: selected.id,
        tag: "button",
        selector: selected.selector,
        textSnippet: selected.textSnippet,
        ancestorPath: ["main", "section.checkout-actions"],
        bounds: { x: 48, y: 840, width: 140, height: 42 },
      },
      excludedCount: 1,
    };

    const summary = `[Visual Change Review Selection] Checkpoint ${beforeId} -> ${afterId} | Target: ${selected.selector} ("${selected.textSnippet}") | Scope: ${scope} | Excluded regions omitted: 1`;

    if (hostConnected) {
      await bridge.callTool("vcr_attach_selection", payload).catch(() => {});
      const ctxRes = await bridge.updateModelContext(summary);
      const msgRes = await bridge.sendChatMessage(
        `${summary}\nPlease restore the outline on this selected control only.`,
      );
      setAttachmentLog(
        `Attached to host chat: modelContext=${ctxRes.ok} message=${msgRes.ok}\n${JSON.stringify(payload, null, 2)}`,
      );
    } else {
      setAttachmentLog(`Prepared selection payload (standalone):\n${JSON.stringify(payload, null, 2)}`);
    }
  }

  return (
    <div style={{ display: "grid", gridTemplateRows: "auto 1fr", height: "100vh" }}>
      <header
        style={{
          padding: "10px 14px",
          background: "#020617",
          borderBottom: "1px solid #1e293b",
          display: "flex",
          flexWrap: "wrap",
          gap: 10,
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div>
          <strong>Visual Change Review</strong>{" "}
          <span style={{ color: hostConnected ? "#4ade80" : "#fbbf24", marginLeft: 8 }}>
            {hostConnected ? "● MCP Host Connected" : "○ Standalone"}
          </span>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <label>
            Before:{" "}
            <select value={beforeId} onChange={(e) => setBeforeId(e.target.value)}>
              <option value="chk-001">chk-001 (reconstructed)</option>
              <option value="chk-002">chk-002 (captured)</option>
            </select>
          </label>
          <label>
            After:{" "}
            <select value={afterId} onChange={(e) => setAfterId(e.target.value)}>
              <option value="chk-004">chk-004 (captured)</option>
              <option value="chk-005">chk-005 (captured)</option>
            </select>
          </label>
        </div>
      </header>

      <div style={{ display: "grid", gridTemplateColumns: "240px 1fr", minHeight: 0 }}>
        <aside
          style={{
            borderRight: "1px solid #1e293b",
            padding: 12,
            overflowY: "auto",
            background: "#0f172a",
          }}
        >
          <div style={{ fontWeight: 700, marginBottom: 8 }}>Change Navigator</div>
          {SAMPLE_CHANGES.map((chg) => (
            <div
              key={chg.id}
              onClick={() => setSelectedId(chg.id)}
              style={{
                padding: 8,
                marginBottom: 8,
                borderRadius: 6,
                cursor: "pointer",
                border: selectedId === chg.id ? "1px solid #38bdf8" : "1px solid #334155",
                background: selectedId === chg.id ? "#172554" : "#1e293b",
              }}
            >
              <div style={{ fontSize: 11, color: "#94a3b8" }}>
                {chg.section} · [{chg.kind}]
              </div>
              <div style={{ fontWeight: 600, margin: "4px 0" }}>{chg.label}</div>
              <div style={{ display: "flex", gap: 6 }}>
                {(["accept", "reject"] as const).map((act) => (
                  <button
                    key={act}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setDecisions((prev) => ({ ...prev, [chg.id]: act }));
                    }}
                    style={{
                      fontSize: 11,
                      padding: "2px 8px",
                      borderRadius: 4,
                      border: "1px solid #475569",
                      background: decisions[chg.id] === act ? "#38bdf8" : "transparent",
                      color: decisions[chg.id] === act ? "#020617" : "#e2e8f0",
                      cursor: "pointer",
                    }}
                  >
                    {act}
                  </button>
                ))}
              </div>
            </div>
          ))}

          <div style={{ marginTop: 14, paddingTop: 10, borderTop: "1px solid #334155" }}>
            <div style={{ fontWeight: 700, marginBottom: 6 }}>Edit Scope</div>
            <select
              value={scope}
              onChange={(e) => setScope(e.target.value as typeof scope)}
              style={{ width: "100%", marginBottom: 8 }}
            >
              <option value="selected_instance">Selected instance (default)</option>
              <option value="section">Section</option>
              <option value="component">All component instances</option>
              <option value="global_style">Global style</option>
            </select>
            <button
              type="button"
              onClick={handleAttachSelection}
              style={{
                width: "100%",
                padding: "8px 10px",
                borderRadius: 6,
                border: "none",
                background: "#38bdf8",
                color: "#020617",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              Attach Selection to Chat
            </button>
          </div>
        </aside>

        <main style={{ padding: 14, overflowY: "auto", display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ padding: 8, background: "#0f172a", border: "1px solid #334155", borderRadius: 6 }}>
            <strong>Service:</strong> {serviceStatus}
          </div>

          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <span>Live View Probe:</span>
            <button type="button" onClick={() => handleCheckEmbed("http://127.0.0.1:4173/")}>
              Embed / (Allowed)
            </button>
            <button type="button" onClick={() => handleCheckEmbed("http://127.0.0.1:4173/blocked")}>
              Embed /blocked (X-Frame-Options: DENY)
            </button>
          </div>

          {embedBlocked ? (
            <div
              data-testid="handoff-banner"
              style={{
                padding: 12,
                background: "#451a03",
                border: "1px solid #f59e0b",
                borderRadius: 8,
              }}
            >
              <div style={{ fontWeight: 700, marginBottom: 6 }}>Embedded Live Preview Blocked</div>
              <p style={{ margin: "0 0 8px" }}>{handoffNotice}</p>
              <a
                href={liveUrl}
                target="_blank"
                rel="noreferrer"
                style={{ color: "#fde047", fontWeight: 600 }}
              >
                Open {liveUrl} in Browser →
              </a>
            </div>
          ) : (
            <iframe
              ref={iframeRef}
              title="Live Web App Preview"
              src={liveUrl}
              style={{
                width: "100%",
                height: 260,
                border: "1px solid #334155",
                borderRadius: 8,
                background: "#020617",
              }}
            />
          )}

          {attachmentLog && (
            <pre
              data-testid="attachment-log"
              style={{
                margin: 0,
                padding: 10,
                background: "#020617",
                border: "1px solid #334155",
                borderRadius: 6,
                overflowX: "auto",
                fontSize: 11,
              }}
            >
              {attachmentLog}
            </pre>
          )}
        </main>
      </div>
    </div>
  );
}
