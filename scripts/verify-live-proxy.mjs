// Self-contained verification for scripts/live-proxy.mjs.
import assert from "node:assert/strict";
import http from "node:http";
import { startLiveProxy } from "./live-proxy.mjs";

// 1. Validate targetOrigin enforcement.
for (const invalid of [
  "",
  "https://127.0.0.1:3000",
  "http://example.com:3000",
  "http://127.0.0.1",
  "http://127.0.0.1:0",
  "http://127.0.0.1:3000/path",
  "http://192.168.1.5:3000",
]) {
  await assert.rejects(() => startLiveProxy(invalid), Error, `Expected rejection for ${invalid}`);
}

// 2. Spin up mock upstream server (no __vcr_live.html route).
let upstreamOrigin = "";
const upstream = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", upstreamOrigin);

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; img-src data:",
    });
    res.end("<!doctype html><title>Mock App</title><main>Hello from upstream</main>");
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/echo") {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const originOk = req.headers.origin === upstreamOrigin;
    const refererOk = req.headers.referer === upstreamOrigin + "/dashboard";
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Set-Cookie", ["session=abc123; Path=/; HttpOnly", "theme=dark; Path=/"]);
    res.statusCode = originOk ? 200 : 403;
    res.end(
      JSON.stringify({
        origin: req.headers.origin,
        referer: req.headers.referer,
        originOk,
        refererOk,
        body: JSON.parse(body),
      })
    );
    return;
  }

  if (req.method === "GET" && url.pathname === "/redirect") {
    res.writeHead(302, { Location: upstreamOrigin + "/done" });
    res.end();
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
});

await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;

const proxy = await startLiveProxy(upstreamOrigin, {
  viewerOrigin: "http://127.0.0.1:44444",
});

try {
  // Check 1: GET /__vcr_live.html (with and without query string)
  const liveRes = await fetch(proxy.origin + "/__vcr_live.html?v=1");
  assert.equal(liveRes.status, 200);
  assert.equal(liveRes.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(liveRes.headers.get("cache-control"), "no-store");
  assert.equal(liveRes.headers.get("x-content-type-options"), "nosniff");
  const liveCsp = liveRes.headers.get("content-security-policy") || "";
  assert.ok(
    liveCsp.includes("frame-ancestors http://127.0.0.1:44444"),
    `Expected frame-ancestors in CSP, got: ${liveCsp}`
  );
  const liveHtml = await liveRes.text();
  assert.ok(liveHtml.includes("Selectable preview"), "Expected Selectable preview in live-frame.html");

  // Dynamic setViewerOrigin update
  proxy.setViewerOrigin("http://127.0.0.1:55555");
  const updatedLiveRes = await fetch(proxy.origin + "/__vcr_live.html");
  assert.ok(
    (updatedLiveRes.headers.get("content-security-policy") || "").includes("frame-ancestors http://127.0.0.1:55555")
  );
  await updatedLiveRes.text();

  // Check 2: GET / proxies upstream HTML and strips X-Frame-Options & CSP frame-ancestors
  const rootRes = await fetch(proxy.origin + "/");
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers.get("x-frame-options"), null);
  const rootCsp = rootRes.headers.get("content-security-policy") || "";
  assert.ok(!/frame-ancestors/i.test(rootCsp), `Expected frame-ancestors stripped, got: ${rootCsp}`);
  assert.ok(rootCsp.includes("default-src 'self'"), `Expected remaining CSP directives preserved, got: ${rootCsp}`);
  const rootHtml = await rootRes.text();
  assert.ok(rootHtml.includes("Hello from upstream"));

  // Check 3: POST /api/echo rewrites Origin & Referer and preserves multiple Set-Cookie headers
  const echoRes = await fetch(proxy.origin + "/api/echo", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: proxy.origin,
      Referer: proxy.origin + "/dashboard",
    },
    body: JSON.stringify({ hello: "world" }),
  });
  assert.equal(echoRes.status, 200);
  const cookies = echoRes.headers.getSetCookie();
  assert.deepEqual(cookies, ["session=abc123; Path=/; HttpOnly", "theme=dark; Path=/"]);
  const echoJson = await echoRes.json();
  assert.equal(echoJson.origin, upstreamOrigin);
  assert.equal(echoJson.referer, upstreamOrigin + "/dashboard");
  assert.equal(echoJson.originOk, true);
  assert.equal(echoJson.refererOk, true);
  assert.deepEqual(echoJson.body, { hello: "world" });

  // Check 4: GET /redirect rewrites Location from upstreamOrigin/done -> proxy.origin/done
  const redirRes = await fetch(proxy.origin + "/redirect", { redirect: "manual" });
  assert.equal(redirRes.status, 302);
  assert.equal(redirRes.headers.get("location"), proxy.origin + "/done");
  await redirRes.arrayBuffer();

  // Check 5: Upstream down returns 502 Bad Gateway cleanly without crashing
  await new Promise((resolve) => {
    upstream.close(resolve);
    upstream.closeAllConnections();
  });
  const downRes = await fetch(proxy.origin + "/");
  assert.equal(downRes.status, 502);
  const downJson = await downRes.json();
  assert.ok(downJson.error);

  console.log("PASS live-proxy: /__vcr_live.html, header stripping, Origin/Referer rewrite, multi Set-Cookie, redirect rewrite, and 502 handling.");
} finally {
  await proxy.close();
  upstream.close();
  upstream.closeAllConnections();
}
