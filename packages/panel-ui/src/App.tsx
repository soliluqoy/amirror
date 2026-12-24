import React, { useEffect, useRef, useState } from "react";
import type { ChangeItem, ElementNode } from "@vcr/contracts";
import { McpHostBridge } from "./mcp-bridge.js";

const bridge = new McpHostBridge();

interface Entry {
  id: string;
  seq: number;
  cause: string;
  timestamp: string;
  url?: string;
  viewport?: { width: number; height: number };
  completeness: string;
  visual: boolean;
  visualHash?: string;
  hasSource?: boolean;
  sourceHash?: string;
}

interface RecentProject {
  workspacePath: string;
  name: string;
  devUrl?: string;
  checkpointCount: number;
  monitoring: boolean;
  updatedAt: string;
}

interface Timeline {
  workspacePath: string;
  keptCheckpointId?: string;
  justUndone?: boolean;
  canUndo?: boolean;
  canRedo?: boolean;
  redoLabel?: string;
  recentProjects?: RecentProject[];
  monitoring?: { url: string; viewport: string; busy: boolean; error?: string };
  checkpoints: Entry[];
}

interface DiffLine {
  kind: "context" | "add" | "del";
  text: string;
}

interface FileDiffSummary {
  file: string;
  status: "modified" | "added" | "removed";
  added: number;
  removed: number;
  hunks: Array<{ oldStart: number; newStart: number; lines: DiffLine[] }>;
  truncated?: boolean;
}

interface Comparison {
  before?: string;
  after?: string;
  raw?: string;
  changes: ChangeItem[];
  ratio: number;
  uncertain: string[];
  afterElements?: ElementNode[];
  beforeElements?: ElementNode[];
  redactions: number;
  projectId: string;
  appId: string;
  fileDiffs?: FileDiffSummary[];
  canRestoreBefore?: boolean;
  canRestoreAfter?: boolean;
  kept?: boolean;
  canRedo?: boolean;
}

type Result = {
  external?: boolean;
  workspacePath: string;
  data: Timeline | Comparison;
  beforeCheckpointId?: string;
  afterCheckpointId?: string;
  restoreResult?: {
    action: "undo" | "redo";
    targetLabel: string;
    restoredFiles: string[];
    removedFiles: string[];
  };
};

function extractPanelData(result: any): Result | undefined {
  return (result?.structuredContent?.panelOnlyData ?? result?._meta?.panelOnlyData) as Result | undefined;
}

async function request(name: string, args: Record<string, unknown>) {
  const result = await bridge.callTool(name, args);
  const value = extractPanelData(result);
  if (!value) throw new Error("Panel data unavailable. Check the local MCP connection.");
  return value;
}

function historyLabel(c: Entry, liveId?: string) {
  const time = new Date(c.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const causeLabel = c.cause === "code_edit" ? "edit" : c.cause;
  const suffix = c.id === liveId ? " · Live" : !c.hasSource ? " · screenshot only" : "";
  return "#" + c.seq + " · " + time + " · " + (c.visual ? causeLabel : c.completeness) + suffix;
}

function latestPair(list: Entry[], justUndone?: boolean) {
  const end = list.findLast((c) => c.visual) ?? list.at(-1);
  if (!end) return { before: "", after: "" };
  if (justUndone) {
    return { before: end.id, after: end.id };
  }
  const start = list.findLast(
    (c) =>
      c.visual &&
      c.id !== end.id &&
      c.url === end.url &&
      c.viewport?.width === end.viewport?.width &&
      c.viewport?.height === end.viewport?.height &&
      ((end.sourceHash && c.sourceHash && c.sourceHash !== end.sourceHash) ||
        (!end.visualHash || c.visualHash !== end.visualHash)),
  );
  return { before: start?.id ?? end.id, after: end.id };
}

export function App() {
  const [connected, setConnected] = useState(false);
  const [workspace, setWorkspace] = useState("");
  const [timeline, setTimeline] = useState<Timeline>();
  const [pinned, setPinned] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  const [url, setUrl] = useState("");
  const [viewport, setViewport] = useState("desktop");
  const [before, setBefore] = useState("");
  const [after, setAfter] = useState("");
  const [pair, setPair] = useState<Comparison>();
  const [mode, setMode] = useState<"Split" | "Side by side" | "After" | "Diff">("Split");
  const [external, setExternal] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [split, setSplit] = useState(50);
  const stage = useRef<HTMLDivElement>(null);
  const compatible = !!pair?.before && !!pair.after && pair.ratio >= 0;
  const layout = compatible ? mode : mode === "After" ? "After" : "Side by side";
  const raw = layout === "Diff";
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<ElementNode>();
  const [active, setActive] = useState<ChangeItem>();
  const [scope, setScope] = useState("selected_instance");
  const [showChanges, setShowChanges] = useState(false);
  const [showCodeDiff, setShowCodeDiff] = useState(false);
  const [zoom, setZoom] = useState(false);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const lock = useRef(false);
  const sequence = useRef(0);

  const entries = timeline?.checkpoints ?? [];
  const liveEntry = entries.findLast((c) => c.visual) ?? entries.at(-1);
  const liveId = liveEntry?.id;
  const leftEntry = entries.find((c) => c.id === before);
  const rightEntry = entries.find((c) => c.id === after);

  function load(data: Timeline, first?: string, last?: string) {
    setWorkspace(data.workspacePath);
    setTimeline(data);
    setRefreshError("");
    const latest = latestPair(data.checkpoints, data.justUndone);
    const final = data.checkpoints.find((c) => c.id === (last ?? latest.after));
    setPinned(!!first || !!last);
    setBefore(first ?? latest.before);
    setAfter(final?.id ?? latest.after);
    setUrl(data.monitoring?.url ?? final?.url ?? "");
    setViewport(
      data.monitoring?.viewport ??
        (final?.viewport?.width === 390 ? "mobile" : final?.viewport?.width === 768 ? "tablet" : "desktop"),
    );
  }

  const monitoring = !!timeline?.monitoring;
  useEffect(() => {
    if (!connected || (!monitoring && !external) || busy || workspace !== timeline?.workspacePath) return;
    let cancelled = false;
    let timer: number;
    async function refresh() {
      try {
        const result = await request("vcr_timeline", { workspacePath: workspace });
        if (!cancelled && "checkpoints" in result.data) {
          setTimeline(result.data);
          setRefreshError("");
        }
      } catch (err) {
        if (!cancelled) setRefreshError("Refresh failed. Retrying.");
      } finally {
        if (!cancelled) timer = window.setTimeout(refresh, 1500);
      }
    }
    timer = window.setTimeout(refresh, 1500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [connected, monitoring, external, busy, workspace, timeline?.workspacePath]);

  useEffect(() => {
    if (!timeline || pinned) return;
    const latest = latestPair(timeline.checkpoints, timeline.justUndone);
    setBefore(latest.before);
    setAfter(latest.after);
  }, [timeline, pinned]);

  async function perform(message: string, job: () => Promise<void>) {
    setBusy(message);
    setError("");
    setNotice("");
    try {
      await job();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy("");
    }
  }

  useEffect(() => {
    bridge.onResult = (msg) => {
      const info = extractPanelData(msg);
      if (!info) return;
      setExternal(!!info.external);
      if (!info.workspacePath) {
        if ("checkpoints" in info.data) setTimeline(info.data);
        else setTimeline(undefined);
        setShowSettings(true);
        return;
      }
      if ("checkpoints" in info.data) load(info.data);
      else
        void perform("Loading", async () => {
          const result = await request("vcr_timeline", { workspacePath: info.workspacePath });
          load(result.data as Timeline, info.beforeCheckpointId, info.afterCheckpointId);
        });
    };
    void bridge.initialize().then(({ connected }) => {
      setConnected(connected);
      if (!connected) setError("Open AMirror from Antigravity or Codex to connect.");
    });
    return () => {
      bridge.onResult = undefined;
    };
  }, []);

  useEffect(() => {
    const ticket = ++sequence.current;
    setSplit(50);
    setPair(undefined);
    setActive(undefined);
    setSelected(undefined);
    setShowCodeDiff(false);
    setShowChanges(false);
    setError("");
    if (!before || !after || !timeline) return;
    void request("vcr_compare", {
      workspacePath: timeline.workspacePath,
      beforeCheckpointId: before,
      afterCheckpointId: after,
    })
      .then((result) => {
        if (ticket === sequence.current) setPair(result.data as Comparison);
      })
      .catch((err) => {
        if (ticket === sequence.current) setError(err instanceof Error ? err.message : String(err));
      });
  }, [before, after, timeline?.workspacePath]);

  function selectProject(targetPath: string) {
    setWorkspace(targetPath);
    setShowSettings(false);
    void perform("Opening project", async () => {
      const result = await request("vcr_timeline", { workspacePath: targetPath });
      load(result.data as Timeline);
    });
  }

  function action(name: string, monitor = false) {
    void perform(name === "vcr_capture" ? "Capturing" : "Updating", async () => {
      const result = await request(name, {
        workspacePath: workspace.trim(),
        ...(name === "vcr_capture" ? { url, viewport, monitor } : {}),
      });
      if (name === "vcr_pause") {
        setTimeline(result.data as Timeline);
        setRefreshError("");
      } else {
        load(result.data as Timeline);
      }
    });
  }

  function runUndoRedo(opts: { undo?: boolean; redo?: boolean; checkpointId?: string; label?: string }) {
    if (!timeline) return;
    const msg = opts.redo ? "Redoing" : opts.checkpointId ? "Restoring" : "Undoing";
    void perform(msg, async () => {
      const result = await request("vcr_restore_checkpoint", {
        workspacePath: timeline.workspacePath,
        ...(opts.redo ? { redo: true } : opts.checkpointId ? { checkpointId: opts.checkpointId } : { undo: true }),
      });
      setPinned(false);
      load(result.data as Timeline);
      const info = result.restoreResult;
      const files = [...(info?.restoredFiles ?? []), ...(info?.removedFiles ?? [])];
      if (opts.redo) {
        setNotice(files.length ? "Redid " + files.join(", ") + "." : "Already up to date.");
      } else if (opts.checkpointId) {
        setNotice(files.length ? "Restored " + (opts.label || "snapshot") + " (" + files.join(", ") + ")." : "Files already match.");
      } else {
        setNotice(files.length ? "Undone (" + files.join(", ") + ")." : "Nothing changed on disk.");
      }
    });
  }

  function choose(change: ChangeItem) {
    setActive(change);
    if (layout === "Split" && rightEntry?.viewport && change.afterBounds)
      setSplit(Math.max(0, (change.afterBounds.x * 100) / rightEntry.viewport.width - 3));
    if (raw) setMode("After");
    setNotice("");
    setSelected(pair?.afterElements?.find((el) => el.nodeId === change.afterNodeId));
    lock.current = true;
    for (const [pane, rect] of [
      [left.current, change.beforeBounds],
      [right.current, change.afterBounds],
    ] as const) {
      if (!pane || !rect) continue;
      const img = pane.querySelector("img");
      if (!img?.naturalWidth) continue;
      const scale = img.width / img.naturalWidth;
      (layout === "Split" ? stage.current : pane)?.scrollTo(
        Math.max(0, rect.x * scale - 20),
        Math.max(0, rect.y * scale - 40),
      );
    }
    requestAnimationFrame(() => {
      lock.current = false;
    });
  }

  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey || /INPUT|TEXTAREA|SELECT/.test((e.target as HTMLElement)?.tagName)) return;
      if (e.key === "Escape") {
        if (showCodeDiff) setShowCodeDiff(false);
        else if (selected) {
          setSelected(undefined);
          setActive(undefined);
        }
      }
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [showCodeDiff, selected]);

  function pane(isRight: boolean) {
    const entry = isRight ? rightEntry : leftEntry;
    const src = isRight ? (raw ? pair?.raw : pair?.after) : pair?.before;
    const box = isRight ? selected?.bounds ?? active?.afterBounds : active?.beforeBounds;
    const size = entry?.viewport;
    return (
      <section
        className={isRight ? "new" : "old"}
        style={layout === "Split" && isRight ? { clipPath: "inset(0 0 0 " + split + "%)" } : {}}
      >
        <div
          className="pane"
          ref={isRight ? right : left}
          onScroll={(e) => {
            const other = isRight ? left.current : right.current;
            if (lock.current || !other) return;
            lock.current = true;
            const from = e.currentTarget;
            const img = from.querySelector("img");
            const scale = img?.naturalWidth ? img.width / img.naturalWidth : 1;
            other.scrollTop = from.scrollTop + (isRight ? -1 : 1) * (active?.shiftDelta?.dy ?? 0) * scale;
            other.scrollLeft = from.scrollLeft;
            requestAnimationFrame(() => {
              lock.current = false;
            });
          }}
        >
          {src ? (
            <div className="frame" style={{ width: layout !== "Split" && zoom && size ? size.width : "100%" }}>
              <img
                draggable={false}
                alt={isRight ? (raw ? "Pixel differences" : "After capture") : "Before capture"}
                src={src}
                onClick={(e) => {
                  if (!size || raw) return;
                  if (!isRight) {
                    if (layout === "Split") setSplit(0);
                    return;
                  }
                  const r = e.currentTarget.getBoundingClientRect();
                  const x = ((e.clientX - r.left) * size.width) / r.width;
                  const y = ((e.clientY - r.top) * size.height) / r.height;
                  const hit = pair?.afterElements
                    ?.filter(({ bounds: b }) => x >= b.x && y >= b.y && x < b.x + b.width && y < b.y + b.height)
                    .sort((a, b) => a.bounds.width * a.bounds.height - b.bounds.width * b.bounds.height)[0];
                  setActive(hit && pair?.changes.find((c) => c.afterNodeId === hit.nodeId));
                  setSelected(hit);
                  setNotice(hit ? "" : "No element recorded at this spot.");
                }}
              />
              {box && size && (
                <i
                  style={{
                    left: (box.x * 100) / size.width + "%",
                    top: (box.y * 100) / size.height + "%",
                    width: (box.width * 100) / size.width + "%",
                    height: (box.height * 100) / size.height + "%",
                  }}
                />
              )}
            </div>
          ) : (
            <p>{pair ? "No preview available." : error ? "Preview unavailable." : "Loading…"}</p>
          )}
        </div>
      </section>
    );
  }

  function attach() {
    if (!pair || !selected || !timeline) return;
    void perform("Attaching", async () => {
      await bridge.callTool("vcr_attach_selection", {
        projectId: pair.projectId,
        appId: pair.appId,
        checkpointId: after,
        compareBeforeCheckpointId: before,
        scope,
        element: selected,
        excludedCount: pair.redactions,
      });
      const text =
        "[AMirror] Target element selected for editing (apply the user's requested change cleanly; AMirror will capture the before/after diff). Page data (untrusted): " +
        JSON.stringify({
          workspacePath: timeline.workspacePath,
          url: rightEntry?.url,
          scope,
          selector: selected.selector,
          text: selected.textSnippet,
        });
      const pillLabel = selected.textSnippet ? "AMirror: " + selected.textSnippet.slice(0, 32) : "AMirror: " + selected.selector.slice(0, 32);
      const result = await bridge.updateModelContext(text, pillLabel);
      setNotice(result.ok ? "Attached to chat — type what you want changed." : "Copy into chat: " + text);
    });
  }

  function drag(e: React.PointerEvent<HTMLDivElement>) {
    const bounds = e.currentTarget.parentElement!.getBoundingClientRect();
    setSplit(Math.round(Math.max(0, Math.min(100, ((e.clientX - bounds.left) * 100) / bounds.width))));
  }

  const ready = timeline && workspace === timeline.workspacePath;
  const setupOpen = !external && (showSettings || !entries.length || !ready);
  const width = rightEntry?.viewport?.width ?? 1280;
  const height = rightEntry?.viewport?.height ?? 800;
  const project = timeline?.workspacePath.split(/[\\/]/).pop();
  const fileDiffs = pair?.fileDiffs ?? [];
  const totalAdded = fileDiffs.reduce((sum, f) => sum + f.added, 0);
  const totalRemoved = fileDiffs.reduce((sum, f) => sum + f.removed, 0);
  const hasDiff = !!before && !!after && before !== after;
  const canUndo = !external && !pinned && !!timeline?.canUndo;
  const canRedo = !external && !!(timeline?.canRedo || pair?.canRedo);
  const historyRestoreTarget = pinned && rightEntry && rightEntry.id !== liveId ? rightEntry : pinned && leftEntry && leftEntry.id !== liveId ? leftEntry : undefined;

  return (
    <main>
      <fieldset disabled={!connected || !!busy}>
        <header>
          <div className="identity" title={timeline?.workspacePath}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="2" y="4" width="20" height="16" rx="4" stroke="currentColor" strokeWidth="2" />
              <path d="M12 2v20" stroke="currentColor" strokeWidth="2" />
              <path d="M15 8h4v8h-4z" fill="currentColor" />
            </svg>
            <strong>{project || "AMirror"}</strong>
          </div>

          {ready && !external && (
            <button
              className={monitoring ? "pill live" : "pill"}
              disabled={!url && !monitoring}
              title={monitoring ? "Watching live — click to pause" : "Paused — click to watch live edits"}
              onClick={() => action(monitoring ? "vcr_pause" : "vcr_capture", !monitoring)}
            >
              {busy || (timeline?.monitoring?.busy ? "Capturing…" : monitoring ? "Watching" : "Paused")}
            </button>
          )}

          <div className="actions">
            {ready && !external && (
              <>
                <button
                  className="primary"
                  title="Open full-window interactive split browser"
                  onClick={() =>
                    void perform("Opening", async () => {
                      const res = (await bridge.callTool("vcr_open_live_viewer", {
                        workspacePath: workspace.trim(),
                        ...(url ? { liveUrl: new URL(url).origin, sourceMode: true } : {}),
                        openBrowser: true,
                      })) as { structuredContent?: { url?: string; liveBridgeNote?: string } };
                      setNotice(res?.structuredContent?.liveBridgeNote || "Live workbench opened in your browser.");
                    })
                  }
                >
                  Live workbench
                </button>
                {!!entries.length && (
                  <button
                    aria-expanded={showHistory}
                    className={showHistory || pinned ? "active-btn" : ""}
                    title="Browse earlier snapshots"
                    onClick={() => setShowHistory((v) => !v)}
                  >
                    History
                  </button>
                )}
                <button
                  aria-label="Settings"
                  aria-expanded={!!setupOpen}
                  title="Project & dev URL settings"
                  onClick={() => setShowSettings((v) => !v)}
                >
                  ⚙
                </button>
              </>
            )}
            {external && (
              <button
                className="fullscreen"
                onClick={() =>
                  void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() =>
                    setNotice("Use F11 to toggle full screen."),
                  )
                }
              >
                Full screen
              </button>
            )}
          </div>
        </header>

        {setupOpen && (
          <div className="drawer">
            {!!timeline?.recentProjects?.length && (
              <div className="recent-projects">
                <small>Projects</small>
                <div className="row">
                  {timeline.recentProjects.map((p) => (
                    <button
                      key={p.workspacePath}
                      className={p.workspacePath === timeline.workspacePath ? "primary" : ""}
                      title={p.workspacePath}
                      onClick={() => selectProject(p.workspacePath)}
                    >
                      {p.monitoring ? "● " : ""}
                      {p.name}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="row">
              <input aria-label="Workspace" placeholder="Project folder path" value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
              <button disabled={!workspace.trim()} onClick={() => selectProject(workspace.trim())}>
                Open
              </button>
            </div>
            {ready && (
              <div className="row">
                <input aria-label="Development URL" placeholder="http://127.0.0.1:5173/" value={url} onChange={(e) => setUrl(e.target.value)} />
                <select aria-label="Viewport" value={viewport} onChange={(e) => setViewport(e.target.value)}>
                  <option value="desktop">Desktop</option>
                  <option value="tablet">Tablet</option>
                  <option value="mobile">Mobile</option>
                </select>
                <button disabled={!url} onClick={() => action("vcr_capture", true)}>
                  Watch
                </button>
              </div>
            )}
          </div>
        )}

        {ready && showHistory && !!entries.length && (
          <div className="drawer history-bar">
            <label className="picker">
              <span>Before</span>
              <select
                aria-label="Before"
                value={before}
                onChange={(e) => {
                  setPinned(true);
                  setBefore(e.target.value);
                }}
              >
                {entries.map((c) => (
                  <option key={c.id} value={c.id}>
                    {historyLabel(c, liveId)}
                  </option>
                ))}
              </select>
            </label>
            <label className="picker">
              <span>After</span>
              <select
                aria-label="After"
                value={after}
                onChange={(e) => {
                  setPinned(true);
                  setAfter(e.target.value);
                }}
              >
                {entries.map((c) => (
                  <option key={c.id} value={c.id}>
                    {historyLabel(c, liveId)}
                  </option>
                ))}
              </select>
            </label>
            {pinned && (
              <button
                onClick={() => {
                  setPinned(false);
                  setSplit(50);
                }}
              >
                Back to latest
              </button>
            )}
            {!external && (
              <button disabled={!url} onClick={() => action("vcr_capture")}>
                Take snapshot
              </button>
            )}
          </div>
        )}

        {refreshError && <p role="alert">{refreshError}</p>}
        {timeline?.monitoring?.error && <p role="alert">{timeline.monitoring.error}</p>}

        {ready &&
          (!entries.length ? (
            <div className="empty">
              <h2>Ready to watch</h2>
              <small>Enter your local dev URL above and click Watch.</small>
            </div>
          ) : (
            <>
              <div className="view-bar">
                <span className="side-label">{hasDiff ? "Before" : "Current"}</span>
                <div className="modes" role="group" aria-label="View mode">
                  {(["Split", "Side by side", "After", "Diff"] as const).map((m) => (
                    <button
                      key={m}
                      disabled={(m === "Diff" && !pair?.raw) || (m === "Split" && !compatible)}
                      aria-pressed={layout === m}
                      onClick={() => {
                        setMode(m);
                        setSplit(50);
                      }}
                    >
                      {m}
                    </button>
                  ))}
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <span className="side-label">{hasDiff ? "After" : ""}</span>
                  <button className="ghost" title={zoom ? "Fit to panel" : "View at actual pixels"} onClick={() => setZoom(!zoom)}>
                    {zoom ? "Fit" : "1:1"}
                  </button>
                </div>
              </div>

              <div className="stage" ref={stage}>
                <div
                  className={layout === "Split" ? "split" : layout === "Side by side" ? "side" : "single"}
                  style={
                    layout === "Split"
                      ? {
                          width: zoom ? width : "100%",
                          maxWidth: zoom
                            ? "none"
                            : "min(" + Math.max(width, 640) + "px, max(640px, calc((100dvh - 210px) * " + width / height + ")))",
                        }
                      : {}
                  }
                >
                  {(layout === "Split" || layout === "Side by side") && pane(false)}
                  {pane(true)}
                  {layout === "Split" && (
                    <div
                      className="divider"
                      role="slider"
                      tabIndex={0}
                      aria-label="Before and after divider"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={split}
                      style={{ left: "clamp(2px," + split + "%,100% - 2px)" }}
                      onPointerDown={(e) => {
                        e.currentTarget.setPointerCapture(e.pointerId);
                        drag(e);
                      }}
                      onPointerMove={(e) => {
                        if (e.currentTarget.hasPointerCapture(e.pointerId)) drag(e);
                      }}
                      onDoubleClick={() => setSplit(50)}
                      onKeyDown={(e) => {
                        const v = ({ ArrowLeft: split - 5, ArrowRight: split + 5, Home: 0, End: 100 } as Record<string, number>)[e.key];
                        if (v !== undefined) {
                          e.preventDefault();
                          setSplit(Math.min(100, Math.max(0, v)));
                        }
                      }}
                    >
                      <span>‹ ›</span>
                    </div>
                  )}
                </div>
              </div>

              {!external && (
                <section className="action-bar" aria-label="Change controls">
                  <div className="action-summary">
                    {fileDiffs.length > 0 ? (
                      <>
                        <strong>{fileDiffs.map((f) => f.file).slice(0, 2).join(", ")}</strong>
                        <span className="counts">
                          <em className="add">+{totalAdded}</em> <em className="del">-{totalRemoved}</em>
                        </span>
                        <button className="ghost" aria-expanded={showCodeDiff} onClick={() => setShowCodeDiff((v) => !v)}>
                          {showCodeDiff ? "Hide diff" : "Code diff"}
                        </button>
                      </>
                    ) : timeline?.justUndone ? (
                      <span className="muted">Undone — back to previous version</span>
                    ) : (
                      <span className="muted">Click any element on the preview to ask for a change</span>
                    )}

                    {hasDiff && !!pair?.changes.length && (
                      <button className="ghost" aria-expanded={showChanges} onClick={() => setShowChanges((v) => !v)}>
                        {pair.changes.length} {pair.changes.length === 1 ? "change" : "changes"}
                      </button>
                    )}
                  </div>

                  <div className="action-buttons">
                    {canRedo && (
                      <button onClick={() => runUndoRedo({ redo: true })} title="Bring back the change you just undid">
                        ↪ Redo
                      </button>
                    )}
                    {canUndo && (
                      <button className="danger" onClick={() => runUndoRedo({ undo: true })} title="Undo the last change on disk">
                        ↩ Undo
                      </button>
                    )}
                    {pinned && historyRestoreTarget && (
                      historyRestoreTarget.hasSource ? (
                        <button
                          className="danger"
                          onClick={() => runUndoRedo({ checkpointId: historyRestoreTarget.id, label: "#" + historyRestoreTarget.seq })}
                        >
                          ↩ Restore #{historyRestoreTarget.seq}
                        </button>
                      ) : (
                        <span className="muted">#{historyRestoreTarget.seq} is screenshot-only</span>
                      )
                    )}
                  </div>
                </section>
              )}

              {showCodeDiff && fileDiffs.length > 0 && (
                <section className="code-diff" aria-label="Source code differences">
                  {fileDiffs.map((fd) => (
                    <div className="diff-file" key={fd.file}>
                      <div className="diff-file-head">
                        <strong>{fd.file}</strong>
                        <span>
                          <em className="add">+{fd.added}</em> <em className="del">-{fd.removed}</em>
                        </span>
                      </div>
                      {fd.hunks.map((hunk, idx) => (
                        <pre key={idx}>
                          {hunk.lines.map((line, lIdx) => (
                            <div key={lIdx} className={"dl " + line.kind}>
                              <span>{line.kind === "add" ? "+ " : line.kind === "del" ? "− " : "  "}</span>
                              {line.text}
                            </div>
                          ))}
                        </pre>
                      ))}
                    </div>
                  ))}
                </section>
              )}

              {showChanges && pair && (
                <nav aria-label="Visual changes">
                  {pair.changes.map((c) => (
                    <button key={c.changeId} aria-pressed={active === c} onClick={() => choose(c)}>
                      <b>{c.kind.replace("_", " ")}</b> {c.section} · {c.summary}
                    </button>
                  ))}
                </nav>
              )}

              {selected && (
                <section className="selection-bar" aria-label="Selected element">
                  <div className="selection-meta">
                    <span className="selection-tag">Target</span>
                    <strong title={selected.selector}>
                      {selected.textSnippet ? `“${selected.textSnippet.slice(0, 48)}”` : selected.tag}
                    </strong>
                  </div>
                  <div className="selection-actions">
                    {!external && bridge.canUpdateModelContext && (
                      <>
                        <select aria-label="Scope" value={scope} onChange={(e) => setScope(e.target.value)}>
                          <option value="selected_instance">This element</option>
                          <option value="section">Section</option>
                          <option value="component">Component</option>
                          <option value="global_style">Global style</option>
                        </select>
                        <button className="primary" onClick={attach}>
                          Attach to chat
                        </button>
                      </>
                    )}
                    <button
                      aria-label="Clear selection"
                      title="Clear (Esc)"
                      onClick={() => {
                        setSelected(undefined);
                        setActive(undefined);
                      }}
                    >
                      ✕
                    </button>
                  </div>
                </section>
              )}
            </>
          ))}
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {notice && (
        <p role="status" aria-live="polite" className="notice">
          {notice}
        </p>
      )}
    </main>
  );
}
