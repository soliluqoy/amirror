/**
 * Phase 6 Compatibility, Adaptive Coverage & Historical Replay Verification
 * Tests:
 * 1. Static HTML app (file:// or lightweight local server)
 * 2. Component/Checkout app (signed-in /auth + /blocked revalidation)
 * 3. SSR app (adaptive multi-route + 3 responsive viewports, safe scan with 0 order mutations,
 *    client-bundle secret leak skipped, /broken-route reported as failed, /untested reported separately)
 * 4. Multi-app monorepo discovery (2 apps under 1 projectId)
 * 5. Non-Git workspace discovery (hasGit === false)
 * 6. Offline baseline reconstruction:
 *    - Unavailable dependency -> "Source saved · Preview unavailable"
 *    - Available inputs -> Reconstructed checkpoint labeled `reconstructed`, original `source_only` untouched
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { DurableHistoryStore, snapshotWorkspaceToStore } from "../packages/store/dist/index.js";
import {
  captureOfflineBaseline,
  captureStablePageCheckpoint,
  reconstructOfflineBaseline,
  runSafeCoverageScan,
} from "../packages/recorder/dist/index.js";
import { resolveTargetSelection } from "../packages/diff-engine/dist/index.js";
import { discoverWorkspace } from "../packages/service/dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vcr-phase6-"));
const store = new DurableHistoryStore(path.join(tmpRoot, "store"));
const browser = await chromium.launch({ headless: true });

const report = {
  timestamp: new Date().toISOString(),
  appsTested: {},
  coverageMatrix: {},
  historicalReplay: {},
  authAndBlockedRevalidation: {},
};

const childProcs = [];
const httpServers = [];

try {
  // 1. Static HTML app
  const staticDir = path.join(REPO_ROOT, "fixtures", "static-html");
  const staticDisc = discoverWorkspace(staticDir);
  assert.ok(staticDisc.apps.some((a) => a.framework === "static-html"));
  const staticServer = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(fs.readFileSync(path.join(staticDir, "index.html"), "utf8"));
  });
  await new Promise((r) => staticServer.listen(0, "127.0.0.1", r));
  httpServers.push(staticServer);
  const staticPort = staticServer.address().port;
  const staticScan = await runSafeCoverageScan(store, browser, {
    projectId: staticDisc.project.projectId,
    appId: staticDisc.apps[0].appId,
    sessionId: "p6-static",
    baseUrl: `http://127.0.0.1:${staticPort}`,
    routes: ["/"],
  });
  assert.equal(staticScan.summary.observed, 3); // Desktop, Tablet, Mobile
  report.appsTested.staticHtml = { framework: "static-html", summary: staticScan.summary };

  // 2. Multi-app monorepo discovery
  const monoDir = path.join(REPO_ROOT, "fixtures", "monorepo-app");
  const monoDisc = discoverWorkspace(monoDir);
  assert.equal(monoDisc.apps.length, 2);
  assert.ok(monoDisc.apps.some((a) => a.name === "@mono/storefront" && a.framework === "vite"));
  assert.ok(monoDisc.apps.some((a) => a.name === "@mono/dashboard" && a.framework === "nextjs"));
  report.appsTested.monorepo = {
    projectId: monoDisc.project.projectId,
    apps: monoDisc.apps.map((a) => ({ appId: a.appId, name: a.name, framework: a.framework })),
  };

  // 3. Non-Git project (placed outside repo in tmpRoot so .git is genuinely absent)
  const nonGitDir = path.join(tmpRoot, "non-git-app");
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.writeFileSync(path.join(nonGitDir, "index.html"), "<!doctype html><h1>Non-Git App</h1>");
  const nonGitDisc = discoverWorkspace(nonGitDir);
  assert.equal(nonGitDisc.project.hasGit, false);
  assert.equal(nonGitDisc.apps[0].framework, "static-html");
  report.appsTested.nonGitProject = {
    hasGit: nonGitDisc.project.hasGit,
    framework: nonGitDisc.apps[0].framework,
  };

  // 4. SSR app: client-bundle secret leak scan + adaptive multi-route responsive scan + 0 order mutations
  const ssrDir = path.join(REPO_ROOT, "fixtures", "ssr-app");
  const ssrDisc = discoverWorkspace(ssrDir);
  const ssrSnap = snapshotWorkspaceToStore(store, ssrDir);
  assert.ok(
    ssrSnap.skippedFiles.some((f) => f.relPath === ".next/client-chunk.js"),
    "SSR client bundle secret leak must be skipped and flagged",
  );

  const ssrPort = 4192;
  const ssrProc = spawn(process.execPath, [path.join(ssrDir, "src", "server.mjs")], {
    env: { ...process.env, PORT: String(ssrPort) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  childProcs.push(ssrProc);
  await waitListening(ssrProc);

  const ssrScan = await runSafeCoverageScan(store, browser, {
    projectId: ssrDisc.project.projectId,
    appId: ssrDisc.apps[0].appId,
    sessionId: "p6-ssr",
    baseUrl: `http://127.0.0.1:${ssrPort}`,
    routes: ["/", "/pricing", "/about", "/broken-route"],
    missingBaselineRoutes: ["/new-unbaselined-route"],
    untestedRoutes: ["/api/place-order (POST transaction skipped)"],
    reuseSourceManifestHash: ssrSnap.sourceManifestHash,
  });
  const ssrStats = await (await fetch(`http://127.0.0.1:${ssrPort}/api/stats`)).json();
  assert.equal(ssrStats.orderMutations, 0, "Safe full scan must NEVER replay POST order transactions");
  assert.equal(ssrScan.summary.observed, 9); // 3 healthy routes x 3 viewports
  assert.equal(ssrScan.summary.failed, 3); // /broken-route x 3 viewports
  assert.equal(ssrScan.summary.missing, 1);
  assert.equal(ssrScan.summary.untested, 1);
  report.appsTested.ssrApp = {
    skippedLeakedBundle: ssrSnap.skippedFiles.map((f) => f.relPath),
    orderMutationsDuringScan: ssrStats.orderMutations,
    summary: ssrScan.summary,
  };
  report.coverageMatrix = ssrScan.entries;

  // 5. Offline baseline reconstruction (checkout-app):
  //    a) Missing dependencies -> "Source saved · Preview unavailable"
  //    b) Available inputs -> Reconstructed checkpoint labeled `reconstructed` while original stays `source_only`
  const checkoutDir = path.join(REPO_ROOT, "fixtures", "checkout-app");
  const checkoutDisc = discoverWorkspace(checkoutDir);
  store.upsertProject(checkoutDisc.project);
  const offlineCp = captureOfflineBaseline(store, {
    projectId: checkoutDisc.project.projectId,
    appId: checkoutDisc.apps[0].appId,
    sessionId: "p6-offline",
    workspaceRoot: checkoutDir,
  });

  const failedRecon = await reconstructOfflineBaseline(store, browser, {
    sourceCheckpointId: offlineCp.checkpointId,
    startEntryRelative: "src/server.mjs",
    port: 4195,
    requiredDependencyCheck: () => ({
      ok: false,
      missingReason: "Simulated unavailable legacy dependency package",
    }),
  });
  assert.equal(failedRecon.ok, false);
  assert.equal(failedRecon.label, "Source saved · Preview unavailable");

  const okRecon = await reconstructOfflineBaseline(store, browser, {
    sourceCheckpointId: offlineCp.checkpointId,
    startEntryRelative: "src/server.mjs",
    port: 4196,
  });
  assert.equal(okRecon.ok, true);
  assert.ok(okRecon.reconstructedCheckpointId);
  const origAfter = store.getCheckpoint(offlineCp.checkpointId);
  const reconAfter = store.getCheckpoint(okRecon.reconstructedCheckpointId);
  assert.equal(origAfter.completeness, "source_only", "Original historical source_only record must remain unchanged");
  assert.equal(reconAfter.origin, "reconstructed");
  assert.equal(reconAfter.completeness, "reconstructed");
  report.historicalReplay = {
    missingDependencyLabel: failedRecon.label,
    reconstructedCheckpointId: reconAfter.checkpointId,
    reconstructedOrigin: reconAfter.origin,
    originalRemainedSourceOnly: origAfter.completeness === "source_only",
  };

  // 6. Signed-in /auth & blocked /blocked target revalidation on checkout-app
  const checkoutPort = 4197;
  const checkoutProc = spawn(process.execPath, [path.join(checkoutDir, "src", "server.mjs")], {
    env: { ...process.env, PORT: String(checkoutPort) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  childProcs.push(checkoutProc);
  await waitListening(checkoutProc);

  const authCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const authPage = await authCtx.newPage();
  await authPage.goto(`http://127.0.0.1:${checkoutPort}/auth`, { waitUntil: "networkidle" });
  const preAuthText = await authPage.textContent('[data-testid="auth-status"]');
  await authPage.click("#login-btn");
  await authPage.waitForLoadState("networkidle");
  const postAuthCap = await captureStablePageCheckpoint(store, authPage, {
    projectId: checkoutDisc.project.projectId,
    appId: checkoutDisc.apps[0].appId,
    sessionId: "p6-auth",
    cause: "interaction",
    stabilityIntervalMs: 50,
    maxStabilitySamples: 2,
  });
  const authDom = store.cas.getJson(postAuthCap.checkpoint.elementMapHash);
  const authMatch = resolveTargetSelection({ tag: "p", testId: "auth-status", textSnippet: "" }, authDom.elements);
  assert.equal(authMatch.status, "matched");
  assert.ok(authMatch.target.textSnippet.includes("Authenticated as demo-reviewer@local.test"));

  // Navigate to /blocked and revalidate target button after browser navigation
  await authPage.goto(`http://127.0.0.1:${checkoutPort}/blocked`, { waitUntil: "networkidle" });
  const blockedCap = await captureStablePageCheckpoint(store, authPage, {
    projectId: checkoutDisc.project.projectId,
    appId: checkoutDisc.apps[0].appId,
    sessionId: "p6-auth",
    cause: "navigation",
    stabilityIntervalMs: 50,
    maxStabilitySamples: 2,
  });
  const blockedDom = store.cas.getJson(blockedCap.checkpoint.elementMapHash);
  const blockedMatch = resolveTargetSelection(
    { tag: "button", testId: "blocked-pay-btn", textSnippet: "Confirm Protected Checkout" },
    blockedDom.elements,
  );
  assert.equal(blockedMatch.status, "matched");
  await authCtx.close();

  report.appsTested.checkoutComponentApp = { framework: "node-web", routesVerified: ["/auth", "/blocked"] };
  report.authAndBlockedRevalidation = {
    preAuthText,
    postAuthMatchedText: authMatch.target.textSnippet,
    blockedTargetRevalidated: blockedMatch.status === "matched",
  };

  const outPath = path.join(REPO_ROOT, "docs", "evidence", "phase6-coverage-replay-report.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
  for (const p of childProcs) p.kill();
  for (const s of httpServers) s.close();
  try { store.close(); } catch {}
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}

function waitListening(proc) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Server start timeout")), 6000);
    proc.stdout.on("data", (d) => {
      if (d.toString().toLowerCase().includes("listening")) {
        clearTimeout(t);
        resolve();
      }
    });
  });
}
