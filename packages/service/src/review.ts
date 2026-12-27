import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppRecord, CheckpointRecord, ElementNode, PrivacyRule } from "@vcr/contracts";
import { DurableHistoryStore, type FileManifestEntry, type SnapshotManifest } from "@vcr/store";
import {
  captureStablePageCheckpoint,
  extractPageDomSnapshot,
  RESPONSIVE_PRESETS,
} from "@vcr/recorder";
import { compareCheckpoints } from "@vcr/diff-engine";
import { chromium, type Browser, type Cookie } from "playwright";
import { discoverWorkspace, probeLiveDevUrl } from "./discovery.js";

interface PersistedWorkspacePref {
  workspacePath: string;
  url: string;
  viewport: string;
  paused?: boolean;
  keptCheckpointId?: string;
  updatedAt: string;
}

type Target = { workspacePath: string; url: string; viewport: string };
type Monitor = Target & {
  sessionId: string;
  running?: Promise<void>;
  queued?: boolean;
  error?: string;
  watcher?: fs.FSWatcher;
  timer?: NodeJS.Timeout;
};

export interface DiffLine {
  kind: "context" | "add" | "del";
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
}

export interface FileDiffSummary {
  file: string;
  status: "modified" | "added" | "removed";
  added: number;
  removed: number;
  hunks: DiffHunk[];
  truncated?: boolean;
}

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|css|scss|less|html?|vue|svelte|astro|json)$/i;
const SKIP_DIRS = new Set([
  ".git",
  ".vcr-tmp",
  "node_modules",
  "dist",
  "build",
  ".next",
  "out",
  "coverage",
  ".cache",
  "vendor",
]);
const SKIP_FILES =
  /(^|\/)(?:\.env(?:\.|$)|package-lock\.json$|pnpm-lock\.yaml$|yarn\.lock$|__vcr_live\.html$|.*\.(?:db|db-wal|db-shm|sqlite|sqlite3|pem|key|p12|pfx|jks)$)/i;

const SENSITIVE_QUERY_PARAM =
  /^(?:access_token|refresh_token|id_token|token|api_?key|secret|client_secret|password|passwd|pwd|auth|authorization|session|session_id|jwt|cookie|credential|private_key)$/i;

export function localUrl(input: unknown): URL {
  const url = new URL(String(input));
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password
  ) {
    throw new Error("Use a local HTTP/HTTPS development URL without credentials.");
  }
  for (const paramName of url.searchParams.keys()) {
    if (SENSITIVE_QUERY_PARAM.test(paramName)) {
      throw new Error(`Refusing URL containing sensitive query parameter "${paramName}".`);
    }
  }
  return url;
}

function rootOf(input: unknown) {
  if (typeof input !== "string" || !path.isAbsolute(input) || /^[\\/]{2}/.test(input))
    throw new Error("Provide an absolute local workspace path.");
  const root = fs.realpathSync(input);
  if (!fs.statSync(root).isDirectory() || root === path.parse(root).root)
    throw new Error("Choose a project directory.");
  return root;
}

function key(root: string) {
  return process.platform === "win32" ? root.toLowerCase() : root;
}

interface CachedFileStat {
  mtimeMs: number;
  size: number;
  hash: string;
}

function collectSourceFiles(
  root: string,
  prevCache?: Map<string, CachedFileStat>,
  hasBlob?: (hash: string) => boolean,
): Map<string, { buf?: Buffer; hash?: string; size: number; mtimeMs: number }> {
  const files = new Map<string, { buf?: Buffer; hash?: string; size: number; mtimeMs: number }>();
  let totalBytes = 0;
  function walk(dir: string, relBase: string, depth: number) {
    if (depth > 5 || totalBytes > 8_000_000) return;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (item.isSymbolicLink()) continue;
      const name = item.name;
      if (item.isDirectory()) {
        if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
        walk(path.join(dir, name), relBase ? `${relBase}/${name}` : name, depth + 1);
        continue;
      }
      if (!item.isFile() || !SOURCE_EXT.test(name)) continue;
      const rel = relBase ? `${relBase}/${name}` : name;
      if (SKIP_FILES.test(rel)) continue;
      const full = path.join(dir, name);
      try {
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink() || stat.size > 512_000 || stat.nlink !== 1) continue;
        const cached = prevCache?.get(rel);
        if (
          cached &&
          cached.mtimeMs === stat.mtimeMs &&
          cached.size === stat.size &&
          (!hasBlob || hasBlob(cached.hash))
        ) {
          totalBytes += stat.size;
          if (totalBytes > 8_000_000) return;
          files.set(rel, { hash: cached.hash, size: stat.size, mtimeMs: stat.mtimeMs });
          continue;
        }
        const buf = fs.readFileSync(full);
        if (buf.includes(0)) continue;
        totalBytes += buf.length;
        if (totalBytes > 8_000_000) return;
        files.set(rel, { buf, size: buf.length, mtimeMs: stat.mtimeMs });
      } catch {
        // skip transient/unreadable files
      }
    }
  }
  walk(root, "", 0);
  return files;
}

function computeFileDiff(file: string, oldText: string | null, newText: string | null): FileDiffSummary {
  const status: FileDiffSummary["status"] =
    oldText === null ? "added" : newText === null ? "removed" : "modified";
  const a = oldText === null ? [] : oldText.replaceAll("\r\n", "\n").split("\n");
  const b = newText === null ? [] : newText.replaceAll("\r\n", "\n").split("\n");

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const hunks: DiffHunk[] = [];
  let added = 0;
  let removed = 0;
  let truncated = false;

  // Compact LCS when the changed region is reasonably sized, otherwise direct replace hunk
  const ops: Array<{ kind: "context" | "add" | "del"; text: string; oldLine: number; newLine: number }> = [];
  if (midA.length * midB.length <= 160_000) {
    const m = midA.length;
    const n = midB.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * (n + 1) + j] =
          midA[i] === midB[j]
            ? dp[(i + 1) * (n + 1) + (j + 1)] + 1
            : Math.max(dp[(i + 1) * (n + 1) + j], dp[i * (n + 1) + (j + 1)]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: "context", text: midA[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i++;
        j++;
      } else if (dp[(i + 1) * (n + 1) + j] >= dp[i * (n + 1) + (j + 1)]) {
        ops.push({ kind: "del", text: midA[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        removed++;
        i++;
      } else {
        ops.push({ kind: "add", text: midB[j], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        added++;
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: "del", text: midA[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
      removed++;
      i++;
    }
    while (j < n) {
      ops.push({ kind: "add", text: midB[j], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
      added++;
      j++;
    }
  } else {
    for (let i = 0; i < midA.length; i++) {
      ops.push({ kind: "del", text: midA[i], oldLine: prefix + i + 1, newLine: prefix + 1 });
      removed++;
    }
    for (let j = 0; j < midB.length; j++) {
      ops.push({ kind: "add", text: midB[j], oldLine: prefix + midA.length + 1, newLine: prefix + j + 1 });
      added++;
    }
  }

  const contextLines = 2;
  const fullOps: Array<{ kind: "context" | "add" | "del"; text: string; oldLine: number; newLine: number }> = [];
  for (let k = Math.max(0, prefix - contextLines); k < prefix; k++) {
    fullOps.push({ kind: "context", text: a[k], oldLine: k + 1, newLine: k + 1 });
  }
  for (const op of ops) {
    fullOps.push(op);
  }
  for (let k = 0; k < Math.min(contextLines, suffix); k++) {
    const oldIdx = a.length - suffix + k;
    const newIdx = b.length - suffix + k;
    fullOps.push({ kind: "context", text: a[oldIdx], oldLine: oldIdx + 1, newLine: newIdx + 1 });
  }

  // Group changes into separate hunks with surrounding context instead of one giant truncated block
  const ranges: Array<{ start: number; end: number }> = [];
  for (let idx = 0; idx < fullOps.length; idx++) {
    if (fullOps[idx].kind === "context") continue;
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(fullOps.length - 1, idx + contextLines);
    const last = ranges.at(-1);
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const MAX_LINES = 140;
  let emitted = 0;
  for (const range of ranges) {
    if (emitted >= MAX_LINES) {
      truncated = true;
      break;
    }
    const sliceLen = range.end - range.start + 1;
    const take = Math.min(sliceLen, MAX_LINES - emitted);
    if (take < sliceLen) truncated = true;
    const slice = fullOps.slice(range.start, range.start + take);
    if (slice.length > 0) {
      hunks.push({
        oldStart: Math.max(1, slice[0].oldLine),
        newStart: Math.max(1, slice[0].newLine),
        lines: slice.map(({ kind, text }) => ({ kind, text })),
      });
      emitted += slice.length;
    }
  }
  return { file, status, added, removed, hunks, ...(truncated ? { truncated: true } : {}) };
}

export class DesktopReview {
  readonly store: DurableHistoryStore;
  private monitors = new Map<string, Monitor>();
  private jobs = new Set<Promise<unknown>>();
  private cookies = new Map<string, Cookie>();
  private blockedSessionOrigins = new Map<string, string>();
  private keptBaseline = new Map<string, string>();
  private undoStack = new Map<string, Array<{ manifestHash: string; checkpointId?: string; label: string }>>();
  private redoStack = new Map<string, Array<{ manifestHash: string; label: string }>>();
  private lastUndoCheckpoint = new Map<string, string>();
  private persistedPrefs = new Map<string, PersistedWorkspacePref>();
  private sourceStatCache = new Map<string, Map<string, CachedFileStat>>();
  private browserInstance: Browser | null = null;
  private browserLaunchPromise: Promise<Browser> | null = null;
  private browserIdleTimer: NodeJS.Timeout | null = null;
  private activeBrowserUsers = 0;
  private static readonly BROWSER_IDLE_TTL_MS = 180_000;

  constructor(private dir: string) {
    this.store = new DurableHistoryStore(dir);
    this.loadPersistedPrefs();
  }

  private async acquireBrowser(): Promise<Browser> {
    if (this.browserIdleTimer) {
      clearTimeout(this.browserIdleTimer);
      this.browserIdleTimer = null;
    }
    this.activeBrowserUsers += 1;
    try {
      if (this.browserInstance && this.browserInstance.isConnected()) {
        return this.browserInstance;
      }
      if (!this.browserLaunchPromise) {
        this.browserLaunchPromise = chromium
          .launch({ timeout: 15000 })
          .then((browser) => {
            this.browserInstance = browser;
            browser.on("disconnected", () => {
              if (this.browserInstance === browser) {
                this.browserInstance = null;
              }
            });
            return browser;
          })
          .finally(() => {
            this.browserLaunchPromise = null;
          });
      }
      return await this.browserLaunchPromise;
    } catch (err) {
      this.activeBrowserUsers = Math.max(0, this.activeBrowserUsers - 1);
      throw err;
    }
  }

  private releaseBrowser(): void {
    this.activeBrowserUsers = Math.max(0, this.activeBrowserUsers - 1);
    if (this.activeBrowserUsers === 0 && this.browserInstance) {
      if (this.browserIdleTimer) clearTimeout(this.browserIdleTimer);
      this.browserIdleTimer = setTimeout(() => {
        this.browserIdleTimer = null;
        if (this.activeBrowserUsers === 0 && this.browserInstance) {
          const b = this.browserInstance;
          this.browserInstance = null;
          void b.close().catch(() => {});
        }
      }, DesktopReview.BROWSER_IDLE_TTL_MS);
      this.browserIdleTimer.unref();
    }
  }

  private prefsFile(): string {
    return path.join(this.dir, "monitors-state.json");
  }

  private loadPersistedPrefs(): void {
    const file = this.prefsFile();
    if (!fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, PersistedWorkspacePref>;
      if (!parsed || typeof parsed !== "object") return;
      for (const [k, pref] of Object.entries(parsed)) {
        if (!pref || typeof pref.workspacePath !== "string") continue;
        this.persistedPrefs.set(k, pref);
        if (pref.keptCheckpointId) {
          this.keptBaseline.set(k, pref.keptCheckpointId);
        }
      }
    } catch {
      // ignore corrupt preferences file
    }
  }

  private savePersistedPrefs(): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = this.prefsFile();
      const tmp = `${file}.tmp`;
      const obj: Record<string, PersistedWorkspacePref> = {};
      for (const [k, pref] of this.persistedPrefs) {
        obj[k] = pref;
      }
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
      fs.renameSync(tmp, file);
    } catch {
      // best effort
    }
  }

  private updatePref(root: string, patch: Partial<PersistedWorkspacePref>): void {
    const k = key(root);
    const prev = this.persistedPrefs.get(k);
    const next: PersistedWorkspacePref = {
      workspacePath: root,
      url: patch.url ?? prev?.url ?? "",
      viewport: patch.viewport ?? prev?.viewport ?? "desktop",
      paused: patch.paused ?? prev?.paused ?? false,
      keptCheckpointId: patch.keptCheckpointId !== undefined ? patch.keptCheckpointId : prev?.keptCheckpointId,
      updatedAt: new Date().toISOString(),
    };
    this.persistedPrefs.set(k, next);
    this.savePersistedPrefs();
  }

  private attachMonitor(target: Target): void {
    const root = key(target.workspacePath);
    this.unwatch(root);
    const monitor: Monitor = { ...target, sessionId: crypto.randomUUID() };
    this.monitors.set(root, monitor);
    try {
      monitor.watcher = fs.watch(target.workspacePath, { recursive: true, persistent: false }, (_, file) => {
        if (
          !file ||
          !/\.(?:[cm]?[jt]sx?|html?|css|scss|less|vue|svelte|svg|png|jpe?g|webp|astro)$/i.test(file) ||
          /(^|[\\/])(?:node_modules|\.git|\.next|\.nuxt|\.svelte-kit|\.wrangler|dist|build|out|coverage|\.cache)([\\/]|$)/.test(
            file,
          )
        )
          return;
        clearTimeout(monitor.timer);
        monitor.timer = setTimeout(() => this.onHook(target.workspacePath, "SourceChange"), 400);
      });
      monitor.watcher.on("error", () => {
        monitor.watcher?.close();
        monitor.watcher = undefined;
      });
    } catch {
      /* Trusted hooks remain available on filesystems without recursive watch. */
    }
  }

  /**
   * Restores previously active monitors on daemon restart unless explicitly paused by the user.
   */
  resumePersistedMonitors(): void {
    for (const pref of this.persistedPrefs.values()) {
      if (pref.paused || !pref.url || !pref.workspacePath) continue;
      try {
        if (!fs.existsSync(pref.workspacePath) || !fs.statSync(pref.workspacePath).isDirectory()) continue;
        const resolved = fs.realpathSync(pref.workspacePath);
        localUrl(pref.url);
        this.attachMonitor({ workspacePath: resolved, url: pref.url, viewport: pref.viewport || "desktop" });
      } catch {
        // skip stale/invalid persisted entry
      }
    }
  }

  async close() {
    for (const root of this.monitors.keys()) this.unwatch(root);
    if (this.browserIdleTimer) {
      clearTimeout(this.browserIdleTimer);
      this.browserIdleTimer = null;
    }
    await Promise.allSettled(this.jobs);
    if (this.browserLaunchPromise) {
      await this.browserLaunchPromise.catch(() => {});
    }
    if (this.browserInstance) {
      const b = this.browserInstance;
      this.browserInstance = null;
      await b.close().catch(() => {});
    }
    this.store.close();
  }

  private project(root: string) {
    const { project } = discoverWorkspace(root);
    return project;
  }

  private target(root: string, url: URL): AppRecord {
    const project = this.project(root);
    const appId =
      "local_" +
      crypto
        .createHash("sha256")
        .update(key(root) + "\n" + url.origin)
        .digest("hex")
        .slice(0, 20);
    this.store.upsertProject(project);
    const app: AppRecord = {
      projectId: project.projectId,
      appId,
      name: url.host,
      rootDir: root,
      framework: "local",
      devUrl: url.origin,
      detectionSource: "manual",
      active: true,
    };
    this.store.upsertApp(app);
    return app;
  }

  private history(root: string) {
    const { projectId } = this.project(root);
    const ids = new Set(
      this.store
        .listApps(projectId)
        .filter((a) => key(a.rootDir) === key(root))
        .map((a) => a.appId),
    );
    return this.store.listCheckpoints(projectId).filter((cp) => ids.has(cp.appId));
  }

  private saveSourceSnapshot(root: string): string {
    const k = key(root);
    const prevCache = this.sourceStatCache.get(k);
    const collected = collectSourceFiles(root, prevCache, (h) => this.store.cas.has(h));
    const nextCache = new Map<string, CachedFileStat>();
    return this.store.runInTransaction(() => {
      const entries: FileManifestEntry[] = [];
      for (const [relPath, item] of collected) {
        const hash = item.hash ?? this.store.putBlob(item.buf!, "source");
        entries.push({ relPath, hash, size: item.size, mtimeMs: item.mtimeMs });
        nextCache.set(relPath, { mtimeMs: item.mtimeMs, size: item.size, hash });
      }
      this.sourceStatCache.set(k, nextCache);
      const manifest: SnapshotManifest = {
        kind: "source",
        entries: entries.sort((a, b) => a.relPath.localeCompare(b.relPath)),
        skippedFiles: [],
        createdAt: new Date().toISOString(),
      };
      return this.store.putManifest(manifest);
    });
  }

  private loadManifestMap(hash?: string): Map<string, FileManifestEntry> | null {
    if (!hash || !this.store.cas.has(hash)) return null;
    try {
      const manifest = this.store.getManifest(hash);
      return new Map((manifest.entries ?? []).map((e) => [e.relPath, e]));
    } catch {
      return null;
    }
  }

  recentProjects() {
    const byKey = new Map<
      string,
      {
        workspacePath: string;
        name: string;
        devUrl?: string;
        checkpointCount: number;
        monitoring: boolean;
        updatedAt: string;
      }
    >();

    // Single batch load instead of N+1 per-project queries + full checkpoint hydration
    const allApps = this.store.listApps();
    const appsByProject = new Map<string, AppRecord[]>();
    for (const app of allApps) {
      let arr = appsByProject.get(app.projectId);
      if (!arr) {
        arr = [];
        appsByProject.set(app.projectId, arr);
      }
      arr.push(app);
    }

    const statsByProjectApp = new Map<
      string,
      { checkpointCount: number; latestTimestamp: string; latestUrl?: string }
    >();
    for (const st of this.store.getProjectCheckpointStats()) {
      statsByProjectApp.set(`${st.projectId}\0${st.appId}`, st);
    }

    for (const project of this.store.listProjects()) {
      const apps = appsByProject.get(project.projectId) ?? [];
      for (const rawPath of project.workspacePaths ?? []) {
        let resolved: string;
        try {
          if (!rawPath || !fs.existsSync(rawPath) || !fs.statSync(rawPath).isDirectory()) continue;
          resolved = fs.realpathSync(rawPath);
        } catch {
          continue;
        }
        const k = key(resolved);
        const monitor = this.monitors.get(k);
        const matchingApps = apps.filter((a) => {
          try {
            return key(fs.realpathSync(a.rootDir)) === k;
          } catch {
            return key(a.rootDir) === k;
          }
        });
        let checkpointCount = 0;
        let latestTimestamp = "";
        let latestUrl: string | undefined;
        for (const app of matchingApps) {
          const st = statsByProjectApp.get(`${project.projectId}\0${app.appId}`);
          if (!st) continue;
          checkpointCount += st.checkpointCount;
          if (!latestTimestamp || st.latestTimestamp > latestTimestamp) {
            latestTimestamp = st.latestTimestamp;
            if (st.latestUrl) latestUrl = st.latestUrl;
          }
        }
        const updatedAt = latestTimestamp || project.updatedAt;
        const devUrl = monitor?.url || latestUrl || matchingApps.at(-1)?.devUrl;
        const existing = byKey.get(k);
        if (!existing || updatedAt > existing.updatedAt || (monitor && !existing.monitoring)) {
          byKey.set(k, {
            workspacePath: resolved,
            name: path.basename(resolved) || project.displayName,
            devUrl,
            checkpointCount,
            monitoring: !!monitor,
            updatedAt,
          });
        }
      }
    }

    for (const [k, monitor] of this.monitors) {
      if (!byKey.has(k)) {
        byKey.set(k, {
          workspacePath: monitor.workspacePath,
          name: path.basename(monitor.workspacePath) || monitor.workspacePath,
          devUrl: monitor.url,
          checkpointCount: this.history(monitor.workspacePath).length,
          monitoring: true,
          updatedAt: new Date().toISOString(),
        });
      }
    }

    return Array.from(byKey.values()).sort((a, b) => {
      if (a.monitoring !== b.monitoring) return a.monitoring ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }

  list(input: unknown, thumbnailIds?: unknown) {
    const requested = new Set(Array.isArray(thumbnailIds) ? thumbnailIds.slice(0, 8) : []);
    const root = rootOf(input);
    const k = key(root);
    const monitor = this.monitors.get(k);
    const redoList = this.redoStack.get(k) ?? [];
    const undoList = this.undoStack.get(k) ?? [];
    const checkpoints = this.history(root).map((cp) => ({
      id: cp.checkpointId,
      seq: cp.seq,
      timestamp: cp.timestamp,
      cause: cp.cause,
      completeness: cp.completeness,
      url: cp.evidence?.url,
      viewport: cp.evidence?.viewport,
      visual: !!cp.screenshotHash,
      visualHash: cp.screenshotHash,
      thumbnail: requested.has(cp.checkpointId) && cp.thumbnailHash && this.store.cas.has(cp.thumbnailHash)
        ? "data:image/png;base64," + this.store.cas.getBuffer(cp.thumbnailHash).toString("base64")
        : undefined,
      hasSource: !!cp.sourceManifestHash && this.store.cas.has(cp.sourceManifestHash),
      sourceHash: cp.sourceManifestHash,
    }));
    const latest = checkpoints.findLast((c) => c.visual) ?? checkpoints.at(-1);
    const previousDistinct = latest?.sourceHash
      ? checkpoints.findLast((c) => c.id !== latest.id && c.hasSource && c.sourceHash !== latest.sourceHash)
      : undefined;
    const isJustUndone = !!latest && this.lastUndoCheckpoint.get(k) === latest.id;
    const canUndo = undoList.length > 0 || (!isJustUndone && !!previousDistinct);

    return {
      workspacePath: root,
      keptCheckpointId: this.keptBaseline.get(k),
      justUndone: isJustUndone,
      canUndo,
      canRedo: redoList.length > 0,
      redoLabel: redoList.at(-1)?.label,
      recentProjects: this.recentProjects(),
      blockedSessionOrigin: this.blockedSessionOrigins.get(k),
      monitoring: monitor && {
        url: monitor.url,
        viewport: monitor.viewport,
        error: monitor.error,
        busy: !!monitor.running,
      },
      checkpoints,
    };
  }

  keep(args: Record<string, unknown>) {
    const root = rootOf(args.workspacePath);
    const history = this.history(root);
    const targetId =
      typeof args.checkpointId === "string" && args.checkpointId
        ? args.checkpointId
        : history.at(-1)?.checkpointId;
    if (!targetId || !history.some((c) => c.checkpointId === targetId)) {
      throw new Error("Checkpoint unavailable in this workspace.");
    }
    const k = key(root);
    this.keptBaseline.set(k, targetId);
    this.redoStack.delete(k);
    this.lastUndoCheckpoint.delete(k);
    this.updatePref(root, { keptCheckpointId: targetId });
    return this.list(root);
  }

  async restore(args: Record<string, unknown>) {
    const root = rootOf(args.workspacePath);
    const k = key(root);
    const isRedo = args.redo === true;
    const isSimpleUndo = !isRedo && (args.undo === true || !args.checkpointId);
    const history = this.history(root);

    const monitor = this.monitors.get(k);
    const latestWithUrl = history.findLast((c) => c.evidence?.url);
    const captureTarget: Target | undefined = monitor
      ? { workspacePath: root, url: monitor.url, viewport: monitor.viewport }
      : latestWithUrl?.evidence?.url
        ? {
            workspacePath: root,
            url: latestWithUrl.evidence.url,
            viewport:
              latestWithUrl.evidence.viewport?.width === 390
                ? "mobile"
                : latestWithUrl.evidence.viewport?.width === 768
                  ? "tablet"
                  : "desktop",
          }
        : undefined;

    const currentManifestHash = this.saveSourceSnapshot(root);
    const currentMap = this.loadManifestMap(currentManifestHash)!;

    let targetManifestHash: string | undefined;
    let label = "";

    if (isRedo) {
      const stack = this.redoStack.get(k) ?? [];
      const saved = stack.pop();
      if (!saved) throw new Error("Nothing to redo.");
      if (stack.length) this.redoStack.set(k, stack);
      else this.redoStack.delete(k);
      targetManifestHash = saved.manifestHash;
      label = saved.label;
      const uStack = this.undoStack.get(k) ?? [];
      uStack.push({ manifestHash: currentManifestHash, label: "previous version" });
      this.undoStack.set(k, uStack.slice(-20));
    } else if (isSimpleUndo) {
      const uStack = this.undoStack.get(k) ?? [];
      while (uStack.length && uStack.at(-1)!.manifestHash === currentManifestHash) {
        uStack.pop();
      }
      const popped = uStack.pop();
      if (popped) {
        if (uStack.length) this.undoStack.set(k, uStack);
        else this.undoStack.delete(k);
        targetManifestHash = popped.manifestHash;
        label = popped.label;
      } else {
        const prev = history.findLast(
          (c) =>
            c.sourceManifestHash &&
            c.sourceManifestHash !== currentManifestHash &&
            this.store.cas.has(c.sourceManifestHash),
        );
        if (!prev?.sourceManifestHash) {
          throw new Error("Nothing earlier with saved source files to undo.");
        }
        targetManifestHash = prev.sourceManifestHash;
        label = `#${prev.seq}`;
      }
    } else {
      const cp = history.find((c) => c.checkpointId === args.checkpointId);
      if (!cp) throw new Error("Checkpoint unavailable in this workspace.");
      if (!cp.sourceManifestHash || !this.store.cas.has(cp.sourceManifestHash)) {
        throw new Error(
          `Checkpoint #${cp.seq} was captured before source snapshots were enabled.`,
        );
      }
      targetManifestHash = cp.sourceManifestHash;
      label = `#${cp.seq}`;
    }

    const targetMap = this.loadManifestMap(targetManifestHash);
    if (!targetMap) throw new Error("Source snapshot is unavailable for this checkpoint.");

    const onlyFiles = Array.isArray(args.files)
      ? new Set(args.files.filter((f): f is string => typeof f === "string"))
      : null;

    const rootReal = fs.realpathSync(root);
    const rootPrefix = rootReal + path.sep;
    const restoredFiles: string[] = [];
    const removedFiles: string[] = [];

    const writtenBackups: Array<{ file: string; prev: Buffer | null }> = [];
    try {
      for (const [relPath, entry] of targetMap) {
        if (onlyFiles && !onlyFiles.has(relPath)) continue;
        if (SKIP_FILES.test(relPath) || !SOURCE_EXT.test(relPath)) continue;
        const current = currentMap.get(relPath);
        if (current && current.hash === entry.hash) continue;
        const full = path.resolve(rootReal, relPath);
        if (!full.startsWith(rootPrefix)) throw new Error(`Unsafe restore path: ${relPath}`);
        const prev = fs.existsSync(full) ? fs.readFileSync(full) : null;
        if (fs.existsSync(full) && (fs.lstatSync(full).isSymbolicLink() || fs.lstatSync(full).nlink !== 1)) {
          throw new Error(`Refusing to overwrite symlink or hardlink: ${relPath}`);
        }
        const nextBuf = this.store.cas.getBuffer(entry.hash);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const tmp = `${full}.${crypto.randomUUID()}.vcr-tmp`;
        try {
          fs.writeFileSync(tmp, nextBuf, { flag: "wx" });
          fs.renameSync(tmp, full);
        } finally {
          fs.rmSync(tmp, { force: true });
        }
        writtenBackups.push({ file: full, prev });
        restoredFiles.push(relPath);
      }

      for (const [relPath] of currentMap) {
        if (onlyFiles && !onlyFiles.has(relPath)) continue;
        if (targetMap.has(relPath) || SKIP_FILES.test(relPath) || !SOURCE_EXT.test(relPath)) continue;
        const full = path.resolve(rootReal, relPath);
        if (!full.startsWith(rootPrefix) || !fs.existsSync(full)) continue;
        if (fs.lstatSync(full).isSymbolicLink() || fs.lstatSync(full).nlink !== 1) continue;
        const prev = fs.readFileSync(full);
        fs.unlinkSync(full);
        writtenBackups.push({ file: full, prev });
        removedFiles.push(relPath);
      }
    } catch (err) {
      for (const { file, prev } of writtenBackups.reverse()) {
        try {
          if (prev === null) fs.rmSync(file, { force: true });
          else fs.writeFileSync(file, prev);
        } catch {
          // best-effort rollback
        }
      }
      throw err;
    }

    if (!isRedo && (restoredFiles.length > 0 || removedFiles.length > 0)) {
      const rStack = this.redoStack.get(k) ?? [];
      rStack.push({ manifestHash: currentManifestHash, label: "Redo" });
      this.redoStack.set(k, rStack.slice(-20));
    }

    let restoredCheckpointId: string | undefined;
    if (captureTarget && (restoredFiles.length > 0 || removedFiles.length > 0)) {
      await new Promise((r) => setTimeout(r, 300));
      try {
        const cp = await this.run(captureTarget, "manual", isRedo ? "redo" : "restore");
        restoredCheckpointId = cp.checkpointId;
        if (isRedo) {
          this.lastUndoCheckpoint.delete(k);
        } else {
          this.lastUndoCheckpoint.set(k, cp.checkpointId);
          this.keptBaseline.set(k, cp.checkpointId);
        }
      } catch {
        // Dev server might be stopped; file restore itself succeeded.
      }
    }

    return {
      action: isRedo ? "redo" : "undo",
      targetLabel: label,
      restoredFiles,
      removedFiles,
      restoredCheckpointId,
      timeline: this.list(root),
    };
  }

  async capture(args: Record<string, unknown>) {
    const workspacePath = rootOf(args.workspacePath);
    const url = localUrl(args.url).href;
    const viewport = String(args.viewport ?? "desktop");
    const target = { workspacePath, url, viewport };
    const cp = await this.run(target, "manual", "manual");
    if (args.monitor === true && cp.screenshotHash) {
      this.attachMonitor(target);
      this.updatePref(workspacePath, { url, viewport, paused: false });
    }
    return this.list(workspacePath);
  }

  /**
   * Automatic zero-click onboarding & watch recovery:
   * probes live loopback dev servers for the workspace and, unless explicitly paused,
   * automatically captures the initial baseline and enables live Watching.
   */
  async autoConnect(args: Record<string, unknown>, excludePorts: number[] = []) {
    const workspacePath = rootOf(args.workspacePath);
    const k = key(workspacePath);
    const pref = this.persistedPrefs.get(k);
    const current = this.list(workspacePath);
    const autoWatchAllowed = args.autoWatch !== false && !pref?.paused;

    // Ensure workspace is registered in recent projects immediately
    const { project, apps } = discoverWorkspace(workspacePath);
    this.store.upsertProject(project);
    for (const app of apps) this.store.upsertApp(app);

    const existingUrl = current.monitoring?.url || pref?.url || current.checkpoints.findLast((c) => c.url)?.url;
    const preferredUrls = [existingUrl].filter((u): u is string => typeof u === "string" && u.length > 0);
    const detectedUrl = await probeLiveDevUrl(workspacePath, preferredUrls, excludePorts);

    let autoConnected = false;
    if (detectedUrl && autoWatchAllowed) {
      const viewport = current.monitoring?.viewport || pref?.viewport || "desktop";
      if (!current.monitoring || current.checkpoints.length === 0) {
        try {
          const updated = await this.capture({
            workspacePath,
            url: detectedUrl,
            viewport,
            monitor: true,
          });
          autoConnected = true;
          return { ...updated, detectedUrl, autoConnected };
        } catch {
          // Dev server responded but couldn't capture yet (e.g. compiling); return detectedUrl so UI pre-fills it
        }
      }
    }

    return {
      ...this.list(workspacePath),
      detectedUrl: detectedUrl ?? existingUrl,
      autoConnected,
    };
  }

  private unwatch(root: string) {
    const monitor = this.monitors.get(root);
    clearTimeout(monitor?.timer);
    monitor?.watcher?.close();
    this.monitors.delete(root);
  }

  pause(input: unknown) {
    const root = rootOf(input);
    this.unwatch(key(root));
    this.updatePref(root, { paused: true });
    return this.list(root);
  }

  async allowSessionOrigin(args: Record<string, unknown>) {
    const root = rootOf(args.workspacePath);
    const k = key(root);
    const monitor = this.monitors.get(k);
    const rawUrl = args.url ?? args.origin ?? monitor?.url ?? this.blockedSessionOrigins.get(k);
    const url = localUrl(rawUrl);
    const cookie =
      typeof args.cookie === "string" && /^[\w-]+$/.test(args.cookie)
        ? args.cookie
        : "*";
    const configPath = path.join(this.dir, "session-origins.json");
    let entries: Array<Record<string, unknown>> = [];
    try {
      if (fs.existsSync(configPath)) {
        const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (Array.isArray(parsed)) entries = parsed.filter((e): e is Record<string, unknown> => !!e && typeof e === "object");
      }
    } catch {
      entries = [];
    }
    const idx = entries.findIndex(
      (e) => typeof e.workspacePath === "string" && key(e.workspacePath) === k && e.origin === url.origin,
    );
    const nextEntry = { workspacePath: root, origin: url.origin, cookie };
    if (idx >= 0) entries[idx] = nextEntry;
    else entries.push(nextEntry);
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(entries, null, 2) + "\n", "utf8");
    this.blockedSessionOrigins.delete(k);
    if (monitor) monitor.error = undefined;
    if (args.retry === false) return this.list(root);
    return await this.capture({
      workspacePath: root,
      url: url.href,
      viewport: typeof args.viewport === "string" && args.viewport ? args.viewport : monitor?.viewport ?? "desktop",
      monitor: typeof args.monitor === "boolean" ? args.monitor : !!monitor,
    });
  }

  onHook(input: string, event: string) {
    if (!this.monitors.size || !["PostToolUse", "Stop", "SourceChange"].includes(event)) return;
    const root = key(rootOf(input));
    const monitor = this.monitors.get(root);
    if (!monitor) return;
    if (monitor.running) {
      monitor.queued = true;
      return;
    }
    monitor.running = this.run(monitor, "code_edit", monitor.sessionId)
      .then(() => {
        monitor.error = undefined;
      })
      .catch((e) => {
        monitor.error = String(e);
      })
      .finally(() => {
        monitor.running = undefined;
        if (monitor.queued && this.monitors.get(root) === monitor) {
          monitor.queued = false;
          this.onHook(input, event);
        }
      });
  }

  private async run(target: Target, cause: "manual" | "code_edit", sessionId: string) {
    if (this.jobs.size >= 3) throw new Error("Recorder busy. Retry after current captures finish.");
    const job = this.record(target, cause, sessionId);
    this.jobs.add(job);
    try {
      return await job;
    } finally {
      this.jobs.delete(job);
    }
  }

  private async record(target: Target, cause: "manual" | "code_edit", sessionId: string) {
    const url = localUrl(target.url);
    const preset = RESPONSIVE_PRESETS.find((p) => p.name === target.viewport);
    if (!preset) throw new Error("Unknown viewport.");
    const { projectId, appId } = this.target(target.workspacePath, url);
    const sourceManifestHash = this.saveSourceSnapshot(target.workspacePath);
    // Opt-in lives outside the repository. A checked-out project cannot opt itself in.
    const config = path.join(this.dir, "session-origins.json");
    let entries: unknown = [];
    try {
      entries = fs.existsSync(config) ? JSON.parse(fs.readFileSync(config, "utf8")) : [];
    } catch {
      entries = [];
    }
    const targetKey = key(target.workspacePath);
    const session =
      Array.isArray(entries) &&
      entries.find(
        (e) =>
          typeof e?.workspacePath === "string" &&
          key(e.workspacePath) === targetKey &&
          e.origin === url.origin &&
          (e.cookie === undefined ||
            e.cookie === "*" ||
            (typeof e.cookie === "string" && /^[\w-]+$/.test(e.cookie))),
      );
    const cookieKey = JSON.stringify([appId, session?.cookie ?? "*"]);
    const browser = await this.acquireBrowser();
    let context: Awaited<ReturnType<Browser["newContext"]>> | null = null;
    try {
      context = await browser.newContext({
        viewport: { width: preset.width, height: preset.height },
        serviceWorkers: "block",
        acceptDownloads: false,
      });
      const cookie = session && this.cookies.get(cookieKey);
      if (cookie) await context.addCookies([cookie]);
      let attempted = false,
        sessionFailed = false,
        blockedSessionPost = false;
      // Fetch redirects as responses so every hop is checked before following it.
      await context.route("**/*", async (route) => {
        const request = route.request();
        const isSessionPost =
          request.method() === "POST" &&
          request.url() === url.origin + "/api/session" &&
          request.headers().origin === url.origin &&
          request.headers()["content-type"] === "application/json" &&
          request.postData() === "{}";
        const bootstrap = session && !attempted && isSessionPost;
        if (isSessionPost && !session) blockedSessionPost = true;
        if (
          new URL(request.url()).origin !== url.origin ||
          (!bootstrap && !["GET", "HEAD"].includes(request.method()))
        )
          return route.abort();
        if (bootstrap) attempted = true;
        try {
          const response = await route.fetch({ maxRedirects: 0, timeout: 10000 });
          if (bootstrap && !response.ok()) {
            sessionFailed = true;
            return await route.abort();
          }
          await route.fulfill({ response });
        } catch {
          if (bootstrap) sessionFailed = true;
          await route.abort().catch(() => {});
        }
      });
      await context.routeWebSocket("**/*", (socket) => socket.close());
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      const response = await page.goto(url.href, { waitUntil: "load" });
      if (!response?.ok() || localUrl(page.url()).origin !== url.origin)
        throw new Error("Cannot capture local page (HTTP " + (response?.status() ?? "unavailable") + ").");
      await page.waitForLoadState("networkidle", { timeout: 4500 }).catch(() => {});
      if (attempted) {
        const sessionCookies = await context.cookies(url.origin + "/api/session");
        const current =
          session.cookie && session.cookie !== "*"
            ? sessionCookies.find((c) => c.name === session.cookie)
            : sessionCookies[0];
        if (!current || sessionFailed)
          throw new Error("Session initialization failed. Check the configured cookie and local app.");
        this.cookies.set(cookieKey, current);
      }
      const body = (await page.locator("body").innerText()).trim();
      if (
        /^(?:Error:\s*)?(?:Failed to fetch|NetworkError|Cannot GET |Internal Server Error|Application error)/i.test(
          body,
        ) ||
        (!body && !(await page.locator("img,svg,canvas,video,iframe,[role=img]").count()))
      ) {
        if (blockedSessionPost) {
          this.blockedSessionOrigins.set(targetKey, url.origin);
          throw new Error(
            `Page did not render because POST /api/session was blocked (writes are blocked by default). Allow session for ${url.origin} to capture.`,
          );
        }
        throw new Error(
          "Page did not render. Check API availability and session configuration. Writes are blocked by default.",
        );
      }
      this.blockedSessionOrigins.delete(targetKey);
      const passwordRule: PrivacyRule = {
        id: "default-sensitive",
        projectId,
        kind: "selector",
        pattern: 'input[type="password"],[data-vcr-private]',
        enabled: true,
        createdAt: new Date().toISOString(),
      };
      const prevHistory = this.history(target.workspacePath);
      const prevCp = prevHistory.at(-1);
      if (
        cause === "code_edit" &&
        prevCp?.sourceManifestHash &&
        prevCp.sourceManifestHash !== sourceManifestHash &&
        this.store.cas.has(prevCp.sourceManifestHash)
      ) {
        const rk = key(target.workspacePath);
        const uStack = this.undoStack.get(rk) ?? [];
        if (uStack.at(-1)?.manifestHash !== prevCp.sourceManifestHash) {
          uStack.push({ manifestHash: prevCp.sourceManifestHash, checkpointId: prevCp.checkpointId, label: `#${prevCp.seq}` });
          this.undoStack.set(rk, uStack.slice(-20));
        }
        this.redoStack.delete(rk);
        this.lastUndoCheckpoint.delete(rk);
      }
      const result = await captureStablePageCheckpoint(this.store, page, {
        projectId,
        appId,
        sessionId,
        cause,
        reuseSourceManifestHash: sourceManifestHash,
        skipIfUnchangedFrom: cause === "code_edit" ? prevCp : undefined,
        privacyRules: [passwordRule, ...this.store.listPrivacyRules(projectId)],
      });
      return result.checkpoint;
    } finally {
      if (context) await context.close().catch(() => {});
      this.releaseBrowser();
    }
  }

  async compare(args: Record<string, unknown>) {
    const root = rootOf(args.workspacePath);
    const history = this.history(root);
    function find(id: unknown) {
      const cp = history.find((c) => c.checkpointId === id);
      if (!cp) throw new Error("Checkpoint unavailable in this workspace.");
      return cp;
    }
    const before = find(args.beforeCheckpointId);
    const after = find(args.afterCheckpointId);
    const frame = (cp: CheckpointRecord) =>
      cp.screenshotHash ? this.store.cas.getBuffer(cp.screenshotHash) : undefined;
    const elements = (cp: CheckpointRecord) =>
      cp.elementMapHash
        ? this.store.cas.getJson<{ elements: ElementNode[] }>(cp.elementMapHash).elements
        : undefined;
    const beforePng = frame(before),
      afterPng = frame(after);
    const beforeElements = elements(before),
      afterElements = elements(after);
    const viewport = after.evidence?.viewport;
    const sameSize =
      viewport &&
      viewport.width === before.evidence?.viewport.width &&
      viewport.height === before.evidence?.viewport.height;
    const { diff, rawDiffPng } = await compareCheckpoints({
      projectId: after.projectId,
      beforeCheckpointId: before.checkpointId,
      afterCheckpointId: after.checkpointId,
      route: after.evidence?.route ?? "",
      viewportLabel: viewport ? viewport.width + "x" + viewport.height : "",
      beforePng,
      afterPng,
      beforeElements,
      afterElements,
    });

    const beforeMap = this.loadManifestMap(before.sourceManifestHash);
    const afterMap = this.loadManifestMap(after.sourceManifestHash);
    const fileDiffs: FileDiffSummary[] = [];
    if (beforeMap && afterMap && before.checkpointId !== after.checkpointId) {
      const allPaths = Array.from(new Set([...beforeMap.keys(), ...afterMap.keys()])).sort();
      for (const rel of allPaths) {
        if (fileDiffs.length >= 20) break;
        const bEntry = beforeMap.get(rel);
        const aEntry = afterMap.get(rel);
        if (bEntry && aEntry && bEntry.hash === aEntry.hash) continue;
        const oldText = bEntry && this.store.cas.has(bEntry.hash) ? this.store.cas.getBuffer(bEntry.hash).toString("utf8") : null;
        const newText = aEntry && this.store.cas.has(aEntry.hash) ? this.store.cas.getBuffer(aEntry.hash).toString("utf8") : null;
        fileDiffs.push(computeFileDiff(rel, oldText, newText));
      }
    }

    const png = (data?: Buffer | null) => data && "data:image/png;base64," + data.toString("base64");
    const k = key(root);
    return {
      before: png(beforePng),
      after: png(afterPng),
      raw: sameSize ? png(rawDiffPng) : undefined,
      changes: diff.changes,
      ratio: sameSize ? diff.pixelDiffRatio : -1,
      uncertain: diff.uncertainMatches,
      afterElements,
      beforeElements,
      redactions: after.evidence?.redactionsApplied ?? 0,
      appId: after.appId,
      projectId: after.projectId,
      fileDiffs,
      canRestoreBefore: !!beforeMap,
      canRestoreAfter: !!afterMap,
      kept: this.keptBaseline.get(k) === after.checkpointId,
      canRedo: (this.redoStack.get(k)?.length ?? 0) > 0,
    };
  }

  /**
   * Closed-loop agent self-verification across responsive viewports:
   * checks console/runtime errors, failed same-origin requests, horizontal overflow,
   * broken media, empty interactive controls, and optional regression diff against baseline.
   */
  async verifyUi(args: Record<string, unknown>) {
    const root = rootOf(args.workspacePath);
    const url = localUrl(args.url);
    const rawViewports = Array.isArray(args.viewports) && args.viewports.length > 0
      ? args.viewports.map((v) => String(v))
      : ["desktop", "mobile"];
    const presets = rawViewports.map((name) => {
      const preset = RESPONSIVE_PRESETS.find((p) => p.name === name);
      if (!preset) throw new Error(`Unknown viewport preset: ${name}`);
      return preset;
    });
    const compareToBaseline = args.compareToBaseline !== false;
    const history = this.history(root);
    const allIssues: Array<{
      viewport: string;
      severity: "error" | "warning";
      category: "console" | "network" | "overflow" | "broken_media" | "a11y" | "blank_render" | "layout_shift";
      message: string;
      selector?: string;
    }> = [];
    const viewportReports: Array<{
      viewport: string;
      width: number;
      height: number;
      httpStatus: number;
      consoleErrorCount: number;
      networkErrorCount: number;
      horizontalOverflowPx: number;
      brokenImageCount: number;
      emptyControlCount: number;
      pixelDiffRatio?: number;
      layoutShiftCount?: number;
      semanticChangeCount?: number;
    }> = [];

    const browser = await this.acquireBrowser();
    try {
      const perViewportResults = await Promise.all(
        presets.map(async (preset) => {
          const issues: typeof allIssues = [];
          const consoleErrors: string[] = [];
          const networkErrors: Array<{ status: number; url: string; method: string }> = [];
          const context = await browser.newContext({
            viewport: { width: preset.width, height: preset.height },
            serviceWorkers: "block",
            acceptDownloads: false,
          });
          try {
            await context.route("**/*", async (route) => {
              const request = route.request();
              if (new URL(request.url()).origin !== url.origin || !["GET", "HEAD"].includes(request.method())) {
                return route.abort();
              }
              try {
                const response = await route.fetch({ maxRedirects: 0, timeout: 10000 });
                if (response.status() >= 400) {
                  networkErrors.push({
                    status: response.status(),
                    url: new URL(request.url()).pathname,
                    method: request.method(),
                  });
                }
                await route.fulfill({ response });
              } catch {
                await route.abort().catch(() => {});
              }
            });
            await context.routeWebSocket("**/*", (socket) => socket.close());
            const page = await context.newPage();
            page.setDefaultTimeout(12000);
            page.on("console", (msg) => {
              if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 240));
            });
            page.on("pageerror", (err) => {
              consoleErrors.push(String(err?.message || err).slice(0, 240));
            });

            const response = await page.goto(url.href, { waitUntil: "load" });
            const httpStatus = response?.status() ?? 0;
            await page.waitForLoadState("networkidle", { timeout: 3500 }).catch(() => {});

            if (httpStatus === 0 || httpStatus >= 400) {
              issues.push({
                viewport: preset.name,
                severity: "error",
                category: "network",
                message: `Main document returned HTTP ${httpStatus || "unreachable"} at ${url.pathname}`,
              });
            }
            for (const errText of consoleErrors.slice(0, 10)) {
              issues.push({
                viewport: preset.name,
                severity: "error",
                category: "console",
                message: errText,
              });
            }
            for (const netErr of networkErrors.slice(0, 10)) {
              issues.push({
                viewport: preset.name,
                severity: "error",
                category: "network",
                message: `${netErr.method} ${netErr.url} returned HTTP ${netErr.status}`,
              });
            }

            const domAudit = (await page.evaluate(() => {
              const doc = (globalThis as any).document;
              const getCS = (globalThis as any).getComputedStyle;
              const docEl = doc.documentElement;
              const overflowPx = Math.max(0, Math.round(docEl.scrollWidth - docEl.clientWidth));
              let overflowSelector: string | undefined;
              if (overflowPx > 2) {
                let maxRight = docEl.clientWidth;
                for (const el of Array.from<any>(doc.querySelectorAll("body *")).slice(0, 400)) {
                  const r = el.getBoundingClientRect();
                  if (r.right > maxRight + 1 && r.width > 0 && r.height > 0) {
                    maxRight = r.right;
                    overflowSelector = el.id
                      ? `#${el.id}`
                      : `${String(el.tagName).toLowerCase()}${el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : ""}`;
                  }
                }
              }

              const brokenImages: string[] = [];
              for (const img of Array.from<any>(doc.querySelectorAll("img"))) {
                const r = img.getBoundingClientRect();
                if (r.width === 0 && r.height === 0 && getCS(img).display === "none") continue;
                if (img.complete && img.naturalWidth === 0) {
                  brokenImages.push(img.getAttribute("src")?.slice(0, 100) || "img");
                }
              }

              const emptyControls: string[] = [];
              for (const ctrl of Array.from<any>(doc.querySelectorAll("button, a[href]")).slice(0, 200)) {
                const style = getCS(ctrl);
                if (style.display === "none" || style.visibility === "hidden") continue;
                const r = ctrl.getBoundingClientRect();
                if (r.width === 0 || r.height === 0) continue;
                const label = String(
                  ctrl.innerText ||
                  ctrl.getAttribute("aria-label") ||
                  ctrl.getAttribute("title") ||
                  ""
                ).trim();
                const hasGraphic = !!ctrl.querySelector("svg, img, canvas");
                if (!label && !hasGraphic) {
                  emptyControls.push(ctrl.id ? `#${ctrl.id}` : String(ctrl.tagName).toLowerCase());
                }
              }

              const bodyTextLen = String(doc.body?.innerText || "").trim().length;
              const visualCount = doc.querySelectorAll("img, svg, canvas, video, iframe, button, input").length;
              return {
                overflowPx,
                overflowSelector,
                brokenImages: brokenImages.slice(0, 10),
                emptyControls: emptyControls.slice(0, 10),
                isBlank: bodyTextLen === 0 && visualCount === 0,
              };
            })) as {
              overflowPx: number;
              overflowSelector?: string;
              brokenImages: string[];
              emptyControls: string[];
              isBlank: boolean;
            };

            if (domAudit.isBlank) {
              issues.push({
                viewport: preset.name,
                severity: "error",
                category: "blank_render",
                message: "Page rendered completely blank (no visible text or visual elements).",
              });
            }
            if (domAudit.overflowPx > 2) {
              issues.push({
                viewport: preset.name,
                severity: "warning",
                category: "overflow",
                message: `Horizontal overflow of ${domAudit.overflowPx}px detected at ${preset.width}px width.`,
                selector: domAudit.overflowSelector,
              });
            }
            for (const src of domAudit.brokenImages) {
              issues.push({
                viewport: preset.name,
                severity: "error",
                category: "broken_media",
                message: `Broken image (naturalWidth=0): ${src}`,
              });
            }
            for (const sel of domAudit.emptyControls) {
              issues.push({
                viewport: preset.name,
                severity: "warning",
                category: "a11y",
                message: `Visible interactive control missing accessible label or icon.`,
                selector: sel,
              });
            }

            let pixelDiffRatio: number | undefined;
            let layoutShiftCount: number | undefined;
            let semanticChangeCount: number | undefined;

            if (compareToBaseline) {
              const baselineCp = [...history]
                .reverse()
                .find(
                  (c) =>
                    c.screenshotHash &&
                    c.evidence?.viewport.width === preset.width &&
                    c.evidence?.viewport.height === preset.height,
                );
              if (baselineCp && baselineCp.screenshotHash && baselineCp.elementMapHash) {
                const shot = await page.screenshot({ type: "png" });
                const liveDom = await extractPageDomSnapshot(page, ['input[type="password"]', "[data-vcr-private]"]);
                const baselinePng = this.store.cas.getBuffer(baselineCp.screenshotHash);
                const baselineEls = this.store.cas.getJson<{ elements: ElementNode[] }>(baselineCp.elementMapHash).elements;
                const { diff } = await compareCheckpoints({
                  projectId: baselineCp.projectId,
                  beforeCheckpointId: baselineCp.checkpointId,
                  afterCheckpointId: "live_verify",
                  route: url.pathname,
                  viewportLabel: `${preset.width}x${preset.height}`,
                  beforePng: baselinePng,
                  afterPng: shot,
                  beforeElements: baselineEls,
                  afterElements: liveDom.elements,
                });
                pixelDiffRatio = diff.pixelDiffRatio;
                layoutShiftCount = diff.changes.filter((c) => c.kind === "moved").length;
                semanticChangeCount = diff.changes.length;
                if (layoutShiftCount >= 5) {
                  issues.push({
                    viewport: preset.name,
                    severity: "warning",
                    category: "layout_shift",
                    message: `${layoutShiftCount} elements shifted position compared to baseline #${baselineCp.seq}.`,
                  });
                }
              }
            }

            return {
              issues,
              report: {
                viewport: preset.name,
                width: preset.width,
                height: preset.height,
                httpStatus,
                consoleErrorCount: consoleErrors.length,
                networkErrorCount: networkErrors.length,
                horizontalOverflowPx: domAudit.overflowPx,
                brokenImageCount: domAudit.brokenImages.length,
                emptyControlCount: domAudit.emptyControls.length,
                ...(pixelDiffRatio !== undefined ? { pixelDiffRatio, layoutShiftCount, semanticChangeCount } : {}),
              },
            };
          } finally {
            await context.close().catch(() => {});
          }
        }),
      );

      for (const item of perViewportResults) {
        allIssues.push(...item.issues);
        viewportReports.push(item.report);
      }
    } finally {
      this.releaseBrowser();
    }

    const errorCount = allIssues.filter((i) => i.severity === "error").length;
    const warningCount = allIssues.filter((i) => i.severity === "warning").length;
    const score = Math.max(0, 100 - errorCount * 25 - warningCount * 8);
    const passed = errorCount === 0;
    return {
      passed,
      score,
      url: url.href,
      checkedAt: new Date().toISOString(),
      viewports: viewportReports,
      issues: allIssues,
      summary: passed
        ? `UI verification passed (${score}/100) across ${viewportReports.map((v) => v.viewport).join(", ")}${warningCount ? ` with ${warningCount} warning(s)` : ""}.`
        : `UI verification failed (${score}/100): ${errorCount} error(s), ${warningCount} warning(s).`,
    };
  }
}
