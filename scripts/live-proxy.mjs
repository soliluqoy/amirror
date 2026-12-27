// Zero-dependency loopback reverse proxy that serves /__vcr_live.html on the same origin as a local dev server
// and tunnels WebSocket/HMR upgrades transparently for live hot-reload.
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { pipeline } from "node:stream/promises";

const DEFAULT_FRAME_FILE = new URL("./live-frame.html", import.meta.url);

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function validateTargetOrigin(targetOrigin) {
  if (typeof targetOrigin !== "string" || !/^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)$/.test(targetOrigin)) {
    throw new Error("targetOrigin must be a loopback HTTP origin (http://127.0.0.1:<port> or http://localhost:<port>).");
  }
  let parsed;
  try {
    parsed = new URL(targetOrigin);
  } catch {
    throw new Error("targetOrigin is not a valid URL.");
  }
  const port = Number(parsed.port);
  if (
    parsed.origin !== targetOrigin ||
    parsed.protocol !== "http:" ||
    (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error("targetOrigin must be a loopback HTTP origin with a valid port.");
  }
  return parsed.origin;
}

function normalizeViewerOrigin(viewerOrigin) {
  if (viewerOrigin == null || viewerOrigin === "") return null;
  if (typeof viewerOrigin !== "string" || /[\s;,'"]/.test(viewerOrigin)) {
    throw new Error("viewerOrigin must be a valid HTTP(S) origin.");
  }
  let parsed;
  try {
    parsed = new URL(viewerOrigin);
  } catch {
    throw new Error("viewerOrigin must be a valid HTTP(S) origin.");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== viewerOrigin) {
    throw new Error("viewerOrigin must be a valid HTTP(S) origin.");
  }
  return parsed.origin;
}

function rewriteOriginPrefix(value, fromOrigin, toOrigin) {
  if (typeof value !== "string") return value;
  if (value === fromOrigin) return toOrigin;
  if (value.startsWith(fromOrigin)) {
    const boundary = value[fromOrigin.length];
    if (boundary === "/" || boundary === "?" || boundary === "#") {
      return toOrigin + value.slice(fromOrigin.length);
    }
  }
  return value;
}

function stripFrameAncestors(cspValue) {
  const policies = cspValue
    .split(",")
    .map((policy) =>
      policy
        .split(";")
        .map((directive) => directive.trim())
        .filter((directive) => directive.length > 0 && !/^frame-ancestors(?:\s|$)/i.test(directive))
        .join("; ")
    )
    .filter((policy) => policy.length > 0);
  return policies.join(", ");
}

function parseConnectionHeader(value) {
  const names = new Set();
  if (!value) return names;
  const raw = Array.isArray(value) ? value.join(",") : String(value);
  for (const token of raw.split(",")) {
    const name = token.trim().toLowerCase();
    if (name) names.add(name);
  }
  return names;
}

function buildUpstreamHeaders(reqHeaders, proxyOrigin, targetOrigin, upstreamHostHeader) {
  const headers = { host: upstreamHostHeader };
  const connectionTokens = parseConnectionHeader(reqHeaders.connection);
  for (const [rawName, rawValue] of Object.entries(reqHeaders)) {
    if (rawValue === undefined) continue;
    const name = rawName.toLowerCase();
    if (
      name === "host" ||
      HOP_BY_HOP_HEADERS.has(name) ||
      connectionTokens.has(name)
    ) {
      continue;
    }
    const rewriteVal = (val) => {
      const str = String(val);
      if (name === "origin") {
        return str.toLowerCase() === proxyOrigin.toLowerCase() ? targetOrigin : str;
      }
      if (name === "referer") {
        return rewriteOriginPrefix(str, proxyOrigin, targetOrigin);
      }
      return str;
    };
    headers[name] = Array.isArray(rawValue) ? rawValue.map(rewriteVal) : rewriteVal(rawValue);
  }
  return headers;
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function render502Html(upstreamOrigin, detail) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dev Server Reconnecting…</title>
<style>body{margin:0;min-height:100dvh;display:grid;place-items:center;font:14px/1.5 system-ui,-apple-system,sans-serif;background:#0e1217;color:#e7edf3}
.card{max-width:440px;padding:22px 24px;border-radius:12px;background:#151b23;border:1px solid #27313d;text-align:center}
h1{margin:0 0 8px;font-size:17px}p{margin:6px 0;color:#9eb0bf}code{color:#7cead0;font-size:12.5px}
button{margin-top:12px;font:inherit;padding:7px 14px;border-radius:8px;border:0;background:#7cead0;color:#0d231e;font-weight:650;cursor:pointer}</style>
<div class="card"><h1>Local dev server unreachable</h1><p>Waiting for <code>${escapeHtml(upstreamOrigin)}</code> to come back online…</p>
<p style="font-size:12px">${escapeHtml(detail)}</p><p id="cd">Retrying in 3s…</p><button onclick="location.reload()">Retry now</button></div>
<script>let n=3;const el=document.getElementById("cd");setInterval(()=>{n--;if(n<=0)location.reload();else el.textContent="Retrying in "+n+"s…"},1000);</script></html>`;
}

function hasRequestBody(req) {
  const method = (req.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return false;
  if (req.headers["transfer-encoding"] !== undefined) return true;
  const contentLength = req.headers["content-length"];
  return contentLength !== undefined && contentLength !== "0";
}

export async function startLiveProxy(targetOrigin, options = {}) {
  const upstreamOrigin = validateTargetOrigin(targetOrigin);
  let viewerOrigin = normalizeViewerOrigin(options.viewerOrigin);
  const frameFile = options.frameFile ?? DEFAULT_FRAME_FILE;
  const parsedUpstream = new URL(upstreamOrigin);
  const upstreamHost = parsedUpstream.hostname;
  const upstreamPort = Number(parsedUpstream.port);
  const upstreamHostHeader = `${upstreamHost}:${upstreamPort}`;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

  let proxyOrigin = "";
  let cachedFrameHtml = null;
  let cachedFrameMtime = -1;

  async function readLiveFrameHtml() {
    const stat = await fs.stat(frameFile);
    if (cachedFrameHtml === null || stat.mtimeMs !== cachedFrameMtime) {
      cachedFrameHtml = await fs.readFile(frameFile, "utf8");
      cachedFrameMtime = stat.mtimeMs;
    }
    return cachedFrameHtml;
  }

  const server = http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const rawUrl = req.url || "/";
    const queryIdx = rawUrl.indexOf("?");
    const pathname = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx);

    if (method === "GET" && pathname === "/__vcr_live.html") {
      try {
        const html = await readLiveFrameHtml();
        const ancestor = viewerOrigin ?? "'self'";
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": `frame-ancestors ${ancestor}; frame-src 'self'; object-src 'none'; base-uri 'none'`,
        });
        res.end(html);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ error: "Failed to read live frame", detail: err?.message ?? String(err) }));
        }
      }
      return;
    }

    const pathAndQuery = rawUrl.startsWith("/") ? rawUrl : "/" + rawUrl;
    const headers = buildUpstreamHeaders(req.headers, proxyOrigin, upstreamOrigin, upstreamHostHeader);
    let aborted = false;

    const upstreamReq = http.request({
      hostname: upstreamHost,
      port: upstreamPort,
      path: pathAndQuery,
      method,
      headers,
      agent,
    });

    const onClose = () => {
      if (!res.writableEnded) {
        aborted = true;
        upstreamReq.destroy();
      }
    };
    res.on("close", onClose);

    const handleProxyError = (err) => {
      res.off("close", onClose);
      if (aborted || res.destroyed) return;
      const detail = err?.cause?.message || err?.message || String(err);
      if (!res.headersSent) {
        const wantsHtml = method === "GET" && String(req.headers.accept || "").includes("text/html");
        if (wantsHtml) {
          res.writeHead(502, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(render502Html(upstreamOrigin, detail));
        } else {
          res.writeHead(502, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(
            JSON.stringify({
              error: "Bad Gateway: unable to reach local dev server",
              target: upstreamOrigin,
              detail,
            })
          );
        }
      } else {
        res.destroy();
      }
    };

    upstreamReq.on("error", handleProxyError);

    upstreamReq.on("response", async (upstreamRes) => {
      try {
        const resConnectionTokens = parseConnectionHeader(upstreamRes.headers.connection);
        for (const [rawName, rawValue] of Object.entries(upstreamRes.headers)) {
          if (rawValue === undefined) continue;
          const name = rawName.toLowerCase();
          if (
            name === "x-frame-options" ||
            HOP_BY_HOP_HEADERS.has(name) ||
            resConnectionTokens.has(name)
          ) {
            continue;
          }
          if (name === "location") {
            const locVal = Array.isArray(rawValue) ? rawValue[0] : rawValue;
            res.setHeader("location", rewriteOriginPrefix(locVal, upstreamOrigin, proxyOrigin));
            continue;
          }
          if (name === "content-security-policy") {
            const rawCsp = Array.isArray(rawValue) ? rawValue.join(", ") : rawValue;
            const stripped = stripFrameAncestors(rawCsp);
            if (stripped) res.setHeader("content-security-policy", stripped);
            continue;
          }
          res.setHeader(name, rawValue);
        }

        res.statusCode = upstreamRes.statusCode || 502;
        if (upstreamRes.statusMessage) res.statusMessage = upstreamRes.statusMessage;

        if (method === "HEAD" || res.statusCode === 204 || res.statusCode === 304) {
          upstreamRes.resume();
          res.end();
          return;
        }

        await pipeline(upstreamRes, res);
      } catch (err) {
        if (!aborted && !res.destroyed) {
          if (!res.headersSent) handleProxyError(err);
          else res.destroy();
        }
      } finally {
        res.off("close", onClose);
      }
    });

    if (hasRequestBody(req)) {
      req.pipe(upstreamReq);
    } else {
      upstreamReq.end();
    }
  });

  // Transparent loopback WebSocket / HMR upgrade tunnel (Vite HMR, Next.js Fast Refresh, live reload)
  server.on("upgrade", (req, clientSocket, head) => {
    const rawUrl = req.url || "/";
    const upstreamSocket = net.connect(upstreamPort, upstreamHost, () => {
      const headerLines = [`${req.method || "GET"} ${rawUrl} HTTP/1.1`];
      const rawHeaders = req.rawHeaders || [];
      let sawHost = false;
      for (let i = 0; i < rawHeaders.length; i += 2) {
        const key = rawHeaders[i];
        let val = rawHeaders[i + 1];
        const low = key.toLowerCase();
        if (low === "host") {
          sawHost = true;
          val = `${upstreamHost}:${upstreamPort}`;
        } else if (low === "origin" && val.toLowerCase() === proxyOrigin.toLowerCase()) {
          val = upstreamOrigin;
        }
        headerLines.push(`${key}: ${val}`);
      }
      if (!sawHost) headerLines.push(`Host: ${upstreamHost}:${upstreamPort}`);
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
    const onError = (err) => reject(err);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });

  const { port } = server.address();
  proxyOrigin = `http://127.0.0.1:${port}`;

  return {
    origin: proxyOrigin,
    port,
    setViewerOrigin(nextOrigin) {
      viewerOrigin = normalizeViewerOrigin(nextOrigin);
    },
    close() {
      agent.destroy();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
