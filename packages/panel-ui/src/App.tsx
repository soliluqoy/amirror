import React, { useEffect, useMemo, useRef, useState } from "react";
import { McpHostBridge } from "./mcp-bridge.js";

const bridge = new McpHostBridge();

type Completeness =
  | "captured"
  | "reconstructed"
  | "partial"
  | "source_only"
  | "failed"
  | "recording_gap";

type Cause =
  | "code_edit"
  | "navigation"
  | "interaction"
  | "data_refresh"
  | "manual"
  | "unknown";

interface TimelineVersion {
  id: string;
  label: string;
  completeness: Completeness;
  cause: Cause;
  timestamp: string;
}

interface ChangeEntry {
  id: string;
  section: string;
  label: string;
  kind: "added" | "removed" | "moved" | "content_changed" | "style_changed";
  selector: string;
  textSnippet: string;
  sourceRef?: string;
  beforeY: number;
  afterY: number;
  shiftDy?: number;
  ambiguous?: boolean;
}

const VIEWPORT_PRESETS = {
  desktop: { label: "Desktop", width: 1280, height: 800 },
  tablet: { label: "Tablet", width: 768, height: 1024 },
  mobile: { label: "Mobile", width: 390, height: 844 },
} as const;

const TIMELINE_VERSIONS: TimelineVersion[] = [
  { id: "chk-001", label: "Offline start (baseline)", completeness: "reconstructed", cause: "code_edit", timestamp: "10:00:00" },
  { id: "chk-002", label: "Initial live checkout", completeness: "captured", cause: "navigation", timestamp: "10:02:15" },
  { id: "chk-003", label: "Modal opened", completeness: "captured", cause: "interaction", timestamp: "10:04:10" },
  { id: "chk-004", label: "Live price refresh ($54.00)", completeness: "captured", cause: "data_refresh", timestamp: "10:06:40" },
  { id: "chk-005", label: "Banner + Checkout button edit", completeness: "captured", cause: "code_edit", timestamp: "10:09:12" },
  { id: "chk-006", label: "Manual checkpoint", completeness: "captured", cause: "manual", timestamp: "10:11:00" },
  { id: "chk-gap", label: "Overload window (1 dropped)", completeness: "recording_gap", cause: "unknown", timestamp: "10:12:05" },
];

const SAMPLE_CHANGES: ChangeEntry[] = [
  {
    id: "chg-banner",
    section: "Promo Banner",
    label: "Seasonal promo banner inserted (+168px layout shift)",
    kind: "added",
    selector: '[data-testid="promo-banner"]',
    textSnippet: "Seasonal Release Promotion",
    sourceRef: "fixtures/checkout-app/src/server.mjs:62",
    beforeY: 48,
    afterY: 48,
  },
  {
    id: "chg-card-a",
    section: "Product Cards",
    label: "Starter Plan (Product A) shifted down unchanged",
    kind: "moved",
    selector: '[data-testid="product-card-a"]',
    textSnippet: "Starter Plan (Product A) $29.00",
    sourceRef: "fixtures/checkout-app/src/server.mjs:78",
    beforeY: 160,
    afterY: 328,
    shiftDy: 168,
  },
  {
    id: "chg-price-b",
    section: "Product Cards",
    label: "Pro Plan (Product B) price updated $49.00 -> $54.00",
    kind: "content_changed",
    selector: '[data-testid="price-b"]',
    textSnippet: "$54.00",
    sourceRef: "fixtures/checkout-app/src/server.mjs:87",
    beforeY: 210,
    afterY: 378,
    shiftDy: 168,
  },
  {
    id: "chg-btn",
    section: "Checkout Actions",
    label: "Checkout Now button outline changed to solid fill",
    kind: "style_changed",
    selector: '[data-testid="primary-checkout-btn"]',
    textSnippet: "Checkout Now",
    sourceRef: "fixtures/checkout-app/src/server.mjs:97",
    beforeY: 690,
    afterY: 858,
    shiftDy: 168,
  },
];

const BADGE_COLORS: Record<string, string> = {
  added: "#15803d",
  removed: "#b91c1c",
  moved: "#475569",
  content_changed: "#0369a1",
  style_changed: "#7c3aed",
  captured: "#166534",
  reconstructed: "#92400e",
  partial: "#854d0e",
  source_only: "#334155",
  failed: "#991b1b",
  recording_gap: "#9a3412",
};

export function App() {
  const [hostConnected, setHostConnected] = useState(false);
  const [serviceStatus, setServiceStatus] = useState("Connecting...");
  const [beforeId, setBeforeId] = useState("chk-002");
  const [afterId, setAfterId] = useState("chk-005");
  const [causeFilter, setCauseFilter] = useState<"all" | Cause>("all");
  const [viewportKey, setViewportKey] = useState<keyof typeof VIEWPORT_PRESETS>("desktop");
  const [navCollapsed, setNavCollapsed] = useState(false);
  const [showRawPixels, setShowRawPixels] = useState(false);
  const [expandContext, setExpandContext] = useState(false);
  const [selectedId, setSelectedId] = useState("chg-btn");
  const [decisions, setDecisions] = useState<Record<string, "accept" | "reject" | "pending">>({
    "chg-banner": "pending",
    "chg-card-a": "pending",
    "chg-price-b": "pending",
    "chg-btn": "accept",
  });
  const [liveUrl, setLiveUrl] = useState("http://127.0.0.1:4173/");
  const [embedBlocked, setEmbedBlocked] = useState(false);
  const [handoffNotice, setHandoffNotice] = useState("");
  const [attachmentLog, setAttachmentLog] = useState("");
  const [scope, setScope] = useState<"selected_instance" | "section" | "component" | "global_style">(
    "selected_instance",
  );

  const beforeScrollRef = useRef<HTMLDivElement | null>(null);
  const afterScrollRef = useRef<HTMLDivElement | null>(null);
  const syncingScrollRef = useRef(false);

  const visibleVersions = useMemo(
    () =>
      causeFilter === "all"
        ? TIMELINE_VERSIONS
        : TIMELINE_VERSIONS.filter((v) => v.cause === causeFilter),
    [causeFilter],
  );

  const groupedChanges = useMemo(() => {
    const map = new Map<string, ChangeEntry[]>();
    for (const c of SAMPLE_CHANGES) {
      const list = map.get(c.section) ?? [];
      list.push(c);
      map.set(c.section, list);
    }
    return Array.from(map.entries());
  }, []);

  const selected = SAMPLE_CHANGES.find((c) => c.id === selectedId) ?? SAMPLE_CHANGES[0];
  const viewport = VIEWPORT_PRESETS[viewportKey];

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

  // Keyboard navigation: j/ArrowDown next, k/ArrowUp prev, a accept, r reject, [ toggle navigator
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (["INPUT", "SELECT", "TEXTAREA"].includes((e.target as HTMLElement)?.tagName)) return;
      const idx = SAMPLE_CHANGES.findIndex((c) => c.id === selectedId);
      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        const next = SAMPLE_CHANGES[(idx + 1) % SAMPLE_CHANGES.length];
        jumpToChange(next);
      } else if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        const prev = SAMPLE_CHANGES[(idx - 1 + SAMPLE_CHANGES.length) % SAMPLE_CHANGES.length];
        jumpToChange(prev);
      } else if (e.key === "a") {
        setDecisions((prev) => ({ ...prev, [selectedId]: "accept" }));
      } else if (e.key === "r") {
        setDecisions((prev) => ({ ...prev, [selectedId]: "reject" }));
      } else if (e.key === "[") {
        setNavCollapsed((v) => !v);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedId]);

  function jumpToChange(chg: ChangeEntry) {
    setSelectedId(chg.id);
    // Align Before and After panes independently on the matched control despite banner layout shift!
    syncingScrollRef.current = true;
    if (beforeScrollRef.current) beforeScrollRef.current.scrollTop = Math.max(0, chg.beforeY - 80);
    if (afterScrollRef.current) afterScrollRef.current.scrollTop = Math.max(0, chg.afterY - 80);
    setTimeout(() => {
      syncingScrollRef.current = false;
    }, 60);
  }

  function handleSyncScroll(source: "before" | "after") {
    if (syncingScrollRef.current) return;
    syncingScrollRef.current = true;
    const from = source === "before" ? beforeScrollRef.current : afterScrollRef.current;
    const to = source === "before" ? afterScrollRef.current : beforeScrollRef.current;
    if (from && to) {
      const offset = selected.shiftDy ?? 0;
      to.scrollTop = Math.max(0, source === "before" ? from.scrollTop + offset : from.scrollTop - offset);
    }
    requestAnimationFrame(() => {
      syncingScrollRef.current = false;
    });
  }

  async function handleCheckEmbed(urlToTest: string) {
    setLiveUrl(urlToTest);
    setEmbedBlocked(false);
    setHandoffNotice("");
    if (urlToTest.includes("/blocked")) {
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
          `Embedding blocked for ${url}. Handed off via host browser while keeping comparison (${beforeId} -> ${afterId}), selection (${selectedId}), and pending decisions intact.`,
        );
        return;
      }
    }
    setHandoffNotice(
      `Embedding blocked for ${url}. Automatic host browser handoff unavailable — use the direct link below. Comparison pair (${beforeId} -> ${afterId}), selection (${selectedId}), and pending decisions are preserved.`,
    );
  }

  async function handleAttachSelection() {
    const payload = {
      projectId: "proj_checkout_demo",
      appId: "app_checkout",
      checkpointId: afterId,
      compareBeforeCheckpointId: beforeId,
      scope,
      expandedSurroundingContext: expandContext,
      element: {
        nodeId: selected.id,
        tag: "button",
        selector: selected.selector,
        textSnippet: selected.textSnippet,
        sourceRef: selected.sourceRef,
        bounds: { x: 48, y: selected.afterY, width: 140, height: 42 },
      },
      excludedCount: 1,
      privacyGuarantee: "Excluded selectors/regions (e.g. customer-address) omitted before attachment.",
    };

    const summary = `[Visual Change Review] ${beforeId} -> ${afterId} | Target: ${selected.selector} ("${selected.textSnippet}") | Source: ${selected.sourceRef || "region-only"} | Scope: ${scope} | Excluded omitted: 1`;
    if (hostConnected) {
      await bridge.callTool("vcr_attach_selection", payload).catch(() => {});
      const ctxRes = await bridge.updateModelContext(summary);
      const msgRes = await bridge.sendChatMessage(
        `${summary}\nPlease revise ONLY this selected target in isolation and show a preview before modifying the workspace.`,
      );
      setAttachmentLog(
        `Attached to host chat (modelContext=${ctxRes.ok}, message=${msgRes.ok})\n${JSON.stringify(payload, null, 2)}`,
      );
    } else {
      setAttachmentLog(`Prepared selection payload (standalone):\n${JSON.stringify(payload, null, 2)}`);
    }
  }

  return (
    <div style={{ display: "grid", gridTemplateRows: "auto auto 1fr", height: "100vh" }}>
      <header
        style={{
          padding: "8px 12px",
          background: "#020617",
          borderBottom: "1px solid #1e293b",
          display: "flex",
          flexWrap: "wrap",
          gap: 10,
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button type="button" onClick={() => setNavCollapsed((v) => !v)} title="Toggle Navigator ([)">
            {navCollapsed ? "☰ Show Changes" : "✕ Hide Changes"}
          </button>
          <strong>Visual Change Review</strong>
          <span style={{ color: hostConnected ? "#4ade80" : "#fbbf24" }}>
            {hostConnected ? "● MCP Connected" : "○ Standalone"}
          </span>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <label>
            Filter:{" "}
            <select value={causeFilter} onChange={(e) => setCauseFilter(e.target.value as any)}>
              <option value="all">All events ({TIMELINE_VERSIONS.length})</option>
              <option value="code_edit">Code edits</option>
              <option value="navigation">Navigation</option>
              <option value="interaction">Interactions</option>
              <option value="data_refresh">Data refreshes</option>
              <option value="manual">Manual snapshots</option>
              <option value="unknown">Unknown / gaps</option>
            </select>
          </label>
          <label>
            Viewport:{" "}
            <select value={viewportKey} onChange={(e) => setViewportKey(e.target.value as any)}>
              <option value="desktop">Desktop (1280×800)</option>
              <option value="tablet">Tablet (768×1024)</option>
              <option value="mobile">Mobile (390×844)</option>
            </select>
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <input
              type="checkbox"
              checked={showRawPixels}
              onChange={(e) => setShowRawPixels(e.target.checked)}
            />
            Raw pixel diff
          </label>
        </div>
      </header>

      <div
        style={{
          padding: "6px 12px",
          background: "#0f172a",
          borderBottom: "1px solid #1e293b",
          display: "flex",
          flexWrap: "wrap",
          gap: 12,
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <label>
            Before:{" "}
            <select value={beforeId} onChange={(e) => setBeforeId(e.target.value)}>
              {visibleVersions.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.id} · {v.label} [{v.completeness}]
                </option>
              ))}
            </select>
          </label>
          <label>
            After:{" "}
            <select value={afterId} onChange={(e) => setAfterId(e.target.value)}>
              {visibleVersions.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.id} · {v.label} [{v.completeness}]
                </option>
              ))}
            </select>
          </label>
        </div>
        <div style={{ fontSize: 11, color: "#94a3b8" }}>
          Actual viewport: {viewport.width}×{viewport.height} (scaled proportionally) · Keys: j/k jump, a accept, r reject, [ nav
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: navCollapsed ? "1fr" : "260px 1fr",
          minHeight: 0,
        }}
      >
        {!navCollapsed && (
          <aside
            aria-label="Change Navigator"
            style={{
              borderRight: "1px solid #1e293b",
              padding: 10,
              overflowY: "auto",
              background: "#0f172a",
            }}
          >
            {groupedChanges.map(([section, items]) => (
              <div key={section} style={{ marginBottom: 12 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: "#94a3b8", textTransform: "uppercase", marginBottom: 6 }}>
                  {section} ({items.length})
                </div>
                {items.map((chg) => (
                  <div
                    key={chg.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => jumpToChange(chg)}
                    onKeyDown={(e) => e.key === "Enter" && jumpToChange(chg)}
                    style={{
                      padding: 8,
                      marginBottom: 6,
                      borderRadius: 6,
                      cursor: "pointer",
                      border: selectedId === chg.id ? "1px solid #38bdf8" : "1px solid #334155",
                      background: selectedId === chg.id ? "#172554" : "#1e293b",
                    }}
                  >
                    <span
                      style={{
                        display: "inline-block",
                        fontSize: 10,
                        fontWeight: 700,
                        padding: "1px 6px",
                        borderRadius: 4,
                        background: BADGE_COLORS[chg.kind] || "#334155",
                        color: "#fff",
                        marginBottom: 4,
                      }}
                    >
                      {chg.kind.replace("_", " ").toUpperCase()}
                    </span>
                    <div style={{ fontWeight: 600, marginBottom: 4 }}>{chg.label}</div>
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
              </div>
            ))}

            <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid #334155" }}>
              <div style={{ fontWeight: 700, marginBottom: 6 }}>Context Preview & Scope</div>
              <div style={{ fontSize: 11, color: "#cbd5e1", marginBottom: 6 }}>
                Target: <code>{selected.selector}</code>
                <br />
                Source: <code>{selected.sourceRef || "region fallback"}</code>
                <br />
                Excluded regions omitted: <strong>1</strong> (customer-address)
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, fontSize: 11 }}>
                <input
                  type="checkbox"
                  checked={expandContext}
                  onChange={(e) => setExpandContext(e.target.checked)}
                />
                Expand surrounding section context
              </label>
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value as any)}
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
        )}

        <main style={{ padding: 12, overflowY: "auto", display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <div style={{ border: "1px solid #334155", borderRadius: 8, overflow: "hidden" }}>
              <div style={{ padding: "6px 10px", background: "#1e293b", fontWeight: 700 }}>
                Before ({beforeId})
              </div>
              <div
                ref={beforeScrollRef}
                onScroll={() => handleSyncScroll("before")}
                style={{ height: 220, overflowY: "auto", position: "relative", background: "#020617", padding: 12 }}
              >
                <div style={{ height: 960, position: "relative" }}>
                  <div
                    style={{
                      position: "absolute",
                      top: selected.beforeY,
                      left: 12,
                      right: 12,
                      padding: 10,
                      border: "2px solid #38bdf8",
                      borderRadius: 6,
                      background: "#0f172a",
                    }}
                  >
                    <strong>Before alignment (y={selected.beforeY}px):</strong> {selected.textSnippet}
                  </div>
                </div>
              </div>
            </div>

            <div style={{ border: "1px solid #334155", borderRadius: 8, overflow: "hidden" }}>
              <div style={{ padding: "6px 10px", background: "#1e293b", fontWeight: 700 }}>
                After ({afterId}) {showRawPixels ? "· [Raw Pixel Diff Overlay]" : ""}
              </div>
              <div
                ref={afterScrollRef}
                onScroll={() => handleSyncScroll("after")}
                style={{ height: 220, overflowY: "auto", position: "relative", background: "#020617", padding: 12 }}
              >
                <div style={{ height: 1120, position: "relative" }}>
                  <div
                    style={{
                      position: "absolute",
                      top: selected.afterY,
                      left: 12,
                      right: 12,
                      padding: 10,
                      border: "2px solid #a855f7",
                      borderRadius: 6,
                      background: showRawPixels ? "#3b0764" : "#0f172a",
                    }}
                  >
                    <strong>After alignment (y={selected.afterY}px{selected.shiftDy ? `, shifted +${selected.shiftDy}px` : ""}):</strong>{" "}
                    {selected.textSnippet}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div style={{ padding: 8, background: "#0f172a", border: "1px solid #334155", borderRadius: 6, fontSize: 12 }}>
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
              <a href={liveUrl} target="_blank" rel="noreferrer" style={{ color: "#fde047", fontWeight: 600 }}>
                Open {liveUrl} in Browser →
              </a>
            </div>
          ) : (
            <iframe
              title="Live Web App Preview"
              src={liveUrl}
              style={{
                width: "100%",
                height: 200,
                border: "1px solid #334155",
                borderRadius: 8,
                background: "#020617",
              }}
            />
          )}

          {attachmentLog && (
            <pre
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
