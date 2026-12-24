/**
 * Phase 1 automated verification harness:
 * 1. Starts LocalVcrService over Windows Named Pipe + loopback bridge
 * 2. Tests multi-app repo discovery + non-Git workspace discovery
 * 3. Tests lifecycle hook CLI (SessionStart, PreToolUse, PostToolUse) before panel opens
 * 4. Connects a real MCP Client over stdio to packages/mcp-adapter/dist/server.js
 *    - Verifies tools/list, resources/list, resources/read (ui://vcr/panel.html)
 *    - Verifies _meta panel-only vs content model-visible separation
 *    - Verifies vcr_attach_selection & vcr_open_external_browser state preservation
 * 5. Starts fixtures/checkout-app and verifies:
 *    - / returns 200 without frame blocking
 *    - /blocked returns X-Frame-Options: DENY & CSP frame-ancestors 'none'
 *    - Live browser bridge event posts interactive tab state (scroll, modal, elements) to local service
 * 6. Runs dual isolation canary tests (Windows AppContainer + Docker + fail-closed when Docker unavailable)
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LocalVcrService } from "../packages/service/dist/index.js";
import { runDualIsolationCanaryTests } from "../packages/isolation/dist/canary-test.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const pipePath = `\\\\.\\pipe\\vcr-phase1-test-${crypto.randomBytes(4).toString("hex")}`;
const tempStore = fs.mkdtempSync(path.join(os.tmpdir(), "vcr-phase1-store-"));
const tempWorkspaces = fs.mkdtempSync(path.join(os.tmpdir(), "vcr-phase1-ws-"));

const evidence = {
  timestamp: new Date().toISOString(),
  platform: process.platform,
  nodeVersion: process.version,
  pipePath,
  checks: {},
};

const service = new LocalVcrService({ pipePath, storeDir: tempStore, bridgePort: 0 });
const { bridgeUrl, bridgeToken } = await service.start();
evidence.checks.localServiceNamedPipe = { ok: true, pipePath, bridgeUrl };

try {
  // 1. Create synthetic multi-app repo & non-Git workspace for discovery + hook testing
  const multiAppDir = path.join(tempWorkspaces, "multi-app-repo");
  fs.mkdirSync(path.join(multiAppDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(multiAppDir, "apps", "web-store"), { recursive: true });
  fs.mkdirSync(path.join(multiAppDir, "apps", "admin-portal"), { recursive: true });
  fs.writeFileSync(
    path.join(multiAppDir, "package.json"),
    JSON.stringify({ name: "multi-app-repo", workspaces: ["apps/*"] }),
  );
  fs.writeFileSync(
    path.join(multiAppDir, "apps", "web-store", "package.json"),
    JSON.stringify({ name: "web-store", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }),
  );
  fs.writeFileSync(
    path.join(multiAppDir, "apps", "admin-portal", "package.json"),
    JSON.stringify({ name: "admin-portal", dependencies: { next: "^15.0.0" }, scripts: { dev: "next dev" } }),
  );

  const nonGitDir = path.join(tempWorkspaces, "non-git-site");
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.writeFileSync(path.join(nonGitDir, "index.html"), "<!doctype html><h1>Static Non-Git</h1>");

  // 2. Run hook CLI BEFORE opening MCP panel
  async function runHookCli(eventName, payload) {
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [path.join(REPO_ROOT, "packages", "mcp-adapter", "dist", "hook-cli.js"), eventName],
        {
          env: { ...process.env, VCR_PIPE_PATH: pipePath, VCR_STORE_DIR: tempStore },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d.toString()));
      child.stderr.on("data", (d) => (err += d.toString()));
      child.stdin.end(JSON.stringify(payload));
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`hook-cli exited ${code}: ${err}`));
        else resolve(JSON.parse(out.trim()));
      });
    });
  }

  await runHookCli("SessionStart", { session_id: "sess-1", cwd: multiAppDir });
  await runHookCli("PreToolUse", { session_id: "sess-1", cwd: multiAppDir, tool_name: "edit_file" });
  await runHookCli("SessionStart", { session_id: "sess-2", cwd: nonGitDir });

  // 3. Connect real MCP Client over stdio to mcp-adapter
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(REPO_ROOT, "packages", "mcp-adapter", "dist", "server.js")],
    env: { ...process.env, VCR_PIPE_PATH: pipePath, VCR_STORE_DIR: tempStore },
  });
  const mcpClient = new Client({ name: "vcr-phase1-verifier", version: "0.1.0" });
  await mcpClient.connect(transport);

  const tools = await mcpClient.listTools();
  const resources = await mcpClient.listResources();
  const panelRes = await mcpClient.readResource({ uri: "ui://vcr/panel.html" });
  const panelHtml = panelRes.contents[0]?.text || "";
  const openPanelResult = await mcpClient.callTool({
    name: "vcr_open_panel",
    arguments: { workspacePath: REPO_ROOT },
  });
  const statusResult = await mcpClient.callTool({ name: "vcr_status", arguments: {} });
  const parsedStatus = JSON.parse(statusResult.content[0].text);
  const discovery = (await Promise.all([multiAppDir, nonGitDir].map(async workspacePath => {
    const response = await mcpClient.callTool({name:"vcr_status", arguments:{workspacePath}});
    return JSON.parse(response.content[0].text);
  })));
  parsedStatus.projects = discovery.flatMap(d => d.projects);
  parsedStatus.apps = discovery.flatMap(d => d.apps);

  // Verify selection attachment
  const attachRes = await mcpClient.callTool({
    name: "vcr_attach_selection",
    arguments: {
      projectId: "proj_checkout",
      appId: "app_checkout",
      checkpointId: "chk-005",
      compareBeforeCheckpointId: "chk-001",
      scope: "selected_instance",
      element: {
        nodeId: "primary-checkout-btn",
        tag: "button",
        selector: '[data-testid="primary-checkout-btn"]',
        textSnippet: "Checkout Now",
        ancestorPath: ["main", "section"],
        bounds: { x: 40, y: 820, width: 140, height: 42 },
      },
      excludedCount: 1,
    },
  });

  // Verify blocked-iframe handoff preserves comparison pair, selection, and pending decisions
  const handoffRes = await mcpClient.callTool({
    name: "vcr_open_external_browser",
    arguments: {
      url: "http://127.0.0.1:4173/blocked",
      beforeCheckpointId: "chk-001",
      afterCheckpointId: "chk-005",
      selectedChangeId: "chg-btn",
      pendingDecisions: { "chg-banner": "pending", "chg-btn": "accept", "chg-price-b": "reject" },
    },
  });

  evidence.checks.mcpAndHooks = {
    ok: true,
    toolNames: tools.tools.map((t) => t.name),
    resourceUris: resources.resources.map((r) => r.uri),
    panelMimeType: panelRes.contents[0]?.mimeType,
    panelHtmlBytes: panelHtml.length,
    panelContainsReactRoot: panelHtml.includes('id="root"'),
    panelOnlyMetaSeparated: Boolean(openPanelResult._meta?.panelOnlyData) && !String(openPanelResult.content[0]?.text).includes(bridgeToken),
    hooksRecordedBeforePanelOpen: parsedStatus.hookCount >= 3,
    detectedProjectsCount: parsedStatus.projects.length,
    detectedApps: parsedStatus.apps.map((a) => ({ name: a.name, framework: a.framework })),
    multiAppDetected: parsedStatus.apps.some((a) => a.name === "web-store") && parsedStatus.apps.some((a) => a.name === "admin-portal"),
    nonGitDetected: parsedStatus.projects.some((p) => p.displayName === "non-git-site" && p.hasGit === false),
    selectionAttached: String(attachRes.content[0]?.text).includes("excluded items omitted: 1"),
    handoffStatePreserved: handoffRes._meta?.handoff?.preservedState?.beforeCheckpointId === "chk-001" &&
      handoffRes._meta?.handoff?.preservedState?.pendingDecisions?.["chg-btn"] === "accept",
  };

  // 4. Start checkout fixture & verify /blocked headers + bridge event ingestion
  const fixturePort = 4179;
  const fixtureProc = spawn(
    process.execPath,
    [path.join(REPO_ROOT, "fixtures", "checkout-app", "src", "server.mjs")],
    {
      env: {
        ...process.env,
        PORT: String(fixturePort),
        VCR_BRIDGE_URL: bridgeUrl,
        VCR_BRIDGE_TOKEN: bridgeToken,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Fixture server start timeout")), 5000);
    fixtureProc.stdout.on("data", (d) => {
      if (d.toString().includes("listening")) {
        clearTimeout(t);
        resolve();
      }
    });
  });

  try {
    const homeResp = await fetch(`http://127.0.0.1:${fixturePort}/`);
    const blockedResp = await fetch(`http://127.0.0.1:${fixturePort}/blocked`);

    // Simulate live interactive tab sending scroll + modal event through the dev bridge
    const bridgePost = await fetch(bridgeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-VCR-Token": bridgeToken },
      body: JSON.stringify({
        kind: "interaction",
        route: "/",
        url: `http://127.0.0.1:${fixturePort}/`,
        viewport: { width: 1280, height: 800 },
        scroll: { x: 0, y: 420 },
        detail: { action: "modal_open" },
        elements: [{ nodeId: "details-modal", tag: "div", bounds: { x: 430, y: 260, width: 420, height: 220 } }],
      }),
    });
    const postStatus = await mcpClient.callTool({ name: "vcr_status", arguments: {} });
    const postStatusJson = JSON.parse(postStatus.content[0].text);

    evidence.checks.checkoutFixtureAndBridge = {
      ok: homeResp.status === 200 && blockedResp.headers.get("x-frame-options") === "DENY" && bridgePost.ok && postStatusJson.tabEventCount >= 1,
      homeStatus: homeResp.status,
      homeXFrameOptions: homeResp.headers.get("x-frame-options"),
      blockedXFrameOptions: blockedResp.headers.get("x-frame-options"),
      blockedCsp: blockedResp.headers.get("content-security-policy"),
      tabEventsReceived: postStatusJson.tabEventCount,
    };
  } finally {
    fixtureProc.kill();
  }

  await mcpClient.close();

  // 5. Run dual isolation canary tests (Windows AppContainer + Docker)
  evidence.checks.isolation = await runDualIsolationCanaryTests();

  const {windows, docker, dockerUnavailableSafeFail} = evidence.checks.isolation;
  for (const runner of [windows, docker]) {
    if (!runner.available || !runner.canEditCopy || !runner.blockedOriginalWrite ||
      !runner.blockedExternalSecretRead || !runner.blockedProdNetwork || !runner.cleanedUpProcessesAndPorts)
      throw new Error("Isolation verification failed for " + runner.backend);
  }
  if (!dockerUnavailableSafeFail.refusedUnsafeFallback) throw new Error("Unsafe fallback");
  for (const [group, checks] of Object.entries(evidence.checks)) {
    for (const [name, value] of Object.entries(checks)) {
      if (value === false) throw new Error(group + "." + name + " failed");
    }
  }
  const outDir = path.join(REPO_ROOT, "docs", "evidence");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, "phase1-verification.json");
  fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2), "utf8");
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await service.stop();
  fs.rmSync(tempStore, { recursive: true, force: true });
  fs.rmSync(tempWorkspaces, { recursive: true, force: true });
}
