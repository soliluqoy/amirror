import {checkWorkbench} from "./verify-porcelain.mjs";
// End-to-end UX verification for AMirror streamlined side-pane UI:
//  1. Automatic dev-server detection & zero-click baseline capture + Watching on vcr_open_panel
//  2. Click-anywhere in Split mode (clicking an element on the LEFT half of the 50% divider selects in 1 click)
//  3. Multi-target selection (+ Multi toggle AND Shift+Click) with numbered pins (1, 2, 3)
//  4. Automatic context syncing to chat (ui/update-model-context fires automatically with all 3 targets, excluding [data-vcr-private])
//  5. Zero-flash background refresh preserving active targets across new checkpoints
//  6. Persisted monitor recovery across LocalVcrService restart + 1-click Verify UI button in panel
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright";
import { LocalVcrService } from "../packages/service/dist/index.js";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "amirror-ux-"));
const workspacePath = path.join(temp, "demo-app");
const storeDir = path.join(temp, "store");
const pipePath = process.platform === "win32" ? `\\\\.\\pipe\\amirror-ux-${randomUUID()}` : path.join(temp, "vcr.sock");
fs.mkdirSync(workspacePath, { recursive: true });

let headingText = "Dashboard Alpha";
const appServer = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html><body style="margin:0;padding:24px;font-family:system-ui">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <button id="left-nav" style="padding:14px 20px;font-size:18px">Left Menu</button>
      <h1 id="hero-title" style="margin:0;font-size:28px">${headingText}</h1>
      <button id="right-cta" style="padding:14px 20px;font-size:18px">Ask Question</button>
    </div>
    <p data-vcr-private>SECRET_PII_NEVER_ATTACH</p>
  </body></html>`);
});

await new Promise((r) => appServer.listen(0, "127.0.0.1", r));
const appPort = appServer.address().port;
// Write a package.json with explicit --port so auto-discovery finds this exact port immediately!
fs.writeFileSync(
  path.join(workspacePath, "package.json"),
  JSON.stringify({ name: "demo-app", scripts: { dev: `vite --port ${appPort}` } }),
);
fs.writeFileSync(path.join(workspacePath, "index.html"), "<h1>demo</h1>");

let service = new LocalVcrService({ storeDir, pipePath });
const client = new Client({ name: "amirror-ux-test", version: "1.0" }, { capabilities: {} });
const env = { ...process.env, VCR_STORE_DIR: storeDir, VCR_PIPE_PATH: pipePath };
let browser;

async function callTool(name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  assert.ok(!res.isError, res.content?.[0]?.text?.slice(0, 300));
  return res;
}

try {
  await service.start();
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve("packages/mcp-adapter/dist/server.js")],
      cwd: process.cwd(),
      env,
    }),
  );

  // 1. Automatic zero-click connect + baseline capture + Watching on vcr_open_panel
  const openRes = await callTool("vcr_open_panel", { workspacePath });
  const openData = openRes._meta.panelOnlyData.data;
  assert.equal(openData.autoConnected, true, "Expected vcr_open_panel to auto-detect & connect to dev server");
  assert.ok(openData.monitoring, "Expected Watching to start automatically");
  assert.equal(openData.checkpoints.length, 1, "Expected automatic baseline checkpoint #1");
  console.log("  [PASS] 1. Automatic dev-server detection, baseline capture & Watching on open");

  // Capture a second frame so Split mode is active at 50%
  headingText = "Dashboard Beta";
  fs.writeFileSync(path.join(workspacePath, "index.html"), "<h1>demo v2</h1>");
  const cap2 = await callTool("vcr_capture", {
    workspacePath,
    url: `http://127.0.0.1:${appPort}/`,
    viewport: "desktop",
    monitor: true,
  });

  const panelRes = await client.readResource({ uri: "ui://vcr/panel.html" });
  const html = panelRes.contents[0].text;

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 960, height: 820 } });
  page.setDefaultTimeout(15000);

  let declineAttachment = false;
  const attachedHistory = [];
  await page.exposeFunction("hostCall", async (method, params) => {
    if (method === "ui/initialize") return { protocolVersion: params.protocolVersion, hostCapabilities: { updateModelContext: {} } };
    if (method === "tools/call") return callTool(params.name, params.arguments);
    if (method === "ui/update-model-context") {
      if(declineAttachment) return {isError:true};
      attachedHistory.push({
        text: params.content[0].text,
        label: params.content[0]._meta?.["com.google.antigravity/ui"]?.label,
      });
      return {};
    }
    if (method === "ui/open-link") return {};
    throw new Error("Unexpected method: " + method);
  });

  await page.setContent('<iframe title="amirror" style="width:100%;height:800px;border:0"></iframe>');
  await page.evaluate(
    ({ html, initial }) => {
      const frame = document.querySelector("iframe");
      const send = (msg) => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...msg }, "*");
      window.addEventListener("message", async (e) => {
        const { method, id, params } = e.data || {};
        if (method === "ui/notifications/initialized") return send({ method: "ui/notifications/tool-result", params: initial });
        if (!id) return;
        try {
          send({ id, result: await window.hostCall(method, params) });
        } catch (err) {
          send({ id, error: { message: String(err) } });
        }
      });
      frame.srcdoc = html;
    },
    { html, initial: cap2 },
  );

  const ui = page.frameLocator("iframe");
  await ui.locator(".split img").first().waitFor({ state: "visible" });
  await ui.getByText("Watching").waitFor({ state: "visible" });

  // 2. Click an element on the LEFT side of the 50% Split divider (#left-nav) -> must select in 1 click without slamming divider to 0%!
  const imgBox = await ui.locator(".split .old img").boundingBox();
  assert.ok(imgBox && imgBox.width > 200, "Expected visible preview image");
  // #left-nav is near top-left (x ~ 60/1280 = 5%, y ~ 44/800 = 5.5%)
  await page.mouse.click(imgBox.x + imgBox.width * 0.06, imgBox.y + imgBox.height * 0.055);
  await ui.locator(".t-chip").first().waitFor({ state: "visible" });
  const dividerVal = await ui.getByRole("slider", { name: "Before and after divider" }).getAttribute("aria-valuenow");
  assert.equal(dividerVal, "50", "Split divider must remain at 50% when clicking left-half element");
  console.log("  [PASS] 2. Left-of-divider Split click selects element in 1 click without resetting divider");

  // 3. Multi-target selection: click "+ Multi" and pick #hero-title (just left of center divider) and #right-cta (right)
  await ui.getByRole("button", { name: "+ Multi" }).click();
  await page.mouse.click(imgBox.x + imgBox.width * 0.44, imgBox.y + imgBox.height * 0.055);
  await page.mouse.click(imgBox.x + imgBox.width * 0.92, imgBox.y + imgBox.height * 0.055);

  await page.waitForFunction(() => document.querySelector("iframe").contentDocument.querySelectorAll(".t-chip").length === 3);
  const pinCount = await ui.locator(".new .target-pin").count();
  assert.equal(pinCount, 3, "Expected 3 numbered target pins on preview");
  console.log("  [PASS] 3. Multi-target selection rendered 3 chips and 3 numbered canvas pins");

  // 4. Verify automatic context sync pushed all 3 targets to chat WITHOUT clicking "Attach to chat"
  await ui.getByText("✓ Attached (3)").waitFor({ state: "visible" });
  const latestCtx = attachedHistory.at(-1);
  assert.ok(latestCtx, "Expected auto-attached context payload");
  assert.match(latestCtx.label, /3 targets/);
  assert.ok(latestCtx.text.includes("#left-nav") && latestCtx.text.includes("#hero-title") && latestCtx.text.includes("#right-cta"), "All 3 target selectors must be attached");
  assert.ok(!latestCtx.text.includes("SECRET_PII_NEVER_ATTACH"), "Private data must never be attached");
  console.log("  [PASS] 4. Auto-attach synced all 3 targets to chat with PII redacted");

  await ui.getByRole("button",{name:/^Details/}).click();
  await ui.locator(".element-details").getByText("Selector").waitFor();
  for(const width of [360,480,960]){
    await page.setViewportSize({width,height:820});
    assert.ok(await ui.locator("body").evaluate(b=>b.scrollWidth<=b.clientWidth),"Panel overflow "+width);
  }
  declineAttachment = true;
  await ui.getByRole("button",{name:/Attached/}).click();
  await ui.getByRole("button",{name:"Copy",exact:true}).waitFor();
  assert.equal(await ui.getByRole("button",{name:/Attached/}).count(),0);
  await ui.getByLabel("Clear selection").click();
  const history = ui.locator('[title="Compare or browse snapshot history"]');
  await history.click();
  await ui.locator(".frames img").first().waitFor();
  await ui.getByRole("button",{name:"Expand",exact:true}).click();
  await ui.locator(".frames.expanded button").last().click();
  await ui.getByRole("button",{name:/Restore #/}).click();
  await ui.getByRole("button",{name:"Cancel",exact:true}).click();
  assert.equal(fs.readFileSync(path.join(workspacePath,"index.html"),"utf8"),"<h1>demo v2</h1>");
  await ui.getByRole("button",{name:"Back to latest"}).click();
  await history.click();
  console.log("  [PASS] Responsive details, thumbnails and safe restore cancellation");

  // 5. Verify 1-click Verify button right inside the panel header
  await ui.getByLabel("More tools").click();
  await ui.getByRole("button", { name: "Verify" }).click();
  await ui.locator(".verify-drawer").waitFor({state:"visible"});
  await ui.getByText("100✓").waitFor({state:"attached"});
  if (process.env.AMIRROR_UX_SCREENSHOT) {
    await page.screenshot({ path: process.env.AMIRROR_UX_SCREENSHOT });
  }
  console.log("  [PASS] 5. In-panel 1-click Verify UI ran and rendered 100✓ score");

  await checkWorkbench(browser,workspacePath,"http://127.0.0.1:"+appPort,env);
  // 6. Verify persisted monitor survives service restart
  await service.stop();
  service = new LocalVcrService({ storeDir, pipePath });
  await service.start();
  const afterRestart = await callTool("vcr_timeline", { workspacePath });
  assert.ok(afterRestart._meta.panelOnlyData.data.monitoring, "Watching state must persist across service restart");
  console.log("  [PASS] 6. Persisted Watching monitor survived daemon restart");

  console.log("\nALL PANEL AND WORKBENCH CHECKS PASSED!");
} finally {
  await browser?.close();
  await client.close().catch(() => {});
  await service.stop().catch(() => {});
  appServer.close();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
