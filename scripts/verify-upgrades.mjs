// End-to-end verification suite for AMirror v0.5.0 upgrades:
//  1. Live proxy WebSocket / HMR upgrade tunneling
//  2. Universal full-stack shadow preview (Static HTML + Generic Node HTTP server)
//  3. Closed-loop UI self-verification (vcr_verify_ui: clean pass + broken page detection)
//  4. Visual PR Evidence Card HTML + Markdown export (vcr_export_pr_card)
//  5. Portable amirror CLI (`amirror init --host print` & `--help`)
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startLiveProxy } from "./live-proxy.mjs";
import { detectShadowAdapter, startShadowPreview } from "./shadow-preview.mjs";
import { writePrEvidenceCard } from "./pr-card.mjs";
import { LocalVcrService } from "../packages/service/dist/index.js";
import { callLocalService } from "../packages/service/dist/pipe-client.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "amirror-upgrades-"));
let passed = 0;

function ok(label) {
  passed++;
  console.log(`  [PASS] ${label}`);
}

try {
  // -------------------------------------------------------------------------
  // 1. Live Proxy WebSocket / HMR Upgrade Tunneling
  // -------------------------------------------------------------------------
  console.log("1. Testing WebSocket / HMR upgrade tunneling in live-proxy.mjs...");
  let wsReceivedOrigin = "";
  const wsUpstream = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<h1>WS App</h1>");
  });
  wsUpstream.on("upgrade", (req, socket) => {
    wsReceivedOrigin = String(req.headers.origin || "");
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    // Echo a simple unmasked text frame "hmr-ok"
    const payload = Buffer.from("hmr-ok", "utf8");
    const frame = Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
    socket.write(frame);
    socket.end();
  });
  await new Promise((r) => wsUpstream.listen(0, "127.0.0.1", r));
  const wsUpstreamOrigin = `http://127.0.0.1:${wsUpstream.address().port}`;
  const proxy = await startLiveProxy(wsUpstreamOrigin, { viewerOrigin: "http://127.0.0.1:45678" });

  try {
    const wsResult = await new Promise((resolve, reject) => {
      const sock = net.connect(proxy.port, "127.0.0.1", () => {
        sock.write(
          [
            "GET /__vite_hmr HTTP/1.1",
            `Host: 127.0.0.1:${proxy.port}`,
            `Origin: ${proxy.origin}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version: 13",
            "",
            "",
          ].join("\r\n"),
        );
      });
      const chunks = [];
      sock.on("data", (c) => chunks.push(c));
      sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      sock.on("error", reject);
    });
    assert.ok(wsResult.includes("101 Switching Protocols"), "Expected 101 upgrade via proxy");
    assert.ok(wsResult.includes("hmr-ok"), "Expected tunneled WebSocket frame payload");
    assert.equal(wsReceivedOrigin, wsUpstreamOrigin, "Expected WebSocket Origin rewritten to upstream");
    ok("WebSocket / HMR upgrade tunnel + Origin rewrite verified");
  } finally {
    await proxy.close();
    wsUpstream.close();
  }

  // -------------------------------------------------------------------------
  // 2. Universal Shadow Preview (Static HTML + Generic Node Full-Stack Server)
  // -------------------------------------------------------------------------
  console.log("2. Testing Universal Shadow Preview (Static & Node full-stack)...");
  // 2a. Static HTML project
  const staticDir = path.join(tempRoot, "static-site");
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><html><head><title>Orig</title></head><body><h1>Original Static</h1></body></html>");
  assert.equal(detectShadowAdapter(staticDir, new Map()).kind, "static");
  const staticShadow = await startShadowPreview(
    staticDir,
    new Map([["index.html", "<!doctype html><html><head><title>Mod</title></head><body><h1>Shadow Edited!</h1></body></html>"]]),
    "http://127.0.0.1:45678",
  );
  try {
    const html = await (await fetch(staticShadow.url)).text();
    assert.ok(html.includes("Shadow Edited!"), "Expected proposed static HTML in shadow");
    assert.ok(html.includes("test-ready"), "Expected telemetry bootstrap injected");
    assert.ok(fs.readFileSync(path.join(staticDir, "index.html"), "utf8").includes("Original Static"), "Original static file must stay untouched");
    ok("Static HTML universal shadow preview verified (original untouched)");
  } finally {
    staticShadow.close();
  }

  // 2b. Generic Node Full-Stack Server (not PostAI!)
  const nodeAppDir = path.join(tempRoot, "node-fullstack");
  fs.mkdirSync(nodeAppDir, { recursive: true });
  fs.writeFileSync(path.join(nodeAppDir, "package.json"), JSON.stringify({ name: "my-custom-app", type: "module" }));
  fs.writeFileSync(
    path.join(nodeAppDir, "server.js"),
    `import http from "node:http";
const srv = http.createServer((req, res) => {
  if (req.url === "/api/version") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ version: "original", db: process.env.DB }));
  }
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end("<!doctype html><html><head></head><body><h1>Original Node App</h1></body></html>");
});
srv.listen(Number(process.env.PORT || 0), "127.0.0.1");
`,
  );
  assert.equal(detectShadowAdapter(nodeAppDir, new Map()).kind, "node-server");
  const modifiedServerJs = fs
    .readFileSync(path.join(nodeAppDir, "server.js"), "utf8")
    .replace('"original"', '"shadow-v2"')
    .replace("Original Node App", "Shadow Node App v2");

  const nodeShadow = await startShadowPreview(
    nodeAppDir,
    new Map([["server.js", modifiedServerJs]]),
    "http://127.0.0.1:45678",
  );
  try {
    const pageHtml = await (await fetch(nodeShadow.url)).text();
    assert.ok(pageHtml.includes("Shadow Node App v2"), "Expected shadow server HTML");
    assert.ok(pageHtml.includes("test-api"), "Expected API telemetry injected");
    const apiJson = await (await fetch(new URL("api/version", nodeShadow.url))).json();
    assert.equal(apiJson.version, "shadow-v2");
    assert.equal(apiJson.db, ":memory:");
    const logs = nodeShadow.getLogs();
    assert.ok(logs.api.some((e) => e.path === "/api/version" && e.status === 200), "Expected /api/version logged in shadow API inspector");
    assert.ok(fs.readFileSync(path.join(nodeAppDir, "server.js"), "utf8").includes('"original"'), "Original server.js must stay untouched");
    ok("Generic Node full-stack shadow preview + :memory: DB + API inspector verified");
  } finally {
    nodeShadow.close();
  }

  // -------------------------------------------------------------------------
  // 3. Closed-Loop UI Self-Verification (vcr_verify_ui) & PR Evidence Card
  // -------------------------------------------------------------------------
  console.log("3. Testing vcr_verify_ui and PR Evidence Card export...");
  const storeDir = path.join(tempRoot, "store");
  const workspaceDir = path.join(tempRoot, "app-verify");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, "index.html"), "<h1>Verify fixture</h1>");
  const pipePath = process.platform === "win32" ? `\\\\.\\pipe\\amirror-upg-${randomUUID()}` : path.join(tempRoot, "vcr.sock");
  const service = new LocalVcrService({ storeDir, pipePath });
  await service.start();

  let pageMode = "clean";
  const verifyApp = http.createServer((req, res) => {
    if (req.url === "/missing.png") {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (pageMode === "clean") {
      res.end('<!doctype html><html><body style="margin:0;padding:24px"><h1 id="title">Checkout Ready</h1><button id="buy">Buy Now</button></body></html>');
    } else {
      res.end(
        '<!doctype html><html><body style="margin:0;padding:24px">' +
          '<h1 id="title">Checkout Broken</h1>' +
          '<div id="wide" style="width:2400px;height:40px;background:red">Overflow</div>' +
          '<img src="/missing.png" width="40" height="40">' +
          '<button id="empty-btn" style="width:30px;height:30px"></button>' +
          '<script>console.error("BOOM_CONSOLE_ERR");</script>' +
          "</body></html>",
      );
    }
  });
  await new Promise((r) => verifyApp.listen(0, "127.0.0.1", r));
  const verifyUrl = `http://127.0.0.1:${verifyApp.address().port}/`;

  try {
    // Capture baseline checkpoint
    const cap1 = await callLocalService("capture_page", { workspacePath: workspaceDir, url: verifyUrl, viewport: "desktop" }, { pipePath });
    assert.ok(cap1.ok, cap1.error);

    // Run verify_ui on clean page
    const cleanRes = await callLocalService(
      "verify_ui",
      { workspacePath: workspaceDir, url: verifyUrl, viewports: ["desktop", "mobile"] },
      { pipePath, timeoutMs: 45000 },
    );
    assert.ok(cleanRes.ok, cleanRes.error);
    assert.equal(cleanRes.result.passed, true, "Clean page should pass verify_ui");
    assert.equal(cleanRes.result.score, 100, "Clean page should score 100");
    ok("vcr_verify_ui passed cleanly (100/100) across desktop + mobile");

    // Switch to broken page + edit source + capture second checkpoint
    pageMode = "broken";
    fs.writeFileSync(path.join(workspaceDir, "index.html"), "<h1>Verify fixture v2</h1>");
    const cap2 = await callLocalService("capture_page", { workspacePath: workspaceDir, url: verifyUrl, viewport: "desktop" }, { pipePath });
    assert.ok(cap2.ok, cap2.error);

    const brokenRes = await callLocalService(
      "verify_ui",
      { workspacePath: workspaceDir, url: verifyUrl, viewports: ["desktop", "mobile"] },
      { pipePath, timeoutMs: 45000 },
    );
    assert.ok(brokenRes.ok, brokenRes.error);
    assert.equal(brokenRes.result.passed, false, "Broken page should fail verify_ui");
    const cats = new Set(brokenRes.result.issues.map((i) => i.category));
    assert.ok(cats.has("console"), "Should detect console error");
    assert.ok(cats.has("network"), "Should detect 404 image network error");
    assert.ok(cats.has("overflow"), "Should detect horizontal overflow");
    assert.ok(cats.has("broken_media"), "Should detect broken image");
    assert.ok(cats.has("a11y"), "Should detect empty unlabeled button");
    ok("vcr_verify_ui caught console, network, overflow, broken_media, and a11y faults");

    // 4. PR Evidence Card Export
    const timeline = cap2.result.checkpoints;
    const cmpRes = await callLocalService(
      "compare_checkpoints",
      {
        workspacePath: workspaceDir,
        beforeCheckpointId: timeline[0].id,
        afterCheckpointId: timeline[1].id,
      },
      { pipePath },
    );
    assert.ok(cmpRes.ok, cmpRes.error);
    const prOut = path.join(tempRoot, "pr-out");
    const card = writePrEvidenceCard({
      workspacePath: workspaceDir,
      beforeLabel: `#${timeline[0].seq}`,
      afterLabel: `#${timeline[1].seq}`,
      comparison: cmpRes.result,
      verifyReport: brokenRes.result,
      outDir: prOut,
    });
    assert.ok(fs.existsSync(card.htmlPath), "Expected amirror-pr-card.html");
    assert.ok(fs.existsSync(card.markdownPath), "Expected amirror-pr-summary.md");
    const htmlCard = fs.readFileSync(card.htmlPath, "utf8");
    assert.ok(htmlCard.includes("Split slider") && htmlCard.includes("data:image/png;base64,"), "Expected interactive slider + embedded PNGs");
    assert.ok(card.markdown.includes("AMirror Visual & Behavioral Diff") && card.markdown.includes("UI Verification"), "Expected PR Markdown summary");
    ok("Visual PR Evidence Card (HTML + GitHub Markdown) verified");
  } finally {
    verifyApp.close();
    await service.stop();
  }

  // -------------------------------------------------------------------------
  // 5. Portable amirror CLI smoke tests
  // -------------------------------------------------------------------------
  console.log("4. Testing portable amirror CLI...");
  const helpOut = execFileSync(process.execPath, ["scripts/amirror-cli.mjs", "--help"], { encoding: "utf8" });
  assert.ok(helpOut.includes("amirror init") && helpOut.includes("amirror verify") && helpOut.includes("amirror pr-card"));
  const initJson = JSON.parse(execFileSync(process.execPath, ["scripts/amirror-cli.mjs", "init", "--host", "print"], { encoding: "utf8" }));
  assert.ok(initJson.antigravity?.mcpServers?.amirror?.args?.[0]?.endsWith("server.js"));
  assert.ok(initJson.claudeCodeCommand.includes("claude mcp add amirror"));
  ok("Portable amirror CLI (`--help` & `init --host print`) verified");

  console.log(`\nALL ${passed} AMIRROR v0.5.0 UPGRADE CHECKS PASSED!`);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
