import http from "node:http";
import { URL } from "node:url";

const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || "127.0.0.1";
const BRIDGE_URL = process.env.VCR_BRIDGE_URL || "";
const BRIDGE_TOKEN = process.env.VCR_BRIDGE_TOKEN || "";

let livePriceB = 49.0;

function renderLayout({ title, body, route, includeBridge = true }) {
  const bridgeScript =
    includeBridge && BRIDGE_URL
      ? `<script>window.__VCR_BRIDGE__=${JSON.stringify({ url: BRIDGE_URL, token: BRIDGE_TOKEN, route })};</script><script src="/vcr-bridge.js"></script>`
      : `<script src="/vcr-bridge.js"></script>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${title}</title>
  <style>
    :root { --bg: #0f172a; --card: #1e293b; --text: #f8fafc; --muted: #94a3b8; --accent: #38bdf8; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, sans-serif; background: var(--bg); color: var(--text); }
    header { padding: 16px 24px; background: #020617; border-bottom: 1px solid #334155; display: flex; justify-content: space-between; align-items: center; }
    nav a { color: #cbd5e1; margin-left: 16px; text-decoration: none; font-size: 14px; }
    main { max-width: 920px; margin: 24px auto; padding: 0 20px 80px; }
    .banner { background: linear-gradient(90deg, #1d4ed8, #7c3aed); padding: 44px 24px; border-radius: 12px; margin-bottom: 24px; display: none; }
    .banner.visible { display: block; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 20px; margin-top: 20px; }
    .card { background: var(--card); border: 1px solid #334155; border-radius: 12px; padding: 20px; }
    .price { font-size: 24px; font-weight: 700; color: var(--accent); margin: 12px 0; }
    .btn { padding: 10px 16px; border-radius: 8px; cursor: pointer; font-weight: 600; font-size: 14px; }
    .btn-outline { background: transparent; color: var(--text); border: 2px solid var(--accent); }
    .btn-solid { background: var(--accent); color: #020617; border: 2px solid var(--accent); }
    .controls { display: flex; flex-wrap: wrap; gap: 10px; margin: 16px 0; padding: 12px; background: #0b1120; border-radius: 8px; }
    .telemetry { display: flex; align-items: center; gap: 16px; font-size: 13px; color: var(--muted); }
    .spinner { width: 16px; height: 16px; border: 2px solid #334155; border-top-color: var(--accent); border-radius: 50%; display: none; }
    .spinner.active { display: inline-block; animation: spin 1s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .modal-backdrop { position: fixed; inset: 0; background: rgba(2,6,23,0.72); display: none; align-items: center; justify-content: center; }
    .modal-backdrop.open { display: flex; }
    .modal { background: #1e293b; border: 1px solid #475569; border-radius: 12px; padding: 24px; max-width: 420px; width: 90%; }
    .customer-pii { background: #172554; padding: 12px; border-radius: 8px; margin-top: 20px; font-size: 13px; }
    .spacer { height: 420px; display: flex; align-items: center; justify-content: center; border: 1px dashed #334155; border-radius: 12px; margin: 24px 0; color: var(--muted); }
  </style>
</head>
<body>
  <header data-testid="site-header">
    <div><strong data-testid="brand-title">VCR Demo Checkout</strong></div>
    <nav>
      <a href="/" data-testid="nav-checkout">Checkout</a>
      <a href="/blocked" data-testid="nav-blocked">Blocked Checkout</a>
      <a href="/auth" data-testid="nav-auth">Account</a>
    </nav>
  </header>
  ${body}
  ${bridgeScript}
</body>
</html>`;
}

function renderCheckoutPage() {
  return renderLayout({
    title: "Checkout — VCR Fixture",
    route: "/",
    body: `
    <main>
      <section id="promo-banner" class="banner" data-testid="promo-banner">
        <h2>Seasonal Release Promotion</h2>
        <p>This tall banner shifts all sections below it when enabled.</p>
      </section>

      <div class="controls" data-testid="fixture-controls">
        <button id="toggle-banner" class="btn btn-outline" type="button">Toggle Banner</button>
        <button id="open-modal" class="btn btn-outline" type="button">Open Details Modal</button>
        <button id="refresh-price" class="btn btn-outline" type="button">Refresh Live Price</button>
        <button id="toggle-clock" class="btn btn-outline" type="button">Toggle 1s Clock & Animation</button>
        <div class="telemetry">
          <span id="live-clock" data-testid="live-clock">Clock: paused</span>
          <span id="live-spinner" class="spinner" data-testid="live-spinner" aria-label="Activity spinner"></span>
        </div>
      </div>

      <section class="grid" data-testid="product-grid">
        <article class="card" data-testid="product-card-a">
          <h3>Starter Plan (Product A)</h3>
          <p>Core workspace monitoring and history snapshots.</p>
          <div class="price" data-testid="price-a">$29.00</div>
          <button id="buy-a" data-testid="checkout-btn-a" class="btn btn-outline" type="button">Select Plan</button>
        </article>
        <article class="card" data-testid="product-card-b">
          <h3>Pro Plan (Product B)</h3>
          <p>Isolated previews, multi-route checks and backup export.</p>
          <div id="price-b" class="price" data-testid="price-b">$${livePriceB.toFixed(2)}</div>
          <button id="buy-b" data-testid="checkout-btn-b" class="btn btn-outline" type="button">Select Plan</button>
        </article>
      </section>

      <div class="spacer" data-testid="long-page-spacer">Order Summary & Terms Region (forces multi-screen scroll)</div>

      <section class="card" data-testid="checkout-actions">
        <h3>Complete Order</h3>
        <p>Review your items before confirming your order.</p>
        <button id="primary-checkout-btn" data-testid="primary-checkout-btn" class="btn btn-outline" type="button">Checkout Now</button>
      </section>

      <section class="customer-pii" data-testid="customer-address">
        <strong>Shipping Address:</strong> 742 Evergreen Terrace, Springfield, IL 62704
      </section>
    </main>

    <div id="details-modal" class="modal-backdrop" data-testid="details-modal" role="dialog" aria-modal="true" aria-label="Order Details">
      <div class="modal">
        <h3>Plan Comparison</h3>
        <p>Both plans retain permanent local history without automatic pruning.</p>
        <button id="close-modal" data-testid="close-modal-btn" class="btn btn-solid" type="button">Close Modal</button>
      </div>
    </div>

    <script>
      const banner = document.getElementById("promo-banner");
      const modal = document.getElementById("details-modal");
      const priceB = document.getElementById("price-b");
      const clockEl = document.getElementById("live-clock");
      const spinnerEl = document.getElementById("live-spinner");
      let clockTimer = null;
      let tick = 0;

      document.getElementById("toggle-banner").addEventListener("click", () => {
        banner.classList.toggle("visible");
        window.__vcrEmit?.("interaction", { action: "toggle_banner", visible: banner.classList.contains("visible") });
      });
      document.getElementById("open-modal").addEventListener("click", () => {
        modal.classList.add("open");
        window.__vcrEmit?.("interaction", { action: "modal_open" });
      });
      document.getElementById("close-modal").addEventListener("click", () => {
        modal.classList.remove("open");
        window.__vcrEmit?.("interaction", { action: "modal_close" });
      });
      document.getElementById("refresh-price").addEventListener("click", async () => {
        const res = await fetch("/api/price-b", { method: "POST" });
        const data = await res.json();
        priceB.textContent = "$" + Number(data.price).toFixed(2);
        window.__vcrEmit?.("data_refresh", { target: "price-b", price: data.price });
      });
      document.getElementById("toggle-clock").addEventListener("click", () => {
        if (clockTimer) {
          clearInterval(clockTimer);
          clockTimer = null;
          spinnerEl.classList.remove("active");
          clockEl.textContent = "Clock: paused";
        } else {
          spinnerEl.classList.add("active");
          clockTimer = setInterval(() => {
            tick += 1;
            clockEl.textContent = "Clock: " + tick + "s";
          }, 1000);
        }
      });
    </script>
    `,
  });
}

function renderBlockedPage() {
  return renderLayout({
    title: "Blocked Checkout — VCR Fixture",
    route: "/blocked",
    body: `
    <main>
      <section class="card" data-testid="blocked-checkout-card">
        <h2>Protected Payment & Checkout Step</h2>
        <p>This route sends <code>X-Frame-Options: DENY</code> and <code>Content-Security-Policy: frame-ancestors 'none'</code> to verify automatic browser handoff.</p>
        <button id="blocked-pay-btn" data-testid="blocked-pay-btn" class="btn btn-outline" type="button">Confirm Protected Checkout</button>
      </section>
    </main>
    `,
  });
}

function renderAuthPage(isAuthed) {
  return renderLayout({
    title: "Account — VCR Fixture",
    route: "/auth",
    body: `
    <main>
      <section class="card" data-testid="auth-card">
        <h2>${isAuthed ? "Signed-In Account Overview" : "Sign In Required"}</h2>
        ${
          isAuthed
            ? `<p data-testid="auth-status">Authenticated as demo-reviewer@local.test</p>
               <button id="logout-btn" class="btn btn-outline" type="button">Sign Out</button>`
            : `<p data-testid="auth-status">Please sign in to access saved checkout settings.</p>
               <button id="login-btn" class="btn btn-solid" type="button">Sign In (Local Demo)</button>`
        }
      </section>
    </main>
    <script>
      document.getElementById("login-btn")?.addEventListener("click", async () => {
        await fetch("/api/login", { method: "POST" });
        location.reload();
      });
      document.getElementById("logout-btn")?.addEventListener("click", async () => {
        await fetch("/api/logout", { method: "POST" });
        location.reload();
      });
    </script>
    `,
  });
}

const BRIDGE_JS = `(() => {
  const cfg = window.__VCR_BRIDGE__ || {};
  const params = new URLSearchParams(location.search);
  const bridgeUrl = cfg.url || params.get("vcrBridge");
  const token = cfg.token || params.get("vcrToken") || "";

  function snapshotElements() {
    const nodes = Array.from(document.querySelectorAll("[data-testid], button, a, h1, h2, h3, section, article"));
    return nodes.slice(0, 120).map((el, i) => {
      const r = el.getBoundingClientRect();
      return {
        nodeId: el.getAttribute("data-testid") || el.id || (el.tagName.toLowerCase() + "-" + i),
        tag: el.tagName.toLowerCase(),
        testId: el.getAttribute("data-testid") || undefined,
        domId: el.id || undefined,
        role: el.getAttribute("role") || undefined,
        ariaLabel: el.getAttribute("aria-label") || undefined,
        textSnippet: (el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 120),
        bounds: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
      };
    });
  }

  function emit(kind, detail) {
    if (!bridgeUrl) return;
    const payload = {
      kind,
      route: location.pathname,
      url: location.href,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      timestamp: new Date().toISOString(),
      detail,
      elements: snapshotElements()
    };
    fetch(bridgeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { "X-VCR-Token": token } : {}) },
      body: JSON.stringify(payload),
      keepalive: true
    }).catch(() => {});
  }

  window.__vcrEmit = emit;
  window.addEventListener("load", () => emit("page_load", { title: document.title }));
  let scrollTimer = null;
  window.addEventListener("scroll", () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => emit("scroll", { y: Math.round(window.scrollY) }), 150);
  }, { passive: true });
})();`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const cookie = req.headers.cookie || "";
  const isAuthed = cookie.includes("vcr_demo_auth=1");

  if (url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "fixture-checkout", port: PORT }));
    return;
  }

  if (url.pathname === "/vcr-bridge.js") {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
    res.end(BRIDGE_JS);
    return;
  }

  if (url.pathname === "/api/price-b" && req.method === "POST") {
    livePriceB = Number((livePriceB + 5).toFixed(2));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ price: livePriceB }));
    return;
  }

  if (url.pathname === "/api/login" && req.method === "POST") {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": "vcr_demo_auth=1; Path=/; SameSite=Lax",
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (url.pathname === "/api/logout" && req.method === "POST") {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": "vcr_demo_auth=; Path=/; Max-Age=0",
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (url.pathname === "/blocked") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "frame-ancestors 'none'",
    });
    res.end(renderBlockedPage());
    return;
  }

  if (url.pathname === "/auth") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderAuthPage(isAuthed));
    return;
  }

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(renderCheckoutPage());
});

server.listen(PORT, HOST, () => {
  console.log(`VCR checkout fixture listening on http://${HOST}:${PORT}`);
});
