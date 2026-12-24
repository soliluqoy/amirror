import http from "node:http";

const PORT = Number(process.env.PORT || 4191);
let orderMutations = 0;

function sharedHeader() {
  return `<header data-testid="shared-nav" style="padding:14px;background:#0f172a;color:#fff;display:flex;gap:14px;">
    <a href="/" data-testid="nav-home" style="color:#38bdf8;">Home</a>
    <a href="/pricing" data-testid="nav-pricing" style="color:#38bdf8;">Pricing</a>
    <a href="/about" data-testid="nav-about" style="color:#38bdf8;">About</a>
  </header>`;
}

function pageHtml(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"/><title>${title}</title></head>
  <body style="margin:0;font-family:system-ui;background:#020617;color:#e2e8f0;">
    ${sharedHeader()}
    <main style="padding:24px;">${body}</main>
  </body></html>`;
}

const server = http.createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (path === "/api/place-order" && req.method === "POST") {
    orderMutations += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, orderMutations }));
    return;
  }
  if (path === "/api/stats") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ orderMutations }));
    return;
  }
  if (path === "/pricing") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(
      pageHtml(
        "SSR Pricing",
        `<h1 data-testid="pricing-title">SSR Pricing</h1>
         <form method="POST" action="/api/place-order" data-vcr-unsafe="true">
           <button type="submit" data-testid="place-real-order">Place Real Order</button>
         </form>`,
      ),
    );
    return;
  }
  if (path === "/about") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(pageHtml("SSR About", `<h1 data-testid="about-title">About SSR App</h1>`));
    return;
  }
  if (path === "/broken-route") {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Simulated SSR 500 error");
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(pageHtml("SSR Home", `<h1 data-testid="home-title">Server Rendered Home</h1>`));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`SSR fixture listening on http://127.0.0.1:${PORT}`);
});
