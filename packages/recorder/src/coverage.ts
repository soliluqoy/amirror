import crypto from "node:crypto";
import type { CoverageStatus } from "@vcr/contracts";
import type { DurableHistoryStore } from "@vcr/store";
import type { Browser } from "playwright";
import { captureStablePageCheckpoint } from "./index.js";

export const RESPONSIVE_PRESETS = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "mobile", width: 390, height: 844 },
] as const;

export interface RouteCoverageEntry {
  route: string;
  viewport: string;
  status: CoverageStatus;
  checkpointId?: string;
  reason?: string;
}

/**
 * Adaptive responsive & multi-route safe scanner.
 * Only visits safe GET routes (never submits forms or triggers POST/mutating actions).
 * Reports observed, missing, untested, and failed views independently.
 */
export async function runSafeCoverageScan(
  store: DurableHistoryStore,
  browser: Browser,
  options: {
    projectId: string;
    appId: string;
    sessionId: string;
    baseUrl: string;
    routes: string[];
    untestedRoutes?: string[];
    missingBaselineRoutes?: string[];
    viewports?: ReadonlyArray<{ name: string; width: number; height: number }>;
    reuseSourceManifestHash?: string;
  },
): Promise<{
  entries: RouteCoverageEntry[];
  summary: Record<CoverageStatus, number>;
}> {
  const viewports = options.viewports ?? RESPONSIVE_PRESETS;
  const entries: RouteCoverageEntry[] = [];

  for (const vp of viewports) {
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
    });
    const page = await context.newPage();

    for (const route of options.routes) {
      const targetUrl = `${options.baseUrl.replace(/\/$/, "")}${route}`;
      try {
        const resp = await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 8000 });
        const status = resp?.status() ?? 0;
        if (status >= 400 || status === 0) {
          entries.push({
            route,
            viewport: `${vp.name} (${vp.width}x${vp.height})`,
            status: "failed",
            reason: `HTTP ${status} when scanning safe GET route`,
          });
          continue;
        }
        const cap = await captureStablePageCheckpoint(store, page, {
          projectId: options.projectId,
          appId: options.appId,
          sessionId: options.sessionId,
          cause: "navigation",
          reuseSourceManifestHash: options.reuseSourceManifestHash,
          isScan: true,
          stabilityIntervalMs: 50,
          maxStabilitySamples: 2,
        });
        entries.push({
          route,
          viewport: `${vp.name} (${vp.width}x${vp.height})`,
          status: "observed",
          checkpointId: cap.checkpoint.checkpointId,
        });
      } catch (err) {
        entries.push({
          route,
          viewport: `${vp.name} (${vp.width}x${vp.height})`,
          status: "failed",
          reason: String(err),
        });
      }
    }
    await context.close();
  }

  for (const r of options.missingBaselineRoutes ?? []) {
    entries.push({
      route: r,
      viewport: "all",
      status: "missing",
      reason: "No historical baseline recorded for this route.",
    });
  }
  for (const r of options.untestedRoutes ?? []) {
    entries.push({
      route: r,
      viewport: "all",
      status: "untested",
      reason: "Skipped by safe scan policy (mutating transaction or unconfigured auth state).",
    });
  }

  const summary: Record<CoverageStatus, number> = {
    observed: entries.filter((e) => e.status === "observed").length,
    missing: entries.filter((e) => e.status === "missing").length,
    untested: entries.filter((e) => e.status === "untested").length,
    failed: entries.filter((e) => e.status === "failed").length,
  };

  return { entries, summary };
}

/**
 * Rebuilds an offline `source_only` baseline checkpoint inside a disposable directory without
 * altering the original historical source evidence, attaching a distinct `reconstructed` checkpoint.
 */
export async function reconstructOfflineBaseline(
  store: DurableHistoryStore,
  browser: Browser,
  options: {
    sourceCheckpointId: string;
    startEntryRelative: string;
    port: number;
    route?: string;
    requiredDependencyCheck?: () => { ok: boolean; missingReason?: string };
  },
): Promise<{
  ok: boolean;
  reconstructedCheckpointId?: string;
  label: string;
  warning?: string;
}> {
  const orig = store.getCheckpoint(options.sourceCheckpointId);
  if (!orig || !orig.sourceManifestHash) {
    return {
      ok: false,
      label: "Source unavailable",
      warning: `Checkpoint ${options.sourceCheckpointId} has no source manifest.`,
    };
  }

  if (options.requiredDependencyCheck) {
    const depCheck = options.requiredDependencyCheck();
    if (!depCheck.ok) {
      return {
        ok: false,
        label: "Source saved · Preview unavailable",
        warning: depCheck.missingReason || "Required dependencies unavailable for offline rebuild.",
      };
    }
  }

  const { spawn } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { materializeManifestToDir } = await import("@vcr/store");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vcr-replay-"));
  const mat = materializeManifestToDir(store, orig.sourceManifestHash, tempDir);
  if (mat.missingHashes.length > 0) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    return {
      ok: false,
      label: "Source saved · Preview unavailable",
      warning: `Missing ${mat.missingHashes.length} source blobs required for reconstruction.`,
    };
  }

  const serverScript = path.join(tempDir, options.startEntryRelative);
  if (!fs.existsSync(serverScript)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    return {
      ok: false,
      label: "Source saved · Preview unavailable",
      warning: `Entry script ${options.startEntryRelative} not found in saved source manifest.`,
    };
  }

  const child = spawn(process.execPath, [serverScript], {
    cwd: tempDir,
    env: { ...process.env, PORT: String(options.port), NODE_ENV: "test" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Reconstructed app startup timeout")), 6000);
      child.stdout.on("data", (d) => {
        if (d.toString().toLowerCase().includes("listening")) {
          clearTimeout(t);
          resolve();
        }
      });
      child.on("exit", (code) => {
        clearTimeout(t);
        reject(new Error(`Reconstructed server exited early with code ${code}`));
      });
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${options.port}${options.route || "/"}`, {
      waitUntil: "networkidle",
    });

    const cap = await captureStablePageCheckpoint(store, page, {
      projectId: orig.projectId,
      appId: orig.appId,
      sessionId: orig.sessionId,
      cause: orig.cause,
      reuseSourceManifestHash: orig.sourceManifestHash,
      stabilityIntervalMs: 50,
      maxStabilitySamples: 2,
    });
    await context.close();

    // Relabel the new capture cleanly as `reconstructed` while preserving original source_only checkpoint untouched!
    const reconstructedId = `recon_${crypto.randomBytes(6).toString("hex")}`;
    const reconstructedCp = {
      ...cap.checkpoint,
      checkpointId: reconstructedId,
      origin: "reconstructed" as const,
      completeness: "reconstructed" as const,
      warnings: [
        ...cap.checkpoint.warnings,
        `Reconstructed from offline source checkpoint ${orig.checkpointId}; original historical evidence preserved separately.`,
      ],
    };
    store.saveCheckpoint(reconstructedCp);
    // Remove the temporary observed wrapper so timeline has clean original source_only + distinct reconstructed record
    store.deleteCheckpoint(cap.checkpoint.checkpointId);

    return {
      ok: true,
      reconstructedCheckpointId: reconstructedId,
      label: "Reconstructed",
    };
  } catch (err) {
    return {
      ok: false,
      label: "Source saved · Preview unavailable",
      warning: String(err),
    };
  } finally {
    child.kill();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}
