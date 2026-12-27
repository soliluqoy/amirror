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
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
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
  if (allDeps.astro) {
    return { kind: "astro", label: "Astro (shadow dev server)", pkg };
  }
  if (allDeps.vite || allDeps["@vitejs/plugin-react"] || allDeps["@sveltejs/kit"]) {
    const fw = allDeps["@sveltejs/kit"] ? "SvelteKit" : "Vite";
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
        fs.copyFileSync(srcFile, destFile, fs.constants.COPYFILE_FICLONE);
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
  for(const name of ["localStorage","sessionStorage"]){
    try{window[name].getItem("__amirror_probe");}catch{
      const data=new Map();
      Object.defineProperty(window,name,{configurable:true,value:{
        get length(){return data.size;},
        key:function(i){return Array.from(data.keys())[i]??null;},
        getItem:function(k){return data.has(String(k))?data.get(String(k)):null;},
        setItem:function(k,v){data.set(String(k),String(v));},
        removeItem:function(k){data.delete(String(k));},
        clear:function(){data.clear();}
      }});
    }
  }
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
    let cleanRel;
    try {
      cleanRel = decodeURIComponent(rawUrl.slice(prefix.length).split("?")[0] || "index.html");
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    const targetPath = path.resolve(staticRoot, cleanRel || "index.html");
    if (targetPath !== staticRoot && !targetPath.startsWith(staticRoot + path.sep)) {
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
    const stream = fs.createReadStream(finalFile);
    stream.on("error", () => {
      if (!res.headersSent) res.writeHead(500);
      res.destroy();
    });
    stream.pipe(res);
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

  if (adapter.kind === "astro") {
    const astroBin = binOf("astro");
    if (astroBin) return { cmd: astroBin, args: ["dev", "--port", String(port), "--host", "127.0.0.1"] };
    return { cmd: npxCmd, args: ["--no-install", "astro", "dev", "--port", String(port), "--host", "127.0.0.1"] };
  }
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
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", onClose);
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
        signal: controller.signal,
        ...(hasBody ? { body: req, duplex: "half" } : {}),
      });
      const ct = up.headers.get("content-type") || "";
      if (rawUrl.startsWith("/api/") || up.status >= 400) {
        apiLogs.push({ method, path: rawUrl, status: up.status, ms: Date.now() - t0, time: Date.now() });
        if (apiLogs.length > 60) apiLogs.shift();
      }
      for (const [k, v] of up.headers.entries()) {
        const low = k.toLowerCase();
        if (["set-cookie", "x-frame-options", "content-security-policy", "content-encoding", "content-length", "transfer-encoding", "connection"].includes(low)) {
          continue;
        }
        if (low === "location" && v.startsWith(upstreamOrigin)) {
          res.setHeader("location", proxyOrigin + v.slice(upstreamOrigin.length));
          continue;
        }
        res.setHeader(low, v);
      }
      const setCookies = typeof up.headers.getSetCookie === "function" ? up.headers.getSetCookie() : [];
      if (setCookies.length > 0) {
        res.setHeader("set-cookie", setCookies);
      }
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Access-Control-Allow-Origin", "*");
      if (viewerOrigin) {
        res.setHeader("Content-Security-Policy", `frame-ancestors ${viewerOrigin}`);
      }
      res.statusCode = up.status;
      if (method === "HEAD" || up.status === 204 || up.status === 304 || !up.body) {
        if (up.body) await up.body.cancel().catch(() => {});
        res.end();
        return;
      }
      if (ct.includes("text/html")) {
        const html = await up.text();
        res.end(injectTelemetryIntoHtml(html));
      } else {
        await pipeline(Readable.fromWeb(up.body), res);
      }
    } catch (err) {
      if (controller.signal.aborted || res.destroyed) return;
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
      } else {
        res.destroy();
      }
    } finally {
      res.off("close", onClose);
    }
  });

  // Transparent loopback WebSocket / HMR tunnel so Vite/Next/Astro HMR does not error-loop in shadow preview
  proxyServer.on("upgrade", (req, clientSocket, head) => {
    const rawUrl = req.url || "/";
    const upstreamSocket = net.connect(upstreamPort, "127.0.0.1", () => {
      const headerLines = [`${req.method || "GET"} ${rawUrl} HTTP/1.1`];
      const rawHeaders = req.rawHeaders || [];
      let sawHost = false;
      for (let i = 0; i < rawHeaders.length; i += 2) {
        const key = rawHeaders[i];
        let val = rawHeaders[i + 1];
        const low = key.toLowerCase();
        if (low === "host") {
          sawHost = true;
          val = `127.0.0.1:${upstreamPort}`;
        } else if (low === "origin" && val.toLowerCase() === proxyOrigin.toLowerCase()) {
          val = upstreamOrigin;
        }
        headerLines.push(`${key}: ${val}`);
      }
      if (!sawHost) headerLines.push(`Host: 127.0.0.1:${upstreamPort}`);
      upstreamSocket.write(headerLines.join("\r\n") + "\r\n\r\n");
      if (head && head.length > 0) upstreamSocket.write(head);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });
    const cleanup = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };
    upstreamSocket.on("error", cleanup);
    clientSocket.on("error", cleanup);
    upstreamSocket.on("close", () => {
      if (!clientSocket.destroyed) clientSocket.end();
    });
    clientSocket.on("close", () => {
      if (!upstreamSocket.destroyed) upstreamSocket.end();
    });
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
 * Best-effort cleanup of orphaned amirror-shadow-* / vcr-shadow-* temp directories left by prior crashed sessions.
 */
export function sweepStaleShadowDirs(maxAgeMs = 6 * 60 * 60 * 1000) {
  const tmpDir = os.tmpdir();
  const cutoff = Date.now() - maxAgeMs;
  fs.promises
    .readdir(tmpDir, { withFileTypes: true })
    .then(async (entries) => {
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (!entry.name.startsWith("amirror-shadow-") && !entry.name.startsWith("vcr-shadow-")) continue;
        const full = path.join(tmpDir, entry.name);
        try {
          const stat = await fs.promises.stat(full);
          if (stat.mtimeMs < cutoff) {
            await fs.promises.rm(full, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
          }
        } catch {
          // ignore active or unreadable dirs
        }
      }
    })
    .catch(() => {});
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
