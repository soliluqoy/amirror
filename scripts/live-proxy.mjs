// Zero-dependency loopback reverse proxy that serves /__vcr_live.html on the same origin as a local dev server
// and tunnels WebSocket/HMR upgrades transparently for live hot-reload.
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { Readable } from "node:stream";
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

function buildUpstreamHeaders(reqHeaders, proxyOrigin, targetOrigin) {
  const headers = new Headers();
  const connectionTokens = parseConnectionHeader(reqHeaders.connection);
  for (const [rawName, rawValue] of Object.entries(reqHeaders)) {
    if (rawValue === undefined) continue;
    const name = rawName.toLowerCase();
    if (
      name === "host" ||
      name === "content-length" ||
      HOP_BY_HOP_HEADERS.has(name) ||
      connectionTokens.has(name)
    ) {
      continue;
    }
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const val of values) {
      let forwarded = String(val);
      if (name === "origin") {
        forwarded = forwarded.toLowerCase() === proxyOrigin.toLowerCase() ? targetOrigin : forwarded;
      } else if (name === "referer") {
        forwarded = rewriteOriginPrefix(forwarded, proxyOrigin, targetOrigin);
      }
      headers.append(name, forwarded);
    }
  }
  return headers;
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

  let proxyOrigin = "";

  const server = http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const rawUrl = req.url || "/";
    const queryIdx = rawUrl.indexOf("?");
    const pathname = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx);

    if (method === "GET" && pathname === "/__vcr_live.html") {
      try {
        const html = await fs.readFile(frameFile, "utf8");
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
    const upstreamUrl = upstreamOrigin + pathAndQuery;
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", onClose);

    try {
      const headers = buildUpstreamHeaders(req.headers, proxyOrigin, upstreamOrigin);
      const fetchInit = {
        method,
        headers,
        redirect: "manual",
        signal: controller.signal,
      };
      if (hasRequestBody(req)) {
        fetchInit.body = req;
        fetchInit.duplex = "half";
      }

      const upstreamRes = await fetch(upstreamUrl, fetchInit);
      const resConnectionTokens = parseConnectionHeader(upstreamRes.headers.get("connection"));

      for (const [rawName, rawValue] of upstreamRes.headers.entries()) {
        const name = rawName.toLowerCase();
        if (
          name === "set-cookie" ||
          name === "x-frame-options" ||
          name === "content-encoding" ||
          name === "content-length" ||
          HOP_BY_HOP_HEADERS.has(name) ||
          resConnectionTokens.has(name)
        ) {
          continue;
        }
        if (name === "location") {
          res.setHeader("location", rewriteOriginPrefix(rawValue, upstreamOrigin, proxyOrigin));
          continue;
        }
        if (name === "content-security-policy") {
          const stripped = stripFrameAncestors(rawValue);
          if (stripped) res.setHeader("content-security-policy", stripped);
          continue;
        }
        res.setHeader(name, rawValue);
      }

      const setCookies =
        typeof upstreamRes.headers.getSetCookie === "function" ? upstreamRes.headers.getSetCookie() : [];
      if (setCookies.length > 0) {
        res.setHeader("set-cookie", setCookies);
      }

      res.statusCode = upstreamRes.status;
      if (upstreamRes.statusText) res.statusMessage = upstreamRes.statusText;

      if (method === "HEAD" || upstreamRes.status === 204 || upstreamRes.status === 304 || !upstreamRes.body) {
        if (upstreamRes.body) {
          await upstreamRes.body.cancel().catch(() => {});
        }
        res.end();
        return;
      }

      await pipeline(Readable.fromWeb(upstreamRes.body), res);
    } catch (err) {
      if (controller.signal.aborted || res.destroyed) return;
      if (!res.headersSent) {
        res.writeHead(502, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(
          JSON.stringify({
            error: "Bad Gateway: unable to reach local dev server",
            target: upstreamOrigin,
            detail: err?.cause?.message || err?.message || String(err),
          })
        );
      } else {
        res.destroy();
      }
    } finally {
      res.off("close", onClose);
    }
  });

  const parsedUpstream = new URL(upstreamOrigin);
  const upstreamHost = parsedUpstream.hostname;
  const upstreamPort = Number(parsedUpstream.port);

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
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
