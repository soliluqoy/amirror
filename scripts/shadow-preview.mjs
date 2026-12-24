// Universal full-stack shadow preview runner for AMirror.
// Supports:
//  1. PostAI fast in-memory esbuild + :memory: SQLite runner (backward-compatible fast path)
//  2. Static HTML/JS/CSS workspaces (zero-build instant shadow preview)
//  3. Vite / Next.js / Astro / SvelteKit / Wrangler (Cloudflare Workers) / generic Node dev servers
//     running out of a disposable temp shadow directory with node_modules junction, safe env, and
//     a telemetry-instrumented loopback reverse proxy (API + JS error + server stderr inspector).
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startPreview as startPostaiPreview } from "./postai-preview.mjs";

const SKIP_COPY_DIRS = new Set([
  ".git",
  ".vcr-tmp",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".wrangler",
  "out",
  "coverage",
  ".cache",
  "vendor",
]);

const BLOCKED_COPY_FILES =
  /(^|\/)(?:\.env(?:\.|$)|.*\.db(?:-wal|-shm)?$|.*\.sqlite3?$|.*\.(?:pem|key|p12|pfx|jks)$|__vcr_live\.html$|package-lock\.json$|pnpm-lock\.yaml$|yarn\.lock$)/i;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
};

function readPackageJson(root) {
  try {
    const pkgPath = path.join(root, "package.json");
    if (!fs.existsSync(pkgPath)) return null;
    return JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  } catch {
    return null;
  }
}

export function detectShadowAdapter(root, files) {
  const pkg = readPackageJson(root);
  if (pkg?.name === "postai-website" && files?.has("src.jsx")) {
    return { kind: "postai", label: "PostAI (esbuild + :memory: SQLite)", pkg };
  }

  const allDeps = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.devDependencies ?? {}),
  };
  const scripts = pkg?.scripts ?? {};

  if (
    allDeps.wrangler ||
    fs.existsSync(path.join(root, "wrangler.jsonc")) ||
    fs.existsSync(path.join(root, "wrangler.json")) ||
    fs.existsSync(path.join(root, "wrangler.toml"))
  ) {
    return { kind: "wrangler", label: "Cloudflare Workers (local shadow)", pkg };
  }
  if (allDeps.next) {
    return { kind: "next", label: "Next.js (shadow dev server)", pkg };
  }
  if (allDeps.vite || allDeps["@vitejs/plugin-react"] || allDeps.astro || allDeps["@sveltejs/kit"]) {
    const fw = allDeps.astro ? "Astro" : allDeps["@sveltejs/kit"] ? "SvelteKit" : "Vite";
    return { kind: "vite", label: `${fw} (shadow dev server)`, pkg };
  }
  if (scripts.dev || scripts.start) {
    return { kind: "npm-script", label: "Node dev server (shadow)", pkg };
  }
  if (fs.existsSync(path.join(root, "server.js")) || fs.existsSync(path.join(root, "server.mjs"))) {
    return { kind: "node-server", label: "Node server (shadow)", pkg };
  }
  if (fs.existsSync(path.join(root, "index.html")) || fs.existsSync(path.join(root, "public", "index.html"))) {
    return { kind: "static", label: "Static HTML (shadow)", pkg };
  }
  return { kind: "static", label: "Static workspace (shadow)", pkg };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function materializeShadowWorkspace(root, files) {
  const rootReal = fs.realpathSync(root);
  const shadowDir = fs.mkdtempSync(path.join(os.tmpdir(), "amirror-shadow-"));
  let copiedBytes = 0;
  const MAX_COPY_BYTES = 32_000_000;

  function copyTree(srcDir, relBase, depth) {
    if (depth > 7 || copiedBytes > MAX_COPY_BYTES) return;
    let entries;
    try {
      entries = fs.readdirSync(srcDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of entries) {
      if (item.isSymbolicLink()) continue;
      const name = item.name;
      const rel = relBase ? `${relBase}/${name}` : name;
      if (item.isDirectory()) {
        if (SKIP_COPY_DIRS.has(name) || (depth === 0 && name.startsWith("."))) continue;
        copyTree(path.join(srcDir, name), rel, depth + 1);
        continue;
      }
      if (!item.isFile()) continue;
      if (BLOCKED_COPY_FILES.test(rel)) continue;
      if (files?.has(rel)) continue;
      const srcFile = path.join(srcDir, name);
      try {
        const stat = fs.lstatSync(srcFile);
        if (stat.size > 4_000_000 || stat.nlink !== 1) continue;
        copiedBytes += stat.size;
        if (copiedBytes > MAX_COPY_BYTES) return;
        const destFile = path.join(shadowDir, rel);
        fs.mkdirSync(path.dirname(destFile), { recursive: true });
        fs.copyFileSync(srcFile, destFile);
      } catch {
        // skip unreadable/transient files
      }
    }
  }

  try {
    copyTree(rootReal, "", 0);

    // Apply all proposed files over the shadow workspace
    if (files) {
      for (const [rel, content] of files) {
        const safeRel = String(rel).replaceAll("\\", "/");
        if (safeRel.includes("..") || path.isAbsolute(safeRel)) continue;
        const dest = path.resolve(shadowDir, safeRel);
        if (!dest.startsWith(shadowDir + path.sep)) continue;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content, "utf8");
      }
    }

    // Link node_modules read-only via junction/symlink so startup is instant
    const realNm = path.join(rootReal, "node_modules");
    if (fs.existsSync(realNm)) {
      fs.symlinkSync(
        fs.realpathSync(realNm),
        path.join(shadowDir, "node_modules"),
        process.platform === "win32" ? "junction" : "dir",
      );
    }
    return shadowDir;
  } catch (err) {
    fs.rmSync(shadowDir, { recursive: true, force: true });
    throw err;
  }
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 4000,
      });
    } else {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // best effort
    }
  }
}

function telemetryBootstrapScript() {
  return `<script>(function(){
try{
  const origFetch=window.fetch.bind(window);
  window.fetch=async function(input,init){
    const urlStr=typeof input==="string"?input:(input&&input.url)||"";
    const method=String((init&&init.method)||(input&&input.method)||"GET").toUpperCase();
    let apiPath=urlStr;
    try{const u=new URL(urlStr,location.href);apiPath=u.pathname+u.search;}catch{}
    const t0=performance.now();
    try{
      const res=await origFetch(input,init);
      if(apiPath.startsWith("/api/")||res.status>=400){
        parent.postMessage({type:"test-api",method,path:apiPath,status:res.status,ms:Math.round(performance.now()-t0)},"*");
      }
      return res;
    }catch(err){
      parent.postMessage({type:"test-api",method,path:apiPath,status:0,ms:Math.round(performance.now()-t0),error:String(err&&err.message||err).slice(0,160)},"*");
      throw err;
    }
  };
  window.addEventListener("error",function(e){
    parent.postMessage({type:"test-error",message:String((e&&e.message)||"Runtime error").slice(0,200)},"*");
  });
  window.addEventListener("unhandledrejection",function(e){
    parent.postMessage({type:"test-error",message:String((e&&e.reason&&e.reason.message)||(e&&e.reason)||"Unhandled rejection").slice(0,200)},"*");
  });
  if(document.readyState==="complete"){parent.postMessage({type:"test-ready"},"*");}
  else{window.addEventListener("load",function(){parent.postMessage({type:"test-ready"},"*");});}
}catch{}
})();</script>`;
}

function injectTelemetryIntoHtml(html) {
  const snippet = telemetryBootstrapScript();
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => m + snippet);
  }
  return snippet + html;
}

async function waitForHttpReady(url, child, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`Shadow server exited prematurely (code ${child.exitCode}).`);
    }
    try {
      const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(800) });
      if (res.status > 0) return;
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 180));
  }
  throw new Error(`Shadow server did not become ready within ${Math.round(timeoutMs / 1000)}s.`);
}

async function startStaticShadow(shadowDir, viewerOrigin, adapter) {
  const staticRoot =
    fs.existsSync(path.join(shadowDir, "index.html")) || !fs.existsSync(path.join(shadowDir, "public", "index.html"))
      ? shadowDir
      : path.join(shadowDir, "public");
  const prefix = "/" + randomBytes(16).toString("hex") + "/";
  const apiLogs = [];
  const backendLogs = [];
  let closed = false;

  const server = http.createServer((req, res) => {
    const rawUrl = req.url || "/";
    if (!rawUrl.startsWith(prefix)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const cleanRel = decodeURIComponent(rawUrl.slice(prefix.length).split("?")[0] || "index.html");
    const targetPath = path.resolve(staticRoot, cleanRel || "index.html");
    if (!targetPath.startsWith(staticRoot)) {
      res.writeHead(403);
      res.end();
      return;
    }
    const finalFile =
      fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()
        ? path.join(targetPath, "index.html")
        : targetPath;

    if (!fs.existsSync(finalFile) || !fs.statSync(finalFile).isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }

    const ext = path.extname(finalFile).toLowerCase();
    const mime = MIME_TYPES[ext] || "application/octet-stream";
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (viewerOrigin) {
      res.setHeader("Content-Security-Policy", `frame-ancestors ${viewerOrigin}`);
    }
    res.setHeader("Content-Type", mime);
    if (ext === ".html" || ext === ".htm") {
      const html = injectTelemetryIntoHtml(fs.readFileSync(finalFile, "utf8"));
      res.end(html);
      return;
    }
    res.end(fs.readFileSync(finalFile));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}${prefix}`;

  return {
    url,
    adapter: adapter.kind,
    adapterLabel: adapter.label,
    getLogs: () => ({ api: [...apiLogs], backend: [...backendLogs] }),
    close() {
      if (closed) return;
      closed = true;
      server.close();
      server.closeAllConnections?.();
      try {
        fs.rmSync(shadowDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
      } catch {
        // best effort
      }
    },
  };
}

function buildSpawnSpec(adapter, shadowDir, port) {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
  const binDir = path.join(shadowDir, "node_modules", ".bin");
  const binOf = (name) => {
    const exe = process.platform === "win32" ? `${name}.cmd` : name;
    const local = path.join(binDir, exe);
    return fs.existsSync(local) ? local : null;
  };

  if (adapter.kind === "vite") {
    const viteBin = binOf("vite");
    if (viteBin) return { cmd: viteBin, args: ["--port", String(port), "--host", "127.0.0.1", "--strictPort"] };
    return { cmd: npxCmd, args: ["--no-install", "vite", "--port", String(port), "--host", "127.0.0.1", "--strictPort"] };
  }
  if (adapter.kind === "next") {
    const nextBin = binOf("next");
    if (nextBin) return { cmd: nextBin, args: ["dev", "-p", String(port), "-H", "127.0.0.1"] };
    return { cmd: npxCmd, args: ["--no-install", "next", "dev", "-p", String(port), "-H", "127.0.0.1"] };
  }
  if (adapter.kind === "wrangler") {
    const wranglerBin = binOf("wrangler");
    if (wranglerBin) return { cmd: wranglerBin, args: ["dev", "--port", String(port), "--ip", "127.0.0.1", "--local"] };
    return { cmd: npxCmd, args: ["--no-install", "wrangler", "dev", "--port", String(port), "--ip", "127.0.0.1", "--local"] };
  }
  if (adapter.kind === "node-server") {
    const entry = fs.existsSync(path.join(shadowDir, "server.js")) ? "server.js" : "server.mjs";
    return { cmd: process.execPath, args: [path.join(shadowDir, entry)] };
  }
  const scriptName = adapter.pkg?.scripts?.dev ? "dev" : "start";
  return { cmd: npmCmd, args: ["run", scriptName] };
}

async function startDevServerShadow(shadowDir, viewerOrigin, adapter) {
  const upstreamPort = await getFreePort();
  const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;
  const spec = buildSpawnSpec(adapter, shadowDir, upstreamPort);
  const apiLogs = [];
  const backendLogs = [];
  let closed = false;

  const pushLog = (chunk) => {
    const text = String(chunk).trim();
    if (!text) return;
    backendLogs.push(text.slice(0, 600));
    if (backendLogs.length > 50) backendLogs.shift();
  };

  // Minimal safe environment: no inherited secrets/tokens, ephemeral DB flags set
  const safeEnv = {
    PATH: process.env.PATH || "",
    SystemRoot: process.env.SystemRoot || "",
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    HOME: process.env.HOME || process.env.USERPROFILE || os.tmpdir(),
    USERPROFILE: process.env.USERPROFILE || process.env.HOME || os.tmpdir(),
    PORT: String(upstreamPort),
    HOST: "127.0.0.1",
    DB: ":memory:",
    DATABASE_URL: "file::memory:?cache=shared",
    SEED: "1",
    AMIRROR_SHADOW: "1",
    NODE_ENV: "development",
  };

  const child = spawn(spec.cmd, spec.args, {
    cwd: shadowDir,
    env: safeEnv,
    windowsHide: true,
    shell: process.platform === "win32" && /\.cmd$/i.test(spec.cmd),
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", pushLog);
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (d) => {
    const line = String(d);
    if (/error|exception|failed/i.test(line)) pushLog(line);
  });

  try {
    await waitForHttpReady(upstreamOrigin + "/", child, 18000);
  } catch (err) {
    killProcessTree(child);
    try {
      fs.rmSync(shadowDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
    } catch {}
    const detail = backendLogs.slice(-3).join(" | ");
    throw new Error(`${err.message}${detail ? " " + detail : ""}`);
  }

  let proxyOrigin = "";
  const proxyServer = http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const rawUrl = req.url || "/";
    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, If-None-Match",
      });
      res.end();
      return;
    }
    const t0 = Date.now();
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (!v) continue;
        const low = k.toLowerCase();
        if (["host", "connection", "content-length", "accept-encoding"].includes(low)) continue;
        headers.set(low, Array.isArray(v) ? v.join(",") : String(v));
      }
      const hasBody = !["GET", "HEAD"].includes(method) && (req.headers["content-length"] !== "0" || req.headers["transfer-encoding"]);
      const up = await fetch(upstreamOrigin + rawUrl, {
        method,
        headers,
        redirect: "manual",
        ...(hasBody ? { body: req, duplex: "half" } : {}),
      });
      const ct = up.headers.get("content-type") || "";
      if (rawUrl.startsWith("/api/") || up.status >= 400) {
        apiLogs.push({ method, path: rawUrl, status: up.status, ms: Date.now() - t0, time: Date.now() });
        if (apiLogs.length > 60) apiLogs.shift();
      }
      for (const [k, v] of up.headers.entries()) {
        const low = k.toLowerCase();
        if (["x-frame-options", "content-security-policy", "content-encoding", "content-length", "transfer-encoding", "connection"].includes(low)) {
          continue;
        }
        res.setHeader(low, v);
      }
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Access-Control-Allow-Origin", "*");
      if (viewerOrigin) {
        res.setHeader("Content-Security-Policy", `frame-ancestors ${viewerOrigin}`);
      }
      res.statusCode = up.status;
      const buf = Buffer.from(await up.arrayBuffer());
      if (ct.includes("text/html")) {
        res.end(injectTelemetryIntoHtml(buf.toString("utf8")));
      } else {
        res.end(buf);
      }
    } catch (err) {
      apiLogs.push({
        method,
        path: rawUrl,
        status: 502,
        ms: Date.now() - t0,
        error: String(err?.message || "Shadow upstream error").slice(0, 160),
        time: Date.now(),
      });
      if (apiLogs.length > 60) apiLogs.shift();
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Shadow upstream unreachable" }));
      }
    }
  });

  await new Promise((resolve, reject) => {
    proxyServer.once("error", reject);
    proxyServer.listen(0, "127.0.0.1", () => resolve());
  });
  proxyOrigin = `http://127.0.0.1:${proxyServer.address().port}`;

  return {
    url: proxyOrigin + "/",
    adapter: adapter.kind,
    adapterLabel: adapter.label,
    getLogs: () => ({ api: [...apiLogs], backend: [...backendLogs] }),
    close() {
      if (closed) return;
      closed = true;
      proxyServer.close();
      proxyServer.closeAllConnections?.();
      killProcessTree(child);
      setTimeout(() => {
        try {
          fs.rmSync(shadowDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
        } catch {
          // best effort
        }
      }, 200).unref();
    },
  };
}

/**
 * Starts an isolated full-stack shadow preview for ANY supported local web workspace.
 * Keeps the user's real workspace and database completely untouched.
 */
export async function startShadowPreview(root, files, viewerOrigin) {
  const adapter = detectShadowAdapter(root, files);
  if (adapter.kind === "postai") {
    const res = await startPostaiPreview(root, files, viewerOrigin);
    return { ...res, adapter: "postai", adapterLabel: adapter.label };
  }
  const shadowDir = materializeShadowWorkspace(root, files);
  if (adapter.kind === "static") {
    return startStaticShadow(shadowDir, viewerOrigin, adapter);
  }
  return startDevServerShadow(shadowDir, viewerOrigin, adapter);
}
