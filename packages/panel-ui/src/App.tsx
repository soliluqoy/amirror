import {ElementDetails, SnapshotStrip} from "./ReviewControls.js";
import React, { useEffect, useRef, useState } from "react";
import type { ChangeItem, EditScope, ElementNode } from "@vcr/contracts";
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
  detectedUrl?: string;
  autoConnected?: boolean;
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

interface TargetEntry {
  key: string;
  element: ElementNode;
  scope: EditScope;
  change?: ChangeItem;
}

interface VerifyIssue {
  viewport: string;
  severity: "error" | "warning";
  category: string;
  message: string;
  selector?: string;
}

interface VerifyReport {
  passed: boolean;
  score: number;
  summary: string;
  viewports: Array<{
    viewport: string;
    width: number;
    height: number;
    httpStatus: number;
    consoleErrorCount: number;
    networkErrorCount: number;
    horizontalOverflowPx: number;
    brokenImageCount: number;
  }>;
  issues: VerifyIssue[];
}

interface PrCardResult {
  htmlPath: string;
  markdownPath: string;
  markdown: string;
  liveUrl?: string;
  changeCount: number;
  fileDiffCount: number;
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

const MAX_TARGETS = 8;

function extractPanelData(result: any): Result | undefined {
  return (result?.structuredContent?.panelOnlyData ?? result?._meta?.panelOnlyData) as Result | undefined;
}

async function request(name: string, args: Record<string, unknown>) {
  const result = await bridge.callTool(name, args);
  const value = extractPanelData(result);
  if (!value) throw new Error("Panel data unavailable. Check the local MCP connection.");
  return value;
}

function historyLabel(c: Entry, liveId?: string, keptId?: string) {
  const time = new Date(c.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const causeLabel = c.cause === "code_edit" ? "edit" : c.cause;
  const tags: string[] = [];
  if (c.id === liveId) tags.push("Live");
  if (c.id === keptId) tags.push("Baseline");
  if (!c.hasSource) tags.push("image only");
  return "#" + c.seq + " · " + time + " · " + (c.visual ? causeLabel : c.completeness) + (tags.length ? " · " + tags.join(", ") : "");
}

function latestPair(list: Entry[], justUndone?: boolean, keptCheckpointId?: string) {
  const end = list.findLast((c) => c.visual) ?? list.at(-1);
  if (!end) return { before: "", after: "" };
  if (justUndone) {
    return { before: end.id, after: end.id };
  }
  const compatible = (c: Entry) =>
    c.visual &&
    c.id !== end.id &&
    c.url === end.url &&
    c.viewport?.width === end.viewport?.width &&
    c.viewport?.height === end.viewport?.height;

  if (keptCheckpointId && keptCheckpointId !== end.id) {
    const kept = list.find((c) => c.id === keptCheckpointId);
    if (kept && compatible(kept)) {
      return { before: kept.id, after: end.id };
    }
  }
  const start = list.findLast(
    (c) =>
      compatible(c) &&
      ((end.sourceHash && c.sourceHash && c.sourceHash !== end.sourceHash) ||
        (!end.visualHash || c.visualHash !== end.visualHash)),
  );
  return { before: start?.id ?? end.id, after: end.id };
}

function targetLabel(el: ElementNode): string {
  if (el.textSnippet) return `“${el.textSnippet.slice(0, 32)}${el.textSnippet.length > 32 ? "…" : ""}”`;
  if (el.ariaLabel) return `“${el.ariaLabel.slice(0, 32)}”`;
  if (el.domId) return `#${el.domId}`;
  if (el.testId) return `[${el.testId}]`;
  return `<${el.tag}>`;
}

function elementKey(el: ElementNode): string {
  return `${el.selector}|${el.bounds.x},${el.bounds.y},${el.bounds.width},${el.bounds.height}`;
}

function rematchTargets(prev: TargetEntry[], nextComp: Comparison): TargetEntry[] {
  const pool = nextComp.afterElements ?? [];
  if (!prev.length || !pool.length) return [];
  const result: TargetEntry[] = [];
  const usedKeys = new Set<string>();

  for (const item of prev) {
    const old = item.element;
    const match =
      pool.find((e) => e.selector === old.selector) ||
      (old.testId ? pool.find((e) => e.testId === old.testId) : undefined) ||
      (old.domId ? pool.find((e) => e.domId === old.domId) : undefined) ||
      (old.textSnippet
        ? pool.find((e) => e.tag === old.tag && e.textSnippet === old.textSnippet)
        : undefined);
    if (!match) continue;
    const k = elementKey(match);
    if (usedKeys.has(k)) continue;
    usedKeys.add(k);
    result.push({
      key: k,
      element: match,
      scope: item.scope,
      change: nextComp.changes.find((c) => c.afterNodeId === match.nodeId),
    });
  }
  return result;
}

function buildContextPayload(
  workspacePath: string,
  pageUrl: string | undefined,
  targets: TargetEntry[],
): { text: string; pillLabel: string } {
  const project = workspacePath.split(/[\\/]/).pop() || "workspace";
  const serializedTargets = targets.map((t, idx) => ({
    index: idx + 1,
    scope: t.scope,
    selector: t.element.selector,
    tag: t.element.tag,
    ...(t.element.domId ? { domId: t.element.domId } : {}),
    ...(t.element.testId ? { testId: t.element.testId } : {}),
    text: t.element.textSnippet,
    bounds: t.element.bounds,
    ...(t.element.sourceHint ? { sourceHint: t.element.sourceHint } : {}),
  }));

  const multi = targets.length > 1;
  const header = multi
    ? `[AMirror] ${targets.length} target elements selected for coordinated editing (apply the user's requested changes cleanly across these targets; AMirror will capture the before/after diff).`
    : "[AMirror] Target element selected for editing (apply the user's requested change cleanly; AMirror will capture the before/after diff).";

  const payload = multi
    ? { workspacePath, url: pageUrl, targetCount: targets.length, targets: serializedTargets }
    : {
        workspacePath,
        url: pageUrl,
        scope: targets[0].scope,
        selector: targets[0].element.selector,
        tag: targets[0].element.tag,
        text: targets[0].element.textSnippet,
        ...(targets[0].element.sourceHint ? { sourceHint: targets[0].element.sourceHint } : {}),
      };

  const firstLabel = targets[0].element.textSnippet
    ? targets[0].element.textSnippet.slice(0, 26)
    : targets[0].element.selector.slice(0, 26);

  const pillLabel = multi
    ? `AMirror: ${targets.length} targets (${project})`
    : `AMirror: ${firstLabel}`;

  return {
    text: `${header} Page data (untrusted): ${JSON.stringify(payload)}`,
    pillLabel,
  };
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
  const [comparing, setComparing] = useState(false);
  const [mode, setMode] = useState<"Split" | "Side by side" | "After" | "Diff">("Split");
  const [external, setExternal] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showProjects, setShowProjects] = useState(false);
  const [split, setSplit] = useState(50);
  const stage = useRef<HTMLDivElement>(null);

  const [busyAction, setBusyAction] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Multi-target selection & auto-attach state
  const [targets, setTargets] = useState<TargetEntry[]>([]);
  const [focusedIdx, setFocusedIdx] = useState(0);
  const [multiMode, setMultiMode] = useState(false);
  const [autoAttach, setAutoAttach] = useState(true);
  const [syncState, setSyncState] = useState<"idle" | "syncing" | "synced" | "fallback">("idle");
  const [syncedSig, setSyncedSig] = useState("");

  const [details, setDetails] = useState(false);
  const restoreDialog = useRef<HTMLDialogElement>(null);
  const [restoreTarget, setRestoreTarget] = useState<Entry>();
  const [hovered, setHovered] = useState<ElementNode>();

  const [active, setActive] = useState<ChangeItem>();
  const [showChanges, setShowChanges] = useState(false);
  const [showCodeDiff, setShowCodeDiff] = useState(false);
  const [zoom, setZoom] = useState(false);

  // Integrated Verify UI & PR Card drawers
  const [verifyReport, setVerifyReport] = useState<VerifyReport>();
  const [showVerify, setShowVerify] = useState(false);
  const [prCard, setPrCard] = useState<PrCardResult>();

  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const lock = useRef(false);
  const sequence = useRef(0);
  const lastWorkspaceRef = useRef("");
  const autoSyncTimer = useRef<number | undefined>(undefined);
  const lastSyncedSig = useRef("");
  const syncSeq = useRef(0);

  const compatible = !!pair?.before && !!pair.after && pair.ratio >= 0;
  const layout = compatible ? mode : mode === "After" ? "After" : "Side by side";
  const raw = layout === "Diff";

  const root = timeline?.workspacePath;
  const fetchImages = React.useCallback(async (thumbnailIds: string[]) => {
    const result = await request("vcr_timeline", {workspacePath:root, thumbnailIds});
    return (result.data as Timeline).checkpoints;
  }, [root]);
  const entries = timeline?.checkpoints ?? [];
  const liveEntry = entries.findLast((c) => c.visual) ?? entries.at(-1);
  const liveId = liveEntry?.id;
  const leftEntry = entries.find((c) => c.id === before);
  const rightEntry = entries.find((c) => c.id === after);
  const focusedTarget = targets[focusedIdx] ?? targets[0];

  function load(data: Timeline, first?: string, last?: string) {
    const switchedProject = lastWorkspaceRef.current !== data.workspacePath;
    lastWorkspaceRef.current = data.workspacePath;
    setWorkspace(data.workspacePath);
    setTimeline(data);
    setRefreshError("");
    if (switchedProject) {
      setShowHistory(false);
      restoreDialog.current?.close();
      setTargets([]);
      setFocusedIdx(0);
      setVerifyReport(undefined);
      setShowVerify(false);
      setPrCard(undefined);
      setPair(undefined);
    }
    const latest = latestPair(data.checkpoints, data.justUndone, data.keptCheckpointId);
    const final = data.checkpoints.find((c) => c.id === (last ?? latest.after));
    setPinned(!!first || !!last);
    setBefore(first ?? latest.before);
    setAfter(final?.id ?? latest.after);
    const nextUrl = data.monitoring?.url ?? final?.url ?? data.detectedUrl ?? "";
    if (nextUrl) setUrl(nextUrl);
    setViewport(
      data.monitoring?.viewport ??
        (final?.viewport?.width === 390 ? "mobile" : final?.viewport?.width === 768 ? "tablet" : "desktop"),
    );
    if (data.autoConnected && data.detectedUrl) {
      setNotice(`Auto-connected & watching ${data.detectedUrl}`);
    }
  }

  const monitoring = !!timeline?.monitoring;
  useEffect(() => {
    if (!connected || (!monitoring && !external) || busyAction || workspace !== timeline?.workspacePath) return;
    let cancelled = false;
    let timer: number;
    async function refresh() {
      try {
        const result = await request("vcr_timeline", { workspacePath: workspace });
        if (!cancelled && "checkpoints" in result.data) {
          setTimeline(result.data);
          setRefreshError("");
        }
      } catch {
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
  }, [connected, monitoring, external, busyAction, workspace, timeline?.workspacePath]);

  useEffect(() => {
    if (!timeline || pinned) return;
    const latest = latestPair(timeline.checkpoints, timeline.justUndone, timeline.keptCheckpointId);
    setBefore(latest.before);
    setAfter(latest.after);
  }, [timeline, pinned]);

  async function perform(actionTag: string, job: () => Promise<void>) {
    setBusyAction(actionTag);
    setError("");
    try {
      await job();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction("");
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
        void perform("loading", async () => {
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

  // Zero-flash comparison loader: keeps current pair visible while fetching next diff,
  // and re-matches active targets by selector instead of wiping them out.
  useEffect(() => {
    const ticket = ++sequence.current;
    setError("");
    if (!before || !after || !timeline) {
      setPair(undefined);
      return;
    }
    setComparing(true);
    void request("vcr_compare", {
      workspacePath: timeline.workspacePath,
      beforeCheckpointId: before,
      afterCheckpointId: after,
    })
      .then((result) => {
        if (ticket !== sequence.current) return;
        const nextComp = result.data as Comparison;
        setPair(nextComp);
        setTargets((prev) => {
          if (!prev.length) return prev;
          const rematched = rematchTargets(prev, nextComp);
          return rematched;
        });
      })
      .catch((err) => {
        if (ticket === sequence.current) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (ticket === sequence.current) setComparing(false);
      });
  }, [before, after, timeline?.workspacePath]);

  // Keep focusedIdx within bounds
  useEffect(() => {
    if (focusedIdx >= targets.length && targets.length > 0) {
      setFocusedIdx(targets.length - 1);
    }
  }, [targets.length, focusedIdx]);

  const currentTargetSig =
    targets.length && timeline
      ? `${timeline.workspacePath}|${after}|${targets.map((t) => `${t.key}:${t.scope}`).join(";")}`
      : "";
  const isSynced = syncState === "synced" && !!currentTargetSig && syncedSig === currentTargetSig;

  async function syncTargetsToChat(targetList: TargetEntry[], explicitClick = false) {
    if (!pair || !timeline || !targetList.length || external) return;
    const ticket = ++syncSeq.current;
    const sig = `${timeline.workspacePath}|${after}|${targetList.map((t) => `${t.key}:${t.scope}`).join(";")}`;
    setSyncState("syncing");
    try {
      await bridge.callTool("vcr_attach_selection", {
        projectId: pair.projectId,
        appId: pair.appId,
        checkpointId: after,
        compareBeforeCheckpointId: before,
        scope: targetList[0].scope,
        element: targetList[0].element,
        targets: targetList.map((t) => ({ element: t.element, scope: t.scope })),
        excludedCount: pair.redactions,
      });
      if (ticket !== syncSeq.current) return;
      const { text, pillLabel } = buildContextPayload(timeline.workspacePath, rightEntry?.url, targetList);

      const res = await bridge.updateModelContext(text, pillLabel);
      if (ticket !== syncSeq.current) return;
      if (res.ok) {
        lastSyncedSig.current = sig;
        setSyncedSig(sig);
        setSyncState("synced");
        if (explicitClick) {
          setNotice(
            targetList.length === 1
              ? "Attached to chat — type what you want changed."
              : `Attached ${targetList.length} targets to chat — describe your change.`,
          );
        }
      } else {
        setSyncState("fallback");
        if (explicitClick) setNotice("Copy into chat: " + text);
      }
    } catch (err) {
      if (ticket !== syncSeq.current) return;
      setSyncState("fallback");
      if (explicitClick) setError(err instanceof Error ? err.message : String(err));
    }
  }

  // Automatic debounced target sync whenever targets or scopes change
  useEffect(() => {
    window.clearTimeout(autoSyncTimer.current);
    if (!targets.length) {
      setDetails(false);
      syncSeq.current++;
      lastSyncedSig.current = "";
      setSyncedSig("");
      setSyncState("idle");
      return;
    }
    if (!autoAttach || external || !connected || !bridge.canUpdateModelContext || !pair || !timeline) return;
    if (!currentTargetSig || currentTargetSig === lastSyncedSig.current) return;
    setSyncState("syncing");
    autoSyncTimer.current = window.setTimeout(() => {
      void syncTargetsToChat(targets, false);
    }, 180);
    return () => window.clearTimeout(autoSyncTimer.current);
  }, [currentTargetSig, targets, autoAttach, external, connected, pair, timeline, after]);

  function selectProject(targetPath: string) {
    setWorkspace(targetPath);
    setShowSettings(false);
    setShowProjects(false);
    void perform("project", async () => {
      const result = await request("vcr_open_panel", { workspacePath: targetPath });
      load(result.data as Timeline);
    });
  }

  function action(name: string, monitor = false, overrideViewport?: string) {
    const vp = overrideViewport ?? viewport;
    if (overrideViewport) setViewport(overrideViewport);
    void perform(name === "vcr_capture" ? "capture" : "watch", async () => {
      const result = await request(name, {
        workspacePath: workspace.trim(),
        ...(name === "vcr_capture" ? { url, viewport: vp, monitor } : {}),
      });
      if (name === "vcr_pause") {
        setTimeline(result.data as Timeline);
        setRefreshError("");
      } else {
        load(result.data as Timeline);
      }
    });
  }

  function keepBaseline() {
    if (!timeline || !after) return;
    void perform("keep", async () => {
      const result = await request("vcr_keep_checkpoint", {
        workspacePath: timeline.workspacePath,
        checkpointId: after,
      });
      setPinned(false);
      load(result.data as Timeline);
      setNotice("Set current snapshot as baseline.");
    });
  }

  function runUndoRedo(opts: { undo?: boolean; redo?: boolean; checkpointId?: string; label?: string }) {
    if (!timeline) return;
    const tag = opts.redo ? "redo" : "undo";
    void perform(tag, async () => {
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

  function runVerifyUi() {
    if (!timeline || !url) return;
    void perform("verify", async () => {
      const res = (await bridge.callTool("vcr_verify_ui", {
        workspacePath: timeline.workspacePath,
        url,
        viewports: ["desktop", "mobile"],
      })) as { structuredContent?: VerifyReport; content?: Array<{ text?: string }> };
      const report =
        res?.structuredContent ??
        (res?.content?.[0]?.text ? (JSON.parse(res.content[0].text) as VerifyReport) : undefined);
      if (report) {
        setVerifyReport(report);
        setShowVerify(true);
        setNotice(report.summary);
      }
    });
  }

  function runExportPrCard(publish = true) {
    if (!timeline) return;
    void perform("prcard", async () => {
      let res: any;
      try {
        res = await bridge.callTool("vcr_export_pr_card", {
          workspacePath: timeline.workspacePath,
          beforeCheckpointId: before || undefined,
          afterCheckpointId: after || undefined,
          publish,
        });
      } catch {
        // Fallback to local export if offline or cloud unavailable
        res = await bridge.callTool("vcr_export_pr_card", {
          workspacePath: timeline.workspacePath,
          beforeCheckpointId: before || undefined,
          afterCheckpointId: after || undefined,
          publish: false,
        });
      }
      const card = (res?.structuredContent ??
        (res?.content?.[0]?.text ? JSON.parse(res.content[0].text) : undefined)) as PrCardResult | undefined;
      if (card) {
        setPrCard(card);
        if (card.liveUrl) {
          await navigator.clipboard?.writeText(card.liveUrl).catch(() => {});
          setNotice(`Live PR Card published & URL copied: ${card.liveUrl}`);
        } else {
          setNotice(`PR Card exported locally to ${card.htmlPath}`);
        }
      }
    });
  }

  function hitTest(clientX: number, clientY: number, imgEl: HTMLImageElement, size: { width: number; height: number }, preferBefore = false): ElementNode | undefined {
    const r = imgEl.getBoundingClientRect();
    if (!r.width || !r.height) return undefined;
    const x = ((clientX - r.left) * size.width) / r.width;
    const y = ((clientY - r.top) * size.height) / r.height;
    const pickSmallest = (list?: ElementNode[]) =>
      list
        ?.filter(({ bounds: b }) => x >= b.x && y >= b.y && x < b.x + b.width && y < b.y + b.height)
        .sort((a, b) => a.bounds.width * a.bounds.height - b.bounds.width * b.bounds.height)[0];

    if (preferBefore) {
      return pickSmallest(pair?.afterElements) ?? pickSmallest(pair?.beforeElements);
    }
    return pickSmallest(pair?.afterElements);
  }

  function handleElementPick(hit: ElementNode | undefined, addToSelection: boolean) {
    if (!hit) {
      setNotice("No element recorded at this spot.");
      return;
    }
    setNotice("");
    const k = elementKey(hit);
    const matchedChange = pair?.changes.find((c) => c.afterNodeId === hit.nodeId);
    setActive(matchedChange);

    setTargets((prev) => {
      const existingIdx = prev.findIndex((t) => t.key === k);
      if (addToSelection) {
        if (existingIdx >= 0) {
          return prev.filter((_, idx) => idx !== existingIdx);
        }
        if (prev.length >= MAX_TARGETS) {
          setNotice(`Maximum ${MAX_TARGETS} targets reached.`);
          return prev;
        }
        const next = [...prev, { key: k, element: hit, scope: "selected_instance" as EditScope, change: matchedChange }];
        setFocusedIdx(next.length - 1);
        return next;
      }
      if (existingIdx >= 0 && prev.length === 1) {
        return [];
      }
      setFocusedIdx(0);
      return [{ key: k, element: hit, scope: prev[0]?.scope ?? "selected_instance", change: matchedChange }];
    });
  }

  function removeTarget(idx: number) {
    setTargets((prev) => prev.filter((_, i) => i !== idx));
  }

  function updateTargetScope(idx: number, nextScope: EditScope) {
    setTargets((prev) => prev.map((t, i) => (i === idx ? { ...t, scope: nextScope } : t)));
  }

  function choose(change: ChangeItem) {
    setActive(change);
    if (layout === "Split" && rightEntry?.viewport && change.afterBounds)
      setSplit(Math.max(0, (change.afterBounds.x * 100) / rightEntry.viewport.width - 3));
    if (raw) setMode("After");
    setNotice("");
    const el = pair?.afterElements?.find((item) => item.nodeId === change.afterNodeId);
    if (el) {
      const k = elementKey(el);
      setTargets((prev) => {
        if (multiMode) {
          const exists = prev.findIndex((t) => t.key === k);
          if (exists >= 0) {
            setFocusedIdx(exists);
            return prev;
          }
          const next = [...prev.slice(0, MAX_TARGETS - 1), { key: k, element: el, scope: "selected_instance" as EditScope, change }];
          setFocusedIdx(next.length - 1);
          return next;
        }
        setFocusedIdx(0);
        return [{ key: k, element: el, scope: "selected_instance", change }];
      });
    }
    lock.current = true;
    for (const [paneEl, rect] of [
      [left.current, change.beforeBounds],
      [right.current, change.afterBounds],
    ] as const) {
      if (!paneEl || !rect) continue;
      const img = paneEl.querySelector("img");
      if (!img?.naturalWidth) continue;
      const scale = img.width / img.naturalWidth;
      (layout === "Split" ? stage.current : paneEl)?.scrollTo(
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
      if (restoreDialog.current?.open || e.defaultPrevented) return;
      if (e.ctrlKey || e.metaKey || e.altKey || /INPUT|TEXTAREA|SELECT/.test((e.target as HTMLElement)?.tagName)) return;
      if (e.key === "Escape") {
        if (showProjects) setShowProjects(false);
        else if (showVerify) setShowVerify(false);
        else if (showCodeDiff) setShowCodeDiff(false);
        else if (targets.length) {
          setTargets([]);
          setActive(undefined);
          setMultiMode(false);
        }
      }
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [showProjects, showVerify, showCodeDiff, targets.length]);

  function pane(isRight: boolean) {
    const entry = isRight ? rightEntry : leftEntry;
    const src = isRight ? (raw ? pair?.raw : pair?.after) : pair?.before;
    const size = entry?.viewport;
    const allowInspect = !raw && (isRight || layout === "Split");
    const showPins = isRight || layout === "Split";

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
                className={allowInspect ? "inspectable" : undefined}
                alt={isRight ? (raw ? "Pixel differences" : "After capture") : "Before capture"}
                src={src}
                onMouseMove={(e) => {
                  if (!size || !allowInspect) return;
                  const hit = hitTest(e.clientX, e.clientY, e.currentTarget, size, !isRight);
                  setHovered((prev) => (prev?.nodeId === hit?.nodeId ? prev : hit));
                }}
                onMouseLeave={() => setHovered(undefined)}
                onClick={(e) => {
                  if (!size || raw) return;
                  if (!isRight && layout !== "Split") return;
                  const hit = hitTest(e.clientX, e.clientY, e.currentTarget, size, !isRight);
                  const addMode = multiMode || e.shiftKey || e.ctrlKey || e.metaKey;
                  handleElementPick(hit, addMode);
                }}
              />
              {hovered && allowInspect && size && !targets.some((t) => elementKey(t.element) === elementKey(hovered)) && (
                <div
                  className="hover-box"
                  style={{
                    left: (hovered.bounds.x * 100) / size.width + "%",
                    top: (hovered.bounds.y * 100) / size.height + "%",
                    width: (hovered.bounds.width * 100) / size.width + "%",
                    height: (hovered.bounds.height * 100) / size.height + "%",
                  }}
                >
                  <span className="hover-tip">
                    {hovered.domId ? `#${hovered.domId}` : hovered.tag}
                  </span>
                </div>
              )}
              {showPins && size && targets.map((t, idx) => (
                <div
                  key={t.key}
                  className={idx === focusedIdx ? "target-box focused" : "target-box"}
                  style={{
                    left: (t.element.bounds.x * 100) / size.width + "%",
                    top: (t.element.bounds.y * 100) / size.height + "%",
                    width: (t.element.bounds.width * 100) / size.width + "%",
                    height: (t.element.bounds.height * 100) / size.height + "%",
                  }}
                >
                  <span className="target-pin">{idx + 1}</span>
                </div>
              ))}
              {!isRight && layout === "Side by side" && active?.beforeBounds && size && (
                <div
                  className="target-box"
                  style={{
                    left: (active.beforeBounds.x * 100) / size.width + "%",
                    top: (active.beforeBounds.y * 100) / size.height + "%",
                    width: (active.beforeBounds.width * 100) / size.width + "%",
                    height: (active.beforeBounds.height * 100) / size.height + "%",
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
  const historyRestoreTarget =
    pinned && rightEntry && rightEntry.id !== liveId
      ? rightEntry
      : pinned && leftEntry && leftEntry.id !== liveId
        ? leftEntry
        : undefined;

  return (
    <main>
      <header>
        <div className="brand-group">
          <button
            className="project-btn"
            disabled={!connected}
            title={timeline?.workspacePath || "Switch project"}
            onClick={() => {
              setShowProjects((v) => !v);
              setShowSettings(false);
            }}
          >
            <span className="am-mark" aria-hidden="true" />
            {project && <b className="wordmark">AMirror</b>}
            <strong>{project || "AMirror"}</strong>
            <span className="chev">▾</span>
          </button>

          {ready && !external && (
            <button
              className={monitoring ? "pill live" : "pill"}
              disabled={!connected || (!url && !monitoring) || busyAction === "capture" || busyAction === "watch"}
              title={monitoring ? "Auto-watching live edits — click to pause" : "Paused — click to resume watching"}
              onClick={() => action(monitoring ? "vcr_pause" : "vcr_capture", !monitoring)}
            >
              {busyAction === "capture" || timeline?.monitoring?.busy
                ? "Capturing…"
                : monitoring
                  ? "Watching"
                  : "Paused"}
            </button>
          )}
        </div>

        <div className="actions">
          {ready && !external && (
            <>
              <details className="more" onBlur={e=>{if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open=false;}}
                onKeyDown={e=>{if(e.key==="Escape"){e.preventDefault();e.currentTarget.open=false;e.currentTarget.querySelector("summary")?.focus();}}}>
                <summary aria-label="More tools" title="More tools">•••</summary>
                <div className="tool-menu" onClick={e=>{if((e.target as HTMLElement).closest("button")) e.currentTarget.closest("details")!.open=false;}}>
              <button
                className={verifyReport ? (verifyReport.passed ? "tool-btn ok" : "tool-btn warn") : "tool-btn"}
                disabled={!connected || !url || busyAction === "verify"}
                title="Verify UI health across desktop & mobile (console, network, overflow, media)"
                onClick={() => (verifyReport && !showVerify ? setShowVerify(true) : runVerifyUi())}
              >
                {busyAction === "verify"
                  ? "Verifying…"
                  : verifyReport
                    ? `${verifyReport.score}${verifyReport.passed ? "✓" : "!"}`
                    : "Verify"}
              </button>

              {!!entries.length && (
                <button
                  className="tool-btn"
                  disabled={!connected || busyAction === "prcard"}
                  title="Export & publish interactive Visual PR Evidence Card"
                  onClick={() => runExportPrCard(true)}
                >
                  {busyAction === "prcard" ? "Exporting…" : "PR Card"}
                </button>
              )}

              <button
                className="primary"
                disabled={!connected || busyAction === "workbench"}
                title="Open full-window Live Split Workbench with shadow sandbox"
                onClick={() =>
                  void perform("workbench", async () => {
                    const res = (await bridge.callTool("vcr_open_live_viewer", {
                      workspacePath: workspace.trim(),
                      ...(url ? { liveUrl: new URL(url).origin, sourceMode: true } : {}),
                      openBrowser: true,
                    })) as { structuredContent?: { url?: string; liveBridgeNote?: string } };
                    setNotice(res?.structuredContent?.liveBridgeNote || "Live workbench opened in your browser.");
                  })
                }
              >
                {busyAction === "workbench" ? "Opening…" : "Workbench ↗"}
              </button>

              <button
                className={showSettings ? "icon-btn active-btn" : "icon-btn"}
                aria-label="Settings"
                aria-expanded={!!setupOpen}
                title="Project, URL & automation settings"
                onClick={() => {
                  setShowSettings((v) => !v);
                  setShowProjects(false);
                }}
              >
                Settings
              </button>
                </div>
              </details>
            </>
          )}
          {external && (
            <button
              className="tool-btn"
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

      {showProjects && !external && (
        <div className="drawer compact-drawer">
          <div className="drawer-head">
            <small>Switch project</small>
            <button className="ghost" onClick={() => setShowProjects(false)}>✕</button>
          </div>
          {!!timeline?.recentProjects?.length && (
            <div className="project-chips">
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
          )}
          <div className="row">
            <input
              aria-label="Workspace"
              placeholder="Open folder path…"
              value={workspace}
              onChange={(e) => setWorkspace(e.target.value)}
            />
            <button disabled={!workspace.trim()} onClick={() => selectProject(workspace.trim())}>
              Open
            </button>
          </div>
        </div>
      )}

      {setupOpen && (
        <div className="drawer setup">
          <h2>{ready ? "Capture settings" : "Connect a project"}</h2>
          {!showProjects && !!timeline?.recentProjects?.length && (
            <div className="recent-projects">
              <small>Recent projects</small>
              <div className="project-chips">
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
              <button className="primary" disabled={!url || busyAction === "capture"} onClick={() => action("vcr_capture", true)}>
                Capture &amp; monitor
              </button>
              {url && (
                <button
                  className="ghost"
                  onClick={() => void bridge.openExternalLink(url)}
                  title="Open dev URL in browser"
                >
                  Open in browser
                </button>
              )}
            </div>
          )}
          <div className="row pref-row">
            <label className="toggle-check">
              <input type="checkbox" checked={autoAttach} onChange={(e) => setAutoAttach(e.target.checked)} />
              <span>Auto-attach clicked targets to chat</span>
            </label>
          </div>
        </div>
      )}

      {showVerify && verifyReport && (
        <div className="drawer verify-drawer">
          <div className="drawer-head">
            <strong className={verifyReport.passed ? "ok-text" : "warn-text"}>{verifyReport.summary}</strong>
            <div className="row" style={{ gap: 6 }}>
              <button className="ghost" disabled={busyAction === "verify"} onClick={runVerifyUi}>
                Re-run
              </button>
              <button className="ghost" onClick={() => setShowVerify(false)}>✕</button>
            </div>
          </div>
          {verifyReport.issues.length > 0 ? (
            <div className="verify-list">
              {verifyReport.issues.map((iss, idx) => (
                <div key={idx} className={"verify-item " + iss.severity}>
                  <span className="v-badge">{iss.viewport} · {iss.category}</span>
                  <span>{iss.message}{iss.selector ? ` (${iss.selector})` : ""}</span>
                </div>
              ))}
            </div>
          ) : (
            <small className="muted">Zero console errors, failed requests, horizontal overflow, or broken media.</small>
          )}
        </div>
      )}

      {prCard && (
        <div className="drawer pr-drawer">
          <div className="drawer-head">
            <strong>Visual PR Evidence Card ready</strong>
            <div className="row" style={{ gap: 6 }}>
              {prCard.liveUrl && (
                <button
                  className="primary"
                  onClick={() => {
                    void navigator.clipboard?.writeText(prCard.liveUrl!).catch(() => {});
                    setNotice("Copied live PR Card URL.");
                  }}
                >
                  Copy live link
                </button>
              )}
              <button
                onClick={() => {
                  void navigator.clipboard?.writeText(prCard.markdown).catch(() => {});
                  setNotice("Copied GitHub PR Markdown.");
                }}
              >
                Copy PR Markdown
              </button>
              {prCard.liveUrl && (
                <button className="ghost" onClick={() => void bridge.openExternalLink(prCard.liveUrl!)}>
                  Open ↗
                </button>
              )}
              <button className="ghost" onClick={() => setPrCard(undefined)}>✕</button>
            </div>
          </div>
          <small className="muted">{prCard.liveUrl || prCard.htmlPath}</small>
        </div>
      )}

      {refreshError && <p role="alert">{refreshError}</p>}
      {timeline?.monitoring?.error && <p role="alert">{timeline.monitoring.error}</p>}

      {ready &&
        (!entries.length ? (
          <div className="empty">
            <span className="am-mark" aria-hidden="true" /><h2>Capture your first snapshot</h2>
            <small>
              {url
                ? `Detected ${url} — click Capture & monitor above to begin.`
                : "Start your local dev server and enter its URL above."}
            </small>
          </div>
        ) : (
          <>
            <div className="view-bar">
              <div className="row" style={{ gap: 6 }}>
                <button
                  className={showHistory || pinned ? "chip-btn active-btn" : "chip-btn"}
                  aria-expanded={showHistory}
                  title="Compare or browse snapshot history"
                  onClick={() => setShowHistory((v) => !v)}
                >
                  {hasDiff && leftEntry && rightEntry
                    ? `#${leftEntry.seq} → #${rightEntry.seq}`
                    : rightEntry
                      ? `#${rightEntry.seq} · Live`
                      : "History"}
                  <span className="chev">▾</span>
                </button>
                {hasDiff && !external && !pair?.kept && (
                  <button
                    className="ghost"
                    disabled={busyAction === "keep"}
                    title="Accept current appearance as the new baseline"
                    onClick={keepBaseline}
                  >
                    ✓ Keep
                  </button>
                )}
                {comparing && <span className="sync-dot" title="Updating comparison…" />}
              </div>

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

              <div className="row" style={{ gap: 4 }}>
                {!external && url && (
                  <div className="vp-switch" role="group" aria-label="Quick viewport">
                    {(
                      [
                        ["desktop", "Desk"],
                        ["mobile", "Mob"],
                      ] as const
                    ).map(([vp, label]) => (
                      <button
                        key={vp}
                        aria-pressed={viewport === vp}
                        disabled={busyAction === "capture"}
                        title={`Capture ${vp} viewport`}
                        onClick={() => action("vcr_capture", monitoring, vp)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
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
                          : showHistory ? "max(240px, calc((100dvh - 395px) * " + width / height + "))"
                          : "min(" + Math.max(width, 640) + "px, max(640px, calc((100dvh - 180px) * " + width / height + ")))",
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

            {showHistory && (
              <div className="drawer history-bar">
                <SnapshotStrip key={root} entries={entries} before={before} after={after} fetchImages={fetchImages}
                  select={(id,side)=>{ setPinned(true); (side==="Before"?setBefore:setAfter)(id); }} />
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
                        {historyLabel(c, liveId, timeline?.keptCheckpointId)}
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
                        {historyLabel(c, liveId, timeline?.keptCheckpointId)}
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
                  <button disabled={!url || busyAction === "capture"} onClick={() => action("vcr_capture")}>
                    Capture
                  </button>
                )}
              </div>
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

            {/* Single Unified Bottom Dock: adapts cleanly between Diff Summary and Multi-Target Tray */}
            {!external && (
              <section className={targets.length ? "dock dock-targets" : "dock"} aria-label={targets.length ? "Selected targets" : "Change controls"}>
                {targets.length > 0 ? (
                  <>
                    <div className="target-chips">
                      {targets.map((t, idx) => (
                        <div
                          key={t.key}
                          className={idx === focusedIdx ? "t-chip active" : "t-chip"}
                          title={t.element.selector}
                          onClick={() => setFocusedIdx(idx)}
                        >
                          <span className="t-num">{idx + 1}</span>
                          <button className="t-label" aria-pressed={idx===focusedIdx} onClick={()=>setFocusedIdx(idx)}>{targetLabel(t.element)}</button>
                          <button
                            className="t-rm"
                            aria-label={`Remove target ${idx + 1}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              removeTarget(idx);
                            }}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                      <button
                        className={multiMode ? "chip-add active-btn" : "chip-add"}
                        aria-pressed={multiMode}
                        title="Toggle multi-select mode (or hold Shift while clicking)"
                        onClick={() => setMultiMode((v) => !v)}
                      >
                        {multiMode ? "✓ Adding…" : "+ Multi"}
                      </button>
                    </div>

                    <div className="dock-controls">
                      <button className="ghost" aria-expanded={details} onClick={()=>setDetails(!details)}>Details {details?"⌃":"⌄"}</button>
                      {focusedTarget && (
                        <select
                          aria-label="Scope"
                          value={focusedTarget.scope}
                          onChange={(e) => updateTargetScope(focusedIdx, e.target.value as EditScope)}
                        >
                          <option value="selected_instance">This element</option>
                          <option value="section">Section</option>
                          <option value="component">Component</option>
                          <option value="global_style">Global style</option>
                        </select>
                      )}

                      {bridge.canUpdateModelContext && (
                        autoAttach ? (
                          <button
                            className={isSynced ? "sync-pill ok" : "sync-pill"}
                            title="Targets auto-sync to chat on click — click to re-sync now"
                            onClick={() => void syncTargetsToChat(targets, true)}
                          >
                            {isSynced
                              ? `✓ Attached (${targets.length})`
                              : syncState === "fallback"
                                ? `Attach (${targets.length})`
                                : "Syncing…"}
                          </button>
                        ) : (
                          <button className="primary" onClick={() => void syncTargetsToChat(targets, true)}>
                            Attach {targets.length > 1 ? `${targets.length} targets` : "to chat"}
                          </button>
                        )
                      )}

                      {(syncState === "fallback" || !bridge.canUpdateModelContext) && pair && timeline && (
                        <button
                          className="ghost"
                          onClick={async () => {
                            const {text} = buildContextPayload(timeline.workspacePath, rightEntry?.url, targets);
                            try { await navigator.clipboard.writeText(text); setNotice("Copied selection for chat."); }
                            catch { setNotice("Copy into chat: " + text); }
                          }}
                        >
                          Copy
                        </button>
                      )}

                      {canUndo && (
                        <button
                          className="danger"
                          disabled={busyAction === "undo"}
                          onClick={() => runUndoRedo({ undo: true })}
                          title="Undo the last change on disk"
                        >
                          ↩ Undo
                        </button>
                      )}

                      <button
                        className="icon-btn"
                        aria-label="Clear selection"
                        title="Clear all targets (Esc)"
                        onClick={() => {
                          setTargets([]);
                          setActive(undefined);
                          setMultiMode(false);
                        }}
                      >
                        ✕
                      </button>
                    </div>
                    {details && focusedTarget && <ElementDetails element={focusedTarget.element}/>}
                  </>
                ) : (
                  <>
                    <div className="dock-summary">
                      {fileDiffs.length > 0 ? (
                        <>
                          <strong className="diff-files">{fileDiffs.map((f) => f.file).slice(0, 2).join(", ")}</strong>
                          <span className="counts">
                            <em className="add">+{totalAdded}</em> <em className="del">-{totalRemoved}</em>
                          </span>
                          <button className="ghost" aria-expanded={showCodeDiff} onClick={() => setShowCodeDiff((v) => !v)}>
                            {showCodeDiff ? "Hide diff" : "Code diff"}
                          </button>
                        </>
                      ) : timeline?.justUndone ? (
                        <span className="muted">Undone — restored previous version</span>
                      ) : (
                        <span className="muted">Click preview to target · Shift+click for multi-target</span>
                      )}

                      {hasDiff && !!pair?.changes.length && (
                        <button className="ghost" aria-expanded={showChanges} onClick={() => setShowChanges((v) => !v)}>
                          {pair.changes.length} {pair.changes.length === 1 ? "change" : "changes"}
                        </button>
                      )}
                    </div>

                    <div className="dock-controls">
                      <button
                        className={multiMode ? "chip-add active-btn" : "chip-add"}
                        aria-pressed={multiMode}
                        title="Multi-select multiple elements to attach together"
                        onClick={() => setMultiMode((v) => !v)}
                      >
                        + Multi
                      </button>
                      {canRedo && (
                        <button disabled={busyAction === "redo"} onClick={() => runUndoRedo({ redo: true })} title="Bring back the change you just undid">
                          ↪ Redo
                        </button>
                      )}
                      {canUndo && (
                        <button className="danger" disabled={busyAction === "undo"} onClick={() => runUndoRedo({ undo: true })} title="Undo the last change on disk">
                          ↩ Undo
                        </button>
                      )}
                      {pinned && historyRestoreTarget && (
                        historyRestoreTarget.hasSource ? (
                          <button
                            className="danger"
                            disabled={busyAction === "undo"}
                            onClick={() => { setRestoreTarget(historyRestoreTarget); restoreDialog.current?.showModal(); }}
                          >
                            ↩ Restore #{historyRestoreTarget.seq}
                          </button>
                        ) : (
                          <span className="muted">#{historyRestoreTarget.seq} is image-only</span>
                        )
                      )}
                    </div>
                  </>
                )}
              </section>
            )}
          </>
        ))}

      <dialog ref={restoreDialog} aria-labelledby="restore-title">
        <h2 id="restore-title">Restore snapshot #{restoreTarget?.seq}?</h2>
        <p>This will replace project files with the saved version. Review the comparison before restoring.</p>
        <div className="row">
          <button onClick={()=>restoreDialog.current?.close()}>Cancel</button>
          <button className="danger" disabled={!restoreTarget?.hasSource} onClick={()=>{
            restoreDialog.current?.close();
            if(restoreTarget) runUndoRedo({checkpointId:restoreTarget.id,label:"#"+restoreTarget.seq});
          }}>Restore files</button>
        </div>
      </dialog>
      {error && <p role="alert">{error}</p>}
      {notice && (
        <p role="status" aria-live="polite" className="notice">
          <span>{notice}</span>
          <button className="ghost" aria-label="Dismiss" onClick={() => setNotice("")}>✕</button>
        </p>
      )}
    </main>
  );
}
