import crypto from "node:crypto";
import type {
  CheckpointCause,
  CheckpointRecord,
  ElementNode,
  EvidenceMetadata,
  PrivacyRule,
  Rect,
} from "@vcr/contracts";
import {
  DurableHistoryStore,
  StoreDiskFullError,
  snapshotWorkspaceToStore,
} from "@vcr/store";
import type { Page } from "playwright";
import type { PNG } from "pngjs";
import {
  compareDecodedPngTiles,
  comparePngTiles,
  decodePng,
  evaluatePrivacyExclusions,
  redactPngAndMakeThumbnail,
} from "./imaging.js";

export interface CaptureOptions {
  projectId: string;
  appId: string;
  sessionId: string;
  workspaceRoot?: string;
  cause: CheckpointCause;
  privacyRules?: PrivacyRule[];
  stabilityIntervalMs?: number;
  maxStabilitySamples?: number;
  reuseSourceManifestHash?: string;
  isScan?: boolean;
  fullPageStitched?: boolean;
  skipIfUnchangedFrom?: CheckpointRecord;
}

export interface CaptureOutcome {
  checkpoint: CheckpointRecord;
  latencyMs: number;
  withheld?: boolean;
}

/**
 * Captures an offline source-only baseline BEFORE the first edit when the app server is stopped.
 * Never blocks coding waiting for app startup.
 */
export function captureOfflineBaseline(
  store: DurableHistoryStore,
  options: {
    projectId: string;
    appId: string;
    sessionId: string;
    workspaceRoot: string;
    privacyRules?: PrivacyRule[];
    cause?: CheckpointCause;
  },
): CheckpointRecord {
  const snap = snapshotWorkspaceToStore(store, options.workspaceRoot, options.privacyRules ?? []);
  const warnings = [
    ...snap.warnings,
    "App server was offline during baseline capture: Source saved · Preview unavailable until reconstructed.",
    "Unsaved editor buffers are not included in disk snapshots.",
    ...snap.skippedFiles.map((s) => `Skipped ${s.relPath}: ${s.reason} (${s.replayImpact})`),
  ];

  const checkpoint: CheckpointRecord = {
    checkpointId: `chk_${crypto.randomBytes(6).toString("hex")}`,
    seq: store.nextCheckpointSeq(options.projectId),
    projectId: options.projectId,
    appId: options.appId,
    sessionId: options.sessionId,
    timestamp: new Date().toISOString(),
    origin: "observed",
    completeness: "source_only",
    cause: options.cause ?? "code_edit",
    sourceManifestHash: snap.sourceManifestHash,
    dependencyManifestHash: snap.dependencyManifestHash,
    buildOutputManifestHash: snap.buildOutputManifestHash,
    warnings,
  };

  return store.saveCheckpoint(checkpoint, snap.replayMeta);
}

/**
 * Captures a stable visual checkpoint from a live Playwright Page, correlating DOM element maps,
 * viewport/scale/scroll/route metadata, moving-region isolation, and pre-persistence redaction.
 */
export async function captureStablePageCheckpoint(
  store: DurableHistoryStore,
  page: Page,
  options: CaptureOptions,
): Promise<CaptureOutcome> {
  const startMs = Date.now();
  const stabilityMs = options.stabilityIntervalMs ?? 100;
  const maxSamples = options.maxStabilitySamples ?? 4;
  const rules = options.privacyRules ?? store.listPrivacyRules(options.projectId);
  const warnings: string[] = [];

  // 1. Sample frames to verify stability & detect continuously moving tiles (e.g. clock/animation)
  const selectorRules = rules.filter((r) => r.enabled && r.kind === "selector");
  const excludedSelectors = selectorRules.map((r) => r.pattern);
  const movingTileKeys = new Map<string, { rect: Rect; count: number }>();

  const beforeLayout = await extractPageDomSnapshot(page, excludedSelectors);
  let lastBuf = await page.screenshot({ type: "png" });
  let lastImg: PNG | null = null;

  for (let i = 1; i < maxSamples; i++) {
    await new Promise((r) => setTimeout(r, stabilityMs));
    const nextBuf = await page.screenshot({ type: "png" });
    if (lastBuf.equals(nextBuf)) {
      // Consecutive frames matched byte-for-byte without decoding!
      lastBuf = nextBuf;
      break;
    }
    const prevImg = lastImg ?? decodePng(lastBuf);
    const nextImg = decodePng(nextBuf);
    const tileDiff = compareDecodedPngTiles(prevImg, nextImg, 64);
    lastBuf = nextBuf;
    lastImg = nextImg;

    if (tileDiff.changedTiles.length === 0) {
      // Consecutive frames matched cleanly!
      break;
    }
    for (const t of tileDiff.changedTiles) {
      const key = `${t.x},${t.y}`;
      const prev = movingTileKeys.get(key);
      movingTileKeys.set(key, { rect: t, count: (prev?.count ?? 0) + 1 });
    }
    // If the exact same localized tiles kept moving across >=2 intervals while the rest of the screen stayed stable,
    // accept this frame as settled with movingRegions annotated.
    if (i >= 2 && tileDiff.changedTiles.length <= Math.max(4, Math.floor(tileDiff.totalTiles * 0.15))) {
      break;
    }
  }

  const movingRegions: Rect[] = Array.from(movingTileKeys.values())
    .filter((v) => v.count >= 2)
    .map((v) => v.rect);

  // 2. Correlate DOM element map with the already-stable screenshot (avoids an extra redundant screenshot)
  const afterLayout = await extractPageDomSnapshot(page, excludedSelectors);

  let layoutDrifted =
    beforeLayout.route !== afterLayout.route ||
    beforeLayout.scroll.y !== afterLayout.scroll.y ||
    Math.abs(beforeLayout.elements.length - afterLayout.elements.length) > 5;

  let finalShot = lastBuf;
  let finalDecodedImg: PNG | undefined = lastImg ?? undefined;
  let finalLayout = afterLayout;
  if (layoutDrifted) {
    // One retry for transient mid-capture layout drift
    await new Promise((r) => setTimeout(r, 60));
    const retryBefore = await extractPageDomSnapshot(page, excludedSelectors);
    finalShot = await page.screenshot({ type: "png" });
    finalDecodedImg = undefined;
    const retryAfter = await extractPageDomSnapshot(page, excludedSelectors);
    layoutDrifted =
      retryBefore.route !== retryAfter.route ||
      retryBefore.scroll.y !== retryAfter.scroll.y;
    finalLayout = retryAfter;
    if (layoutDrifted) {
      warnings.push("Layout drifted during screenshot capture; element coordinates may be partial.");
    }
  }

  // 3. Evaluate privacy exclusions directly against live DOM selectors BEFORE persistence
  const matchedSelectorRects: Rect[] = [];
  let exclusionFailure = false;
  for (const sr of selectorRules) {
    try {
      const rects = await page.evaluate((sel) => {
        return Array.from(document.querySelectorAll(sel)).map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        });
      }, sr.pattern);
      matchedSelectorRects.push(...rects);
    } catch {
      exclusionFailure = true;
      warnings.push(`Privacy rule "${sr.pattern}" could not be evaluated reliably; capture withheld.`);
    }
  }

  const privacyEval = evaluatePrivacyExclusions(
    finalLayout.route,
    finalLayout.elements,
    rules,
    matchedSelectorRects,
  );

  if (privacyEval.withholdEntirePage || exclusionFailure) {
    const withheldCheckpoint: CheckpointRecord = {
      checkpointId: `chk_${crypto.randomBytes(6).toString("hex")}`,
      seq: store.nextCheckpointSeq(options.projectId),
      projectId: options.projectId,
      appId: options.appId,
      sessionId: options.sessionId,
      timestamp: new Date().toISOString(),
      origin: "observed",
      completeness: "partial",
      cause: options.cause,
      warnings: [
        ...warnings,
        privacyEval.withholdEntirePage
          ? `Page ${finalLayout.route} excluded by privacy rule; visual capture withheld.`
          : "Visual capture withheld because a privacy exclusion rule could not be verified.",
      ],
    };
    return {
      checkpoint: store.saveCheckpoint(withheldCheckpoint),
      latencyMs: Date.now() - startMs,
      withheld: true,
    };
  }

  // 4. Redact PNG + create redacted thumbnail BEFORE writing to CAS
  const { redactedPng, thumbnailPng } = redactPngAndMakeThumbnail(
    finalShot,
    privacyEval.redactRects,
    finalLayout.deviceScaleFactor,
    finalDecodedImg,
  );

  let stitchedScreenshotHash: string | undefined;
  if (options.fullPageStitched && !layoutDrifted) {
    const fullBuf = await page.screenshot({ type: "png", fullPage: true });
    // Compute full-page absolute rects (adding scrollY) for full-page redaction
    const fullRects = privacyEval.redactRects.map((r) => ({
      ...r,
      y: r.y + finalLayout.scroll.y,
    }));
    const { redactedPng: redactedFull } = redactPngAndMakeThumbnail(
      fullBuf,
      fullRects,
      finalLayout.deviceScaleFactor,
    );
    stitchedScreenshotHash = store.putBlob(redactedFull, "frames");
  }

  // 5. Snapshot workspace source or reuse unchanged source manifest on runtime-only events
  let sourceManifestHash = options.reuseSourceManifestHash;
  let dependencyManifestHash: string | undefined;
  let buildOutputManifestHash: string | undefined;
  let replayMeta: Record<string, unknown> | undefined;

  if (!sourceManifestHash && options.workspaceRoot) {
    const snap = snapshotWorkspaceToStore(store, options.workspaceRoot, rules);
    sourceManifestHash = snap.sourceManifestHash;
    dependencyManifestHash = snap.dependencyManifestHash;
    buildOutputManifestHash = snap.buildOutputManifestHash;
    replayMeta = snap.replayMeta;
    warnings.push(...snap.warnings);
  }

  const elementMapHash = store.putJsonBlob(
    {
      route: finalLayout.route,
      viewport: finalLayout.viewport,
      scroll: finalLayout.scroll,
      elements: privacyEval.filteredElements,
    },
    "metadata",
  );

  const previous = options.skipIfUnchangedFrom;
  if (
    previous?.screenshotHash &&
    previous.elementMapHash === elementMapHash &&
    previous.appId === options.appId &&
    previous.evidence?.url === finalLayout.url
  ) {
    const candidateShotHash = crypto.createHash("sha256").update(redactedPng).digest("hex");
    if (
      previous.screenshotHash === candidateShotHash ||
      comparePngTiles(store.cas.getBuffer(previous.screenshotHash), redactedPng).changedPixelRatio === 0
    ) {
      return { checkpoint: previous, latencyMs: Date.now() - startMs };
    }
  }
  const screenshotHash = store.putBlob(redactedPng, "frames");
  const thumbnailHash = store.putBlob(thumbnailPng, "frames");
  const evidence: EvidenceMetadata = {
    route: finalLayout.route,
    url: finalLayout.url,
    viewport: finalLayout.viewport,
    deviceScaleFactor: finalLayout.deviceScaleFactor,
    scroll: finalLayout.scroll,
    frameId: "main",
    capturedAt: new Date().toISOString(),
    sourceRevision: sourceManifestHash?.slice(0, 12),
    layoutDrifted,
    movingRegions,
    redactionsApplied: privacyEval.redactionsApplied,
  };

  const checkpoint: CheckpointRecord = {
    checkpointId: `chk_${crypto.randomBytes(6).toString("hex")}`,
    seq: store.nextCheckpointSeq(options.projectId),
    projectId: options.projectId,
    appId: options.appId,
    sessionId: options.sessionId,
    timestamp: evidence.capturedAt,
    origin: "observed",
    completeness: layoutDrifted ? "partial" : "captured",
    cause: options.cause,
    sourceManifestHash,
    dependencyManifestHash,
    buildOutputManifestHash,
    screenshotHash,
    thumbnailHash,
    stitchedScreenshotHash,
    elementMapHash,
    evidence,
    warnings,
  };

  store.saveCheckpoint(checkpoint, replayMeta);
  return { checkpoint, latencyMs: Date.now() - startMs };
}

export async function extractPageDomSnapshot(
  page: Page,
  excludedSelectors: string[] = [],
): Promise<{
  route: string;
  url: string;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  scroll: { x: number; y: number };
  elements: ElementNode[];
}> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await page.evaluate((exSelectors) => {
    function isExcluded(el: Element | null): boolean {
      if (!el) return false;
      for (const sel of exSelectors) {
        try {
          if (el.matches(sel) || el.closest(sel)) return true;
        } catch {
          // ignore invalid selector here; handled by privacy evaluator
        }
      }
      return false;
    }

    function safeText(el: Element | null, maxLen: number): string {
      if (!el || isExcluded(el)) return "";
      if (exSelectors.length === 0) {
        return (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, maxLen);
      }
      let hasExcludedDescendant = false;
      for (const sel of exSelectors) {
        try {
          if (el.querySelector(sel)) {
            hasExcludedDescendant = true;
            break;
          }
        } catch {
          // ignore
        }
      }
      if (!hasExcludedDescendant) {
        return (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, maxLen);
      }
      const clone = el.cloneNode(true) as Element;
      for (const sel of exSelectors) {
        try {
          clone.querySelectorAll(sel).forEach((n) => n.remove());
        } catch {
          // ignore
        }
      }
      return (clone.textContent || "").trim().replace(/\s+/g, " ").slice(0, maxLen);
    }

    function structuralSelector(el: Element): string {
      const path: string[] = [];
      for (let cur: Element | null = el; cur; cur = cur.parentElement) {
        let index = 1;
        for (let prev = cur.previousElementSibling; prev; prev = prev.previousElementSibling)
          if (prev.tagName === cur.tagName) index++;
        path.unshift(cur.tagName.toLowerCase() + ":nth-of-type(" + index + ")");
      }
      return path.join(" > ");
    }

    const nodes = Array.from(
      document.querySelectorAll(
        "[data-testid], button, a, input, select, h1, h2, h3, p, section, article, header, footer, nav, main, aside, [role='dialog']",
      ),
    ).filter((el) => !isExcluded(el));

    const seen = new Set<string>();
    const elements = nodes.slice(0, 250).map((el, idx) => {
      const r = el.getBoundingClientRect();
      const cs = window.getComputedStyle(el);
      const testId = el.getAttribute("data-testid") || undefined;
      const domId = el.id || undefined;
      const ancestorPath: string[] = [];
      let cur: Element | null = el.parentElement;
      while (cur && ancestorPath.length < 6) {
        const label =
          cur.getAttribute("data-testid") ||
          cur.id ||
          cur.tagName.toLowerCase();
        ancestorPath.unshift(label);
        cur = cur.parentElement;
      }
      const candidate = testId ? '[data-testid="' + CSS.escape(testId) + '"]' : domId ? "#" + CSS.escape(domId) : "";
      const selector = candidate && document.querySelectorAll(candidate).length === 1 ? candidate : structuralSelector(el);
      let nodeId = testId || domId || el.tagName.toLowerCase() + "-" + idx;
      while (seen.has(nodeId)) nodeId += "-" + idx;
      seen.add(nodeId);
      const prevSib = safeText(el.previousElementSibling, 40);
      const nextSib = safeText(el.nextElementSibling, 40);

      return {
        nodeId,
        tag: el.tagName.toLowerCase(),
        testId,
        domId,
        role: el.getAttribute("role") || undefined,
        ariaLabel: el.getAttribute("aria-label") || undefined,
        textSnippet: safeText(el, 140),
        ancestorPath,
        siblingContext: `${prevSib}|${nextSib}`,
        selector,
        bounds: {
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
        computedStyles: {
          color: cs.color,
          backgroundColor: cs.backgroundColor,
          border: cs.border,
          outline: cs.outline,
          fontSize: cs.fontSize,
          fontWeight: cs.fontWeight,
          display: cs.display,
          visibility: cs.visibility,
        },
      };
    });

    return {
      route: location.pathname,
      url: location.origin + location.pathname,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      deviceScaleFactor: window.devicePixelRatio || 1,
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      elements,
    };
  }, excludedSelectors);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt < 2 && /Execution context was destroyed|Cannot find context|navigation/i.test(msg)) {
        await page.waitForLoadState("domcontentloaded").catch(() => {});
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      throw err;
    }
  }
  throw new Error("Failed to extract DOM snapshot after navigation retries");
}

export interface QueuedCaptureJob {
  jobSeq: number;
  projectId: string;
  appId: string;
  sessionId: string;
  run: () => Promise<CheckpointRecord>;
}

export class RecorderError extends Error {
  constructor(
    message: string,
    readonly kind: "transient" | "auth_required" | "disk_full",
  ) {
    super(message);
    this.name = "RecorderError";
  }
}

/**
 * Bounded capture queue with sequence numbers, exponential backoff on transient failures,
 * immediate stop on action-required failures (auth expired / full disk), and explicit
 * recording_gap checkpoints on overload.
 */
export class BoundedCaptureQueue {
  private queue: QueuedCaptureJob[] = [];
  private running = false;
  private seq = 0;
  private droppedCount = 0;
  private dropWindowStart: string | null = null;
  readonly alerts: Array<{ timestamp: string; kind: string; message: string }> = [];
  maxQueueDepthObserved = 0;

  constructor(
    private readonly store: DurableHistoryStore,
    private readonly options: { maxDepth?: number; baseBackoffMs?: number; maxRetries?: number } = {},
  ) {}

  enqueue(job: Omit<QueuedCaptureJob, "jobSeq">): { accepted: boolean; jobSeq: number } {
    const maxDepth = this.options.maxDepth ?? 8;
    const jobSeq = ++this.seq;

    if (this.queue.length >= maxDepth) {
      this.droppedCount += 1;
      if (!this.dropWindowStart) this.dropWindowStart = new Date().toISOString();
      return { accepted: false, jobSeq };
    }

    this.queue.push({ ...job, jobSeq });
    if (this.queue.length > this.maxQueueDepthObserved) {
      this.maxQueueDepthObserved = this.queue.length;
    }
    return { accepted: true, jobSeq };
  }

  async drain(): Promise<{
    completed: CheckpointRecord[];
    gapRecord?: CheckpointRecord;
    alerts: Array<{ timestamp: string; kind: string; message: string }>;
  }> {
    if (this.running) return { completed: [], alerts: this.alerts };
    this.running = true;
    const completed: CheckpointRecord[] = [];
    const baseBackoff = this.options.baseBackoffMs ?? 50;
    const maxRetries = this.options.maxRetries ?? 3;
    let lastProjectId = "";
    let lastAppId = "";
    let lastSessionId = "";

    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!;
        lastProjectId = job.projectId;
        lastAppId = job.appId;
        lastSessionId = job.sessionId;

        let attempt = 0;
        while (attempt <= maxRetries) {
          try {
            const cp = await job.run();
            completed.push(cp);
            break;
          } catch (err: any) {
            if (err instanceof StoreDiskFullError || err?.kind === "disk_full") {
              this.alerts.push({
                timestamp: new Date().toISOString(),
                kind: "disk_full",
                message: `Recording stopped: disk full (${err.message}). Prior history preserved.`,
              });
              this.recordFailureCheckpoint(job, "failed", `Disk full: ${err.message}`);
              this.queue = []; // stop retrying until user frees disk space
              break;
            }
            if (err?.kind === "auth_required") {
              this.alerts.push({
                timestamp: new Date().toISOString(),
                kind: "auth_required",
                message: `Recording paused: authentication required (${err.message}).`,
              });
              this.recordFailureCheckpoint(job, "failed", `Auth expired: ${err.message}`);
              break; // do NOT retry auth failure blindly
            }

            attempt += 1;
            if (attempt > maxRetries) {
              this.alerts.push({
                timestamp: new Date().toISOString(),
                kind: "transient_exhausted",
                message: `Capture failed after ${maxRetries} retries: ${String(err)}`,
              });
              this.recordFailureCheckpoint(job, "failed", String(err));
              break;
            }
            await new Promise((r) => setTimeout(r, baseBackoff * Math.pow(2, attempt - 1)));
          }
        }
      }

      let gapRecord: CheckpointRecord | undefined;
      if (this.droppedCount > 0 && lastProjectId) {
        const gapFrom = this.dropWindowStart || new Date().toISOString();
        const gapTo = new Date().toISOString();
        gapRecord = this.store.saveCheckpoint({
          checkpointId: `gap_${crypto.randomBytes(6).toString("hex")}`,
          seq: this.store.nextCheckpointSeq(lastProjectId),
          projectId: lastProjectId,
          appId: lastAppId,
          sessionId: lastSessionId,
          timestamp: gapTo,
          origin: "observed",
          completeness: "recording_gap",
          cause: "unknown",
          warnings: [
            `Recorder overloaded: ${this.droppedCount} transitions dropped between ${gapFrom} and ${gapTo}.`,
          ],
          gapInterval: { from: gapFrom, to: gapTo, droppedCount: this.droppedCount },
        });
        this.droppedCount = 0;
        this.dropWindowStart = null;
      }

      return { completed, gapRecord, alerts: this.alerts };
    } finally {
      this.running = false;
    }
  }

  private recordFailureCheckpoint(
    job: QueuedCaptureJob,
    completeness: "failed" | "recording_gap",
    warning: string,
  ): void {
    try {
      this.store.saveCheckpoint({
        checkpointId: `fail_${crypto.randomBytes(6).toString("hex")}`,
        seq: this.store.nextCheckpointSeq(job.projectId),
        projectId: job.projectId,
        appId: job.appId,
        sessionId: job.sessionId,
        timestamp: new Date().toISOString(),
        origin: "observed",
        completeness,
        cause: "unknown",
        warnings: [warning],
      });
    } catch {
      // If disk is full, even recording the failure checkpoint may fail — keep alert in memory
    }
  }
}

export { comparePngTiles, evaluatePrivacyExclusions, redactPngAndMakeThumbnail } from "./imaging.js";
export {
  RESPONSIVE_PRESETS,
  reconstructOfflineBaseline,
  runSafeCoverageScan,
  type RouteCoverageEntry,
} from "./coverage.js";
