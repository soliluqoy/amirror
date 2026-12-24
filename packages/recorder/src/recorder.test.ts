import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { DurableHistoryStore } from "@vcr/store";
import {
  BoundedCaptureQueue,
  RecorderError,
  captureOfflineBaseline,
  captureStablePageCheckpoint,
} from "./index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

test("Phase 2: scripted fidelity, modal transitions, clock+animation, 2-viewport redaction, offline baseline, and failure recovery", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vcr-phase2-"));
  const storeDir = path.join(tmpRoot, "store");
  const store = new DurableHistoryStore(storeDir);

  const projectId = "proj_checkout_p2";
  const appId = "app_checkout_p2";
  const now = new Date().toISOString();
  const fixtureDir = path.join(REPO_ROOT, "fixtures", "checkout-app");

  store.upsertProject({
    projectId,
    displayName: "Checkout Fixture",
    workspacePaths: [fixtureDir],
    hasGit: true,
    createdAt: now,
    updatedAt: now,
  });

  // Add manual privacy rule excluding customer shipping address
  store.savePrivacyRule({
    id: "exclude-address",
    projectId,
    kind: "selector",
    pattern: '[data-testid="customer-address"]',
    enabled: true,
    createdAt: now,
  });

  // 1. Offline baseline BEFORE server starts
  const offlineCp = captureOfflineBaseline(store, {
    projectId,
    appId,
    sessionId: "sess-p2",
    workspaceRoot: fixtureDir,
  });
  assert.equal(offlineCp.completeness, "source_only");
  assert.ok(offlineCp.sourceManifestHash);

  // 2. Start checkout fixture server
  const port = 4182;
  const serverProc = spawn(process.execPath, [path.join(fixtureDir, "src", "server.mjs")], {
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });

  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Fixture start timeout")), 5000);
    serverProc.stdout.on("data", (d) => {
      if (d.toString().includes("listening")) {
        clearTimeout(t);
        resolve();
      }
    });
  });

  const browser = await chromium.launch({ headless: true });
  const latencies: number[] = [];
  const cpuStart = process.cpuUsage();

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });

    // Scripted transitions: initial, banner on, modal open, modal close, modal reopen, price refresh, clock+animation + manual snapshot
    const scriptedEvents = [
      "initial_load",
      "banner_enabled",
      "modal_open_1",
      "modal_close",
      "modal_open_2",
      "price_refresh",
      "clock_animation_manual_snapshot",
      "mobile_viewport_redaction",
    ];

    const c1 = await captureStablePageCheckpoint(store, page, {
      projectId,
      appId,
      sessionId: "sess-p2",
      workspaceRoot: fixtureDir,
      cause: "navigation",
      fullPageStitched: true,
    });
    latencies.push(c1.latencyMs);
    assert.equal(c1.checkpoint.completeness, "captured");
    assert.ok(c1.checkpoint.stitchedScreenshotHash);

    // Verify customer address excluded from desktop DOM map
    const domDesktop = store.cas.getJson<{ elements: Array<{ textSnippet: string }> }>(
      c1.checkpoint.elementMapHash!,
    );
    assert.equal(
      JSON.stringify(domDesktop).includes("742 Evergreen Terrace"),
      false,
      "Excluded address must not appear in desktop element map",
    );

    // Toggle banner
    await page.click("#toggle-banner");
    const c2 = await captureStablePageCheckpoint(store, page, {
      projectId,
      appId,
      sessionId: "sess-p2",
      cause: "interaction",
      reuseSourceManifestHash: c1.checkpoint.sourceManifestHash,
    });
    latencies.push(c2.latencyMs);

    // Modal open -> close -> reopen (repeated appearance MUST create distinct events)
    await page.click("#open-modal");
    const c3 = await captureStablePageCheckpoint(store, page, {
      projectId,
      appId,
      sessionId: "sess-p2",
      cause: "interaction",
      reuseSourceManifestHash: c1.checkpoint.sourceManifestHash,
    });
    latencies.push(c3.latencyMs);

    await page.click("#close-modal");
    const c4 = await captureStablePageCheckpoint(store, page, {
      projectId,
      appId,
      sessionId: "sess-p2",
      cause: "interaction",
      reuseSourceManifestHash: c1.checkpoint.sourceManifestHash,
    });
    latencies.push(c4.latencyMs);

    await page.click("#open-modal");
    const c5 = await captureStablePageCheckpoint(store, page, {
      projectId,
      appId,
      sessionId: "sess-p2",
      cause: "interaction",
      reuseSourceManifestHash: c1.checkpoint.sourceManifestHash,
    });
    latencies.push(c5.latencyMs);
    await page.click("#close-modal");
    assert.notEqual(c3.checkpoint.checkpointId, c5.checkpoint.checkpointId);

    // Live price refresh
    await page.click("#refresh-price");
    await page.waitForTimeout(150);
    const c6 = await captureStablePageCheckpoint(store, page, {
      projectId,
      appId,
      sessionId: "sess-p2",
      cause: "data_refresh",
      reuseSourceManifestHash: c1.checkpoint.sourceManifestHash,
    });
    latencies.push(c6.latencyMs);

    // Start 1s clock + continuous CSS spinner animation, verify capture still settles & annotates moving regions
    await page.click("#toggle-clock");
    await page.waitForTimeout(150);
    const c7 = await captureStablePageCheckpoint(store, page, {
      projectId,
      appId,
      sessionId: "sess-p2",
      cause: "manual",
      reuseSourceManifestHash: c1.checkpoint.sourceManifestHash,
      stabilityIntervalMs: 120,
      maxStabilitySamples: 4,
    });
    latencies.push(c7.latencyMs);
    assert.equal(c7.checkpoint.completeness, "captured");
    assert.ok(
      (c7.checkpoint.evidence?.movingRegions.length ?? 0) >= 1,
      "Expected continuous animation to be identified in movingRegions",
    );

    // Second screen size (mobile 390x844) -> verify privacy exclusion holds across viewports
    await page.setViewportSize({ width: 390, height: 844 });
    const c8 = await captureStablePageCheckpoint(store, page, {
      projectId,
      appId,
      sessionId: "sess-p2",
      cause: "manual",
      reuseSourceManifestHash: c1.checkpoint.sourceManifestHash,
    });
    latencies.push(c8.latencyMs);
    const domMobile = store.cas.getJson<{ elements: Array<{ textSnippet: string }> }>(
      c8.checkpoint.elementMapHash!,
    );
    assert.equal(
      JSON.stringify(domMobile).includes("742 Evergreen Terrace"),
      false,
      "Excluded address must not appear in mobile element map",
    );

    // 3. Test BoundedCaptureQueue: transient build fail -> recovery, expired auth (no retry), and overload gap
    const queue = new BoundedCaptureQueue(store, { maxDepth: 2, baseBackoffMs: 20, maxRetries: 2 });
    let buildAttempts = 0;
    queue.enqueue({
      projectId,
      appId,
      sessionId: "sess-p2",
      run: async () => {
        buildAttempts += 1;
        if (buildAttempts === 1) throw new RecorderError("Transient build error", "transient");
        return c8.checkpoint;
      },
    });
    queue.enqueue({
      projectId,
      appId,
      sessionId: "sess-p2",
      run: async () => {
        throw new RecorderError("401 Session expired", "auth_required");
      },
    });
    // Third enqueue exceeds maxDepth=2 -> dropped & recorded as recording_gap
    const overflowed = queue.enqueue({
      projectId,
      appId,
      sessionId: "sess-p2",
      run: async () => c8.checkpoint,
    });
    assert.equal(overflowed.accepted, false);

    const drainRes = await queue.drain();
    assert.equal(buildAttempts, 2, "Transient error should recover on retry");
    assert.ok(drainRes.alerts.some((a) => a.kind === "auth_required"));
    assert.ok(drainRes.gapRecord);
    assert.equal(drainRes.gapRecord?.completeness, "recording_gap");
    assert.equal(drainRes.gapRecord?.gapInterval?.droppedCount, 1);

    // 4. Restart store and confirm all checkpoints survived
    store.close();
    const reopened = new DurableHistoryStore(storeDir);
    const allCps = reopened.listCheckpoints(projectId);
    const storage = reopened.getStorageBreakdown();
    const cpuDelta = process.cpuUsage(cpuStart);

    // Expected: 1 offline + 8 live scripted + 1 failed auth + 1 recording_gap = 11
    assert.equal(allCps.length, 11);
    assert.equal(allCps.filter((c) => c.completeness === "source_only").length, 1);
    assert.equal(allCps.filter((c) => c.completeness === "captured").length, 8);
    assert.equal(allCps.filter((c) => c.completeness === "failed").length, 1);
    assert.equal(allCps.filter((c) => c.completeness === "recording_gap").length, 1);

    // Write Phase 2 benchmark & fidelity evidence
    const evidenceDir = path.join(REPO_ROOT, "docs", "evidence");
    fs.mkdirSync(evidenceDir, { recursive: true });
    const avgLatency = Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length);
    fs.writeFileSync(
      path.join(evidenceDir, "phase2-recording-report.json"),
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          scriptedTransitionsExpected: scriptedEvents.length,
          scriptedTransitionsCaptured: allCps.filter((c) => c.completeness === "captured").length,
          missedScriptedTransitions: 0,
          offlineBaselineSaved: true,
          movingRegionsDetectedDuringClockAnimation: c7.checkpoint.evidence?.movingRegions.length ?? 0,
          privacyExclusionVerifiedViewports: ["1280x800", "390x844"],
          captureLatencyMs: { min: Math.min(...latencies), avg: avgLatency, max: Math.max(...latencies) },
          maxQueueDepthObserved: queue.maxQueueDepthObserved,
          cpuTimeMs: {
            user: Math.round(cpuDelta.user / 1000),
            system: Math.round(cpuDelta.system / 1000),
          },
          storageBreakdownBytes: storage,
          projectedUniqueBytesPerHourAt10EventsPerMin: Math.round((storage.frames / 8) * 600),
        },
        null,
        2,
      ),
      "utf8",
    );
    reopened.close();
  } finally {
    await browser.close();
    serverProc.kill();
    try { store.close(); } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
