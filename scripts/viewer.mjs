// Local history viewer with zero-touch live proxy, full-stack source review, and isolated preview.
import {ask,normalizeProvider,providerLabel} from "./live-ask.mjs";
import {reviewQueue} from "./source-edits.mjs";
import {startShadowPreview,sweepStaleShadowDirs} from "./shadow-preview.mjs";
import {startLiveProxy} from "./live-proxy.mjs";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { execFile, spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { callLocalService } from "@vcr/service/client";

const serviceCli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "packages", "service", "dist", "cli.js");
async function ensureService() {
  try {
    const pong = await callLocalService("ping", {}, { timeoutMs: 600 });
    if (pong.ok) return;
  } catch {}
  if (!fs.existsSync(serviceCli)) return;
  const child = spawn(process.execPath, [serviceCli], { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
  child.unref();
  for (let i = 0; i < 15; i++) {
    await new Promise(r => setTimeout(r, 150));
    try { if ((await callLocalService("ping", {}, { timeoutMs: 500 })).ok) return; } catch {}
  }
}

const input = process.argv[2];
if (!input || !path.isAbsolute(input) || /^[\\/]{2}/.test(input)) {
  throw new Error("Usage: node scripts/viewer.mjs <absolute local workspace path>");
}
const workspacePath = fs.realpathSync(input);
const flag=process.argv.indexOf("--live");
const liveTarget=flag<0?"":process.argv[flag+1];
if(flag>=0 && (!/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(liveTarget)||new URL(liveTarget).origin!==liveTarget))
  throw Error("Provide a loopback origin with a port.");
const pFlag=process.argv.indexOf("--provider");
const provider=normalizeProvider(pFlag>=0?process.argv[pFlag+1]:undefined);
const aiLabel=providerLabel(provider);
const projectName=path.basename(workspacePath)||"Workspace";
let asking=false,askController=null;
const sourceEnabled=!!liveTarget && process.argv.includes("--source");
const canTest=sourceEnabled && (process.argv.includes("--shadow-preview") || process.argv.includes("--postai-preview") || !process.argv.includes("--no-shadow"));
const fullStack=sourceEnabled && (process.argv.includes("--fullstack") || canTest);
const queue=sourceEnabled ? reviewQueue(workspacePath, {fullStack}) : null;
let preview,building=false,liveProxy;
function stopPreview(){preview?.close();preview=undefined}
if(canTest)sweepStaleShadowDirs();
const panelFile = new URL("../packages/panel-ui/dist/panel.html", import.meta.url);
const liveUiFile = new URL("./live-ui.html", import.meta.url);
const porcelainCssFile = new URL("./porcelain.css", import.meta.url);
fs.accessSync(panelFile);
const fileCache = new Map();
function readCachedText(fileUrl) {
  const key = fileUrl.href;
  const stat = fs.statSync(fileUrl);
  const hit = fileCache.get(key);
  if (hit && hit.mtimeMs === stat.mtimeMs) return hit.content;
  const content = fs.readFileSync(fileUrl, "utf8");
  fileCache.set(key, { mtimeMs: stat.mtimeMs, content });
  return content;
}
const key = () => randomBytes(32).toString("base64url");
let launch = key();
const session = key();
let lastUsed = Date.now();

async function read(method, ids = {}) {
  const response = await callLocalService(method, { workspacePath, ...ids }, { timeoutMs: 55000 });
  if (!response.ok) throw new Error(response.error || "Review service unavailable");
  return { _meta: { panelOnlyData: { external: true, workspacePath, data: response.result, ...ids } } };
}

// This runs in the host page. The launch fragment never goes into HTTP logs or referrers.
async function host() {
  const banner = document.querySelector("p");
  const frame = document.querySelector("iframe");
  const fragment = location.hash.slice(1);
  history.replaceState(null, "", "/");
  const storage = "review.session";
  let token = sessionStorage.getItem(storage);
  async function post(url, bearer, data) {
    const res = await fetch(url, {
      method: "POST", credentials: "omit", redirect: "error",
      headers: { "Authorization": "Bearer " + bearer, "Content-Type": "application/json" },
      body: JSON.stringify(data)
    });
    if (res.status === 403) throw new Error("This link has expired. Start a new review window from the plugin.");
    if (!res.ok) throw new Error("Could not load the comparison. Check the local review service.");
    return res.json();
  }
  try {
    if (fragment) {
      token = (await post("/start", fragment, {})).token;
      sessionStorage.setItem(storage, token);
    }
    if (!token) throw new Error("Use the private link from the review launcher.");
    const initial = await post("/history", token, {});
    const send = msg => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...msg }, location.origin);
    window.addEventListener("message", async e => {
      if (e.source !== frame.contentWindow || e.origin !== location.origin || e.data?.jsonrpc !== "2.0") return;
      const { id, method, params } = e.data;
      if (method === "ui/notifications/initialized") {
        banner.hidden = true;
        return send({ method: "ui/notifications/tool-result", params: initial });
      }
      if (typeof id !== "number") return;
      try {
        if (method === "ui/initialize") {
          return send({ id, result: { protocolVersion: params.protocolVersion, hostCapabilities: {} } });
        }
        if (method !== "tools/call" || !["vcr_timeline", "vcr_compare"].includes(params.name))
          throw new Error("Use the panel to manage captures or attach a selection.");
        const result = await post(params.name === "vcr_timeline" ? "/history" : "/compare", token, params.arguments);
        send({ id, result });
      } catch (err) { send({ id, error: { code: -32000, message: err.message } }); }
    });
    frame.src = "/panel";
  } catch (err) { banner.textContent = err.message; }
}

const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AMirror</title>
<style>body{margin:0;background:#101319;color:#eff3fa;font:16px system-ui}
iframe{display:block;width:100%;height:100dvh;border:0}p{position:fixed;inset:40% 1rem auto;text-align:center}</style>
<p role="status">Opening AMirror…</p><iframe title="AMirror"></iframe>
<script>(${host.toString()})();</script></html>`;

await ensureService();
if (!liveTarget) {
  await read("list_checkpoints");
} else {
  await read("list_checkpoints").catch(() => {});
  liveProxy = await startLiveProxy(liveTarget);
}
const live = liveProxy ? liveProxy.origin : "";

let origin;
const server = http.createServer(async (req, res) => {
  const send = (status, body = "", type = "application/json") => {
    res.writeHead(status, {
      "Content-Type": type + "; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin", "Cross-Origin-Opener-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
        "base-uri 'none'; form-action 'none'; img-src data:; " +
        (req.url === "/panel" ? "frame-ancestors 'self'" : "frame-ancestors 'none'; frame-src 'self' "+(canTest?"http://127.0.0.1:*":live)+"; connect-src 'self'")
    });
    res.end(body);
  };
  if ("http://" + req.headers.host !== origin || (req.headers.origin && req.headers.origin !== origin))
    return send(403);
  try {
    if (req.method === "GET" && req.url === "/") return send(200, live ?
      readCachedText(liveUiFile)
        .replace("/* porcelain */",readCachedText(porcelainCssFile))
        .replace("__APP_ORIGIN__",live)
        .replace("__SOURCE_MODE__",String(!!queue))
        .replace("__TEST_MODE__",String(canTest))
        .replace("__FULLSTACK_MODE__",String(fullStack))
        .replaceAll("__PROVIDER_LABEL__",aiLabel)
        .replaceAll("__PROJECT_NAME__",projectName.replace(/[<>&"']/g,"")) : html, "text/html");
    if (req.method === "GET" && req.url === "/panel") return send(200, readCachedText(panelFile), "text/html");
    if (req.method !== "POST" || req.headers.origin !== origin ||
        req.headers["content-type"] !== "application/json") return send(403);
    if (req.url === "/start" && launch && req.headers.authorization === "Bearer " + launch) {
      if(process.argv.includes("--open")) console.log("Browser connected.");
      launch = null;
      lastUsed = Date.now();
      return send(200, JSON.stringify({token:session}));
    }
    if (req.headers.authorization !== "Bearer " + session) return send(403);
    lastUsed = Date.now();
    const historyRequest = req.url === "/history";
    if (live && req.url==="/ping") return send(200,"{}");
    if(queue && req.url==="/proposals")return send(200,JSON.stringify(queue.list()));
    const decision=queue && req.url==="/decision";
    const test=canTest && req.url==="/test";
    if(canTest && req.url==="/stop-test"){stopPreview();return send(200,"{}")}
    if(canTest && req.url==="/test-logs"){return send(200,JSON.stringify(preview?preview.getLogs():{api:[],backend:[]}))}
    if(live && req.url==="/cancel-ask"){
      if(askController){askController.abort();askController=null}
      return send(200,JSON.stringify({cancelled:true}));
    }
    const requestChange=live && req.url==="/ask";
    if (!historyRequest && req.url !== "/compare" && !requestChange && !decision && !test) return send(404);
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      body += chunk;
      if (body.length > (requestChange ? 20000 : 8192)) return send(413);
    }
    let ids;
    try { ids = JSON.parse(body || "{}"); } catch { return send(400); }
    if (historyRequest) return send(200, JSON.stringify(await read("list_checkpoints", {thumbnailIds:ids?.thumbnailIds})));
    if(test){
      if(building)return send(429);
      building=true;
      try{
        const previewFiles=queue.preview(ids.id);
        stopPreview();
        const candidate=await startShadowPreview(workspacePath,previewFiles,origin);
        preview=candidate;
        return send(200,JSON.stringify({url:preview.url,adapter:preview.adapter,adapterLabel:preview.adapterLabel}));
      }catch(error){return send(422,JSON.stringify({error:error.message.slice(0,500)}))}
      finally{building=false}
    }
    if(decision){
      if(building)return send(429);
      try{const item=queue.decide(ids.id,ids.action);stopPreview();return send(200,JSON.stringify(item))}
      catch(error){return send(409,JSON.stringify({error:error.message}))}
    }
    if(requestChange){
      if(asking)return send(429);
      asking=true;
      askController=new AbortController();
      try {
        const files=queue?queue.snapshot():undefined;
        const result=await ask(ids,files,{provider,fullStack,signal:askController.signal});
        return send(200,JSON.stringify(queue?queue.propose(files,ids,result):result));
      }catch(error){return send(422,JSON.stringify({error:error.message}))}
      finally {askController=null;asking=false}
    }
    const { beforeCheckpointId, afterCheckpointId } = ids ?? {};
    if (![beforeCheckpointId, afterCheckpointId].every(v => typeof v === "string" && /^[\w-]{1,128}$/.test(v)))
      return send(400);
    // Never relay a caller-supplied workspace, service method or arbitrary arguments.
    send(200, JSON.stringify(await read("compare_checkpoints", {beforeCheckpointId, afterCheckpointId})));
    if (process.argv.includes("--open")) console.log("Comparison delivered to browser.");
  } catch { send(503); }
});
server.listen(0, "127.0.0.1", () => {
  origin = "http://127.0.0.1:" + server.address().port;
  liveProxy?.setViewerOrigin(origin);
  const link = origin + "/#" + launch;
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ url: link, origin, workspacePath, live: liveTarget, proxyOrigin: live, source: !!queue, fullStack, test: canTest, provider: aiLabel }));
  } else if (!process.argv.includes("--open")) {
    console.log(link);
  }
  if (process.argv.includes("--open")) {
    const open = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
    execFile(open, [link], {windowsHide:true}, err => {
      if (err && launch && process.platform !== "win32") console.error("Open this local link:", link);
    });
    if (!process.argv.includes("--json")) {
      console.log("Review viewer running at " + origin + ". Close this process to stop sharing locally.");
    }
  }
});
function shutdown(){askController?.abort();stopPreview();liveProxy?.close();server.close()}
process.on("SIGTERM",shutdown);
process.on("SIGINT",shutdown);
process.on("exit",()=>{try{stopPreview()}catch{}});
setInterval(() => {
  if (Date.now() - lastUsed > (launch ? 15 : 120) * 60_000) shutdown();
}, 60_000).unref();
