/**
 * AMirror PR Cloud — Cloudflare Worker + R2
 * Hosts interactive Before/After Visual PR Evidence Cards and Markdown summaries
 * for GitHub/GitLab Pull Requests, plus a lightweight license verification endpoint.
 */

interface R2BucketLike {
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream | Blob | null,
    options?: {
      httpMetadata?: { contentType?: string; cacheControl?: string };
      customMetadata?: Record<string, string>;
    },
  ): Promise<unknown>;
  get(key: string): Promise<{
    body: ReadableStream;
    httpEtag: string;
    size: number;
    customMetadata?: Record<string, string>;
    text(): Promise<string>;
    json<T = unknown>(): Promise<T>;
  } | null>;
  delete(keys: string | string[]): Promise<void>;
}

export interface Env {
  PR_CARDS: R2BucketLike;
  DEFAULT_TTL_DAYS?: string;
  MAX_CARD_BYTES?: string;
  PUBLISH_TOKEN?: string;
  POLAR_ORGANIZATION_ID?: string;
}

interface PublishPayload {
  html: string;
  markdown: string;
  projectName?: string;
  beforeLabel?: string;
  afterLabel?: string;
  changeCount?: number;
  fileDiffCount?: number;
  pixelDiffRatio?: number;
  verified?: boolean;
  ttlDays?: number;
}

interface CardMeta {
  id: string;
  projectName: string;
  beforeLabel: string;
  afterLabel: string;
  changeCount: number;
  fileDiffCount: number;
  pixelDiffRatio: number;
  verified: boolean | null;
  createdAt: string;
  expiresAt: string;
  htmlBytes: number;
  deleteTokenHash: string;
}

const CARD_ID_RE = /^[a-z0-9]{12,32}$/;

const CARD_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function timingSafeEquals(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const ba = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const declared = Number(request.headers.get("content-length") || "0");
  if (declared > maxBytes) {
    throw new Response(JSON.stringify({ error: `Payload exceeds limit (${maxBytes} bytes).` }), {
      status: 413,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Response(JSON.stringify({ error: `Payload exceeds limit (${maxBytes} bytes).` }), {
        status: 413,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function landingHtml(origin: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AMirror PR Cloud</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;background:#0e1217;color:#e7edf3;font:15px/1.6 system-ui,-apple-system,sans-serif;color-scheme:dark}
main{max-width:680px;background:#151b23;border:1px solid #27313d;border-radius:16px;padding:28px 30px}
h1{margin:0 0 8px;font-size:24px;letter-spacing:-.02em}
.pill{display:inline-block;font-size:12px;padding:3px 10px;border-radius:999px;background:#123329;border:1px solid #266956;color:#9cf7dc;margin-bottom:12px}
p{color:#b4c2cf;margin:10px 0}
pre{background:#0b0e13;border:1px solid #232c37;border-radius:10px;padding:12px 14px;overflow:auto;font:13px/1.5 Consolas,monospace;color:#93e9d2}
a{color:#7cead0;text-decoration:none}
</style>
</head>
<body>
<main>
  <span class="pill">Cloudflare Workers + R2</span>
  <h1>AMirror PR Cloud</h1>
  <p>Zero-friction hosting for interactive Before/After Visual PR Evidence Cards generated by <strong>AMirror</strong>.</p>
  <pre>node scripts/amirror-cli.mjs pr-card . --publish</pre>
  <p>Endpoints: <code>POST ${origin}/api/cards</code> · <code>GET ${origin}/r/&lt;id&gt;</code> · <code>GET ${origin}/health</code></p>
  <p><a href="https://github.com/soliluqoy/amirror" target="_blank" rel="noreferrer">github.com/soliluqoy/amirror</a></p>
</main>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    if (method === "GET" && pathname === "/") {
      return new Response(landingHtml(url.origin), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": CARD_CSP,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    if (method === "GET" && pathname === "/health") {
      return json({
        ok: true,
        service: "amirror-pr-cloud",
        storage: "r2",
        authRequired: Boolean(env.PUBLISH_TOKEN),
      });
    }

    // Publish an interactive Visual PR Evidence Card to R2
    if (method === "POST" && pathname === "/api/cards") {
      if (env.PUBLISH_TOKEN) {
        const auth = request.headers.get("authorization") || "";
        const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        if (!bearer || !(await timingSafeEquals(bearer, env.PUBLISH_TOKEN))) {
          return json({ error: "Unauthorized. Provide a valid Bearer token." }, 401);
        }
      }

      const maxBytes = Math.min(16_777_216, Math.max(262_144, Number(env.MAX_CARD_BYTES || "8388608")));
      let rawBody: string;
      try {
        rawBody = await readBoundedText(request, maxBytes);
      } catch (err) {
        if (err instanceof Response) return err;
        return json({ error: "Failed to read request body." }, 400);
      }

      let payload: PublishPayload;
      try {
        payload = JSON.parse(rawBody) as PublishPayload;
      } catch {
        return json({ error: "Invalid JSON payload." }, 400);
      }

      if (typeof payload.html !== "string" || payload.html.length < 40 || !payload.html.includes("<html")) {
        return json({ error: "Valid HTML document is required in `html`." }, 400);
      }
      if (typeof payload.markdown !== "string" || !payload.markdown.trim()) {
        return json({ error: "PR Markdown summary is required in `markdown`." }, 400);
      }

      const id = randomHex(9); // 18-char cryptographically random hex ID
      const deleteToken = randomHex(16);
      const deleteTokenHash = await sha256Hex(deleteToken);
      const defaultTtl = Math.min(90, Math.max(1, Number(env.DEFAULT_TTL_DAYS || "30")));
      const ttlDays =
        typeof payload.ttlDays === "number" && Number.isFinite(payload.ttlDays)
          ? Math.min(90, Math.max(1, Math.round(payload.ttlDays)))
          : defaultTtl;

      const createdAt = new Date();
      const expiresAt = new Date(createdAt.getTime() + ttlDays * 86_400_000);
      const meta: CardMeta = {
        id,
        projectName: String(payload.projectName || "project").slice(0, 120),
        beforeLabel: String(payload.beforeLabel || "before").slice(0, 60),
        afterLabel: String(payload.afterLabel || "after").slice(0, 60),
        changeCount: Number(payload.changeCount || 0),
        fileDiffCount: Number(payload.fileDiffCount || 0),
        pixelDiffRatio: typeof payload.pixelDiffRatio === "number" ? payload.pixelDiffRatio : -1,
        verified: typeof payload.verified === "boolean" ? payload.verified : null,
        createdAt: createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        htmlBytes: new TextEncoder().encode(payload.html).byteLength,
        deleteTokenHash,
      };

      const cardUrl = `${url.origin}/r/${id}`;
      const markdownWithLink =
        payload.markdown +
        `\n\n**[Open Live Interactive Before/After Diff →](${cardUrl})** *(hosted on AMirror PR Cloud · expires ${expiresAt.toISOString().slice(0, 10)})*\n`;

      await Promise.all([
        env.PR_CARDS.put(`cards/${id}/index.html`, payload.html, {
          httpMetadata: { contentType: "text/html; charset=utf-8", cacheControl: "public, max-age=300" },
          customMetadata: { expiresAt: meta.expiresAt, projectName: meta.projectName },
        }),
        env.PR_CARDS.put(`cards/${id}/summary.md`, markdownWithLink, {
          httpMetadata: { contentType: "text/markdown; charset=utf-8", cacheControl: "public, max-age=300" },
          customMetadata: { expiresAt: meta.expiresAt },
        }),
        env.PR_CARDS.put(`cards/${id}/meta.json`, JSON.stringify(meta), {
          httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
          customMetadata: { expiresAt: meta.expiresAt },
        }),
      ]);

      console.log(JSON.stringify({ event: "pr_card_published", id, projectName: meta.projectName, htmlBytes: meta.htmlBytes }));

      return json(
        {
          id,
          url: cardUrl,
          markdownUrl: `${cardUrl}/summary.md`,
          metaUrl: `${cardUrl}/meta.json`,
          expiresAt: meta.expiresAt,
          deleteToken,
          markdown: markdownWithLink,
        },
        201,
      );
    }

    // Serve hosted PR Evidence Card HTML, Markdown, or public metadata
    const viewMatch = pathname.match(/^\/r\/([a-z0-9]{12,32})(\/summary\.md|\/meta\.json)?$/);
    if (method === "GET" && viewMatch) {
      const [, id, suffix] = viewMatch;
      const key =
        suffix === "/summary.md"
          ? `cards/${id}/summary.md`
          : suffix === "/meta.json"
            ? `cards/${id}/meta.json`
            : `cards/${id}/index.html`;

      const obj = await env.PR_CARDS.get(key);
      if (!obj) {
        return json({ error: "PR Evidence Card not found or expired." }, 404);
      }

      const exp = obj.customMetadata?.expiresAt;
      if (exp && Date.parse(exp) < Date.now()) {
        return json({ error: "PR Evidence Card has expired." }, 410);
      }

      if (suffix === "/meta.json") {
        const meta = await obj.json<CardMeta>();
        const { deleteTokenHash: _redacted, ...publicMeta } = meta;
        return json(publicMeta, 200, { "Cache-Control": "public, max-age=60" });
      }

      if (suffix === "/summary.md") {
        return new Response(obj.body, {
          status: 200,
          headers: {
            "Content-Type": "text/markdown; charset=utf-8",
            "Cache-Control": "public, max-age=300",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          },
        });
      }

      return new Response(obj.body, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": CARD_CSP,
          "Cache-Control": "public, max-age=300",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        },
      });
    }

    // Delete a published card with its per-card deleteToken
    const delMatch = pathname.match(/^\/api\/cards\/([a-z0-9]{12,32})$/);
    if (method === "DELETE" && delMatch) {
      const id = delMatch[1];
      if (!CARD_ID_RE.test(id)) return json({ error: "Invalid card ID." }, 400);
      const token = request.headers.get("x-delete-token") || "";
      if (!token) return json({ error: "Missing X-Delete-Token header." }, 401);

      const metaObj = await env.PR_CARDS.get(`cards/${id}/meta.json`);
      if (!metaObj) return json({ error: "Card not found." }, 404);
      const meta = await metaObj.json<CardMeta>();
      const providedHash = await sha256Hex(token);
      if (!(await timingSafeEquals(providedHash, meta.deleteTokenHash))) {
        return json({ error: "Invalid delete token." }, 403);
      }

      await env.PR_CARDS.delete([`cards/${id}/index.html`, `cards/${id}/summary.md`, `cards/${id}/meta.json`]);
      console.log(JSON.stringify({ event: "pr_card_deleted", id }));
      return json({ ok: true, deleted: id });
    }

    // Lightweight Pro / Teams license verification endpoint (ready for Polar.sh activation)
    if (method === "POST" && pathname === "/api/license/verify") {
      let body: { key?: string } = {};
      try {
        body = JSON.parse(await readBoundedText(request, 8192)) as { key?: string };
      } catch {
        return json({ error: "Invalid JSON." }, 400);
      }
      const key = String(body.key || "").trim();
      if (!key) {
        return json({ active: false, tier: "community", reason: "No license key provided." });
      }
      if (env.POLAR_ORGANIZATION_ID) {
        const res = await fetch("https://api.polar.sh/v1/customer-portal/license-keys/validate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key, organization_id: env.POLAR_ORGANIZATION_ID }),
        });
        if (!res.ok) {
          return json({ active: false, tier: "community", reason: "License key invalid or expired." }, 200);
        }
        const polar = (await res.json()) as { status?: string; benefit_id?: string };
        const active = polar.status === "granted";
        return json({ active, tier: active ? "pro" : "community", status: polar.status ?? "unknown" });
      }
      return json({
        active: false,
        tier: "community",
        reason: "License provider not yet configured (set POLAR_ORGANIZATION_ID secret to enable Pro/Teams keys).",
      });
    }

    return json({ error: "Not found" }, 404);
  },
};
