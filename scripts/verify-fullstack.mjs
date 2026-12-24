import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright";
import { reviewQueue, snapshot } from "./source-edits.mjs";
import { startPreview } from "./postai-preview.mjs";

const root = fs.realpathSync(process.argv[2]);
const originalFiles = snapshot(root, { fullStack: true });
assert.ok(originalFiles.has("server.js"), "Expected fullStack snapshot to include server.js");
assert.ok(originalFiles.has("src.jsx"), "Expected fullStack snapshot to include src.jsx");

const queue = reviewQueue(root, { fullStack: true });

// 1. Propose a coordinated Backend (server.js) + Frontend (src.jsx) change
const serverAnchor = 'app.get("/api/state",';
const serverBefore = originalFiles.get("server.js").includes(serverAnchor)
  ? serverAnchor
  : 'app.disable("x-powered-by");';
assert.ok(originalFiles.get("server.js").includes(serverBefore), "Could not locate server.js anchor");

const serverEdit = {
  file: "server.js",
  before: serverBefore,
  after:
    serverBefore === serverAnchor
      ? 'app.get("/api/vcr-fullstack-check", (req, res) => res.json({ ok: true, badge: "SHADOW-BACKEND-LIVE" }));\n' +
        serverAnchor
      : serverBefore +
        '\napp.get("/api/vcr-fullstack-check", (req, res) => res.json({ ok: true, badge: "SHADOW-BACKEND-LIVE" }));',
};

const srcAnchor = 'placeholder="Search questions and tags"';
assert.ok(originalFiles.get("src.jsx").includes(srcAnchor), "Could not locate src.jsx anchor");
const srcEdit = {
  file: "src.jsx",
  before: srcAnchor,
  after:
    srcAnchor +
    ' data-vcr-fs="1" onFocus={async e=>{const el=e.currentTarget; const r=await fetch("/api/vcr-fullstack-check").then(x=>x.json()); el.setAttribute("data-fs-badge", r.badge);}}',
};

const proposal = queue.propose(
  originalFiles,
  { selector: "header input", route: "#/", request: "Add /api/vcr-fullstack-check backend route and fetch it on search focus" },
  { reply: "Adds /api/vcr-fullstack-check in server.js and calls it from src.jsx", styles: {}, edits: [serverEdit, srcEdit] },
);
assert.equal(proposal.touchesBackend, true, "Expected touchesBackend=true for server.js edit");

let preview;
const host = http.createServer((req, res) =>
  res.end('<iframe width="960" height="800" sandbox="allow-scripts" src="' + preview.url + '#/"></iframe>'),
);
await new Promise((r) => host.listen(0, "127.0.0.1", r));
const hostOrigin = "http://127.0.0.1:" + host.address().port;
const browser = await chromium.launch();

try {
  // 2. Run isolated full-stack shadow preview and verify BOTH modified server.js and src.jsx work together
  preview = await startPreview(root, queue.preview(proposal.id), hostOrigin);
  const shadowDir = preview.shadowDir;
  assert.ok(fs.existsSync(shadowDir), "Expected isolated shadowDir to exist while preview is running");

  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const apiMsgs = [];
  await page.exposeFunction("__onMsg", (m) => apiMsgs.push(m));
  await page.addInitScript(() => {
    window.addEventListener("message", (e) => {
      if (e.data?.type === "test-api") window.__onMsg(e.data);
    });
  });

  await page.goto(hostOrigin);
  const frame = page.frameLocator("iframe");
  const search = frame.getByLabel("Search", { exact: true });
  await search.waitFor();
  await search.focus();
  await frame.locator('input[data-fs-badge="SHADOW-BACKEND-LIVE"]').waitFor();

  const logs = preview.getLogs();
  assert.ok(
    logs.api.some((entry) => entry.path === "/api/vcr-fullstack-check" && entry.status === 200),
    "Expected preview API logs to record GET /api/vcr-fullstack-check 200",
  );
  assert.ok(
    apiMsgs.some((m) => m.path === "/api/vcr-fullstack-check" && m.status === 200),
    "Expected postMessage test-api telemetry for /api/vcr-fullstack-check",
  );

  // Verify real workspace files on disk are completely untouched
  assert.deepEqual(snapshot(root, { fullStack: true }), originalFiles);

  // Verify real backend (if running on 3000) does NOT have the shadow endpoint
  try {
    const realRes = await fetch("http://127.0.0.1:3000/api/vcr-fullstack-check");
    const txt = await realRes.text();
    assert.ok(!txt.includes("SHADOW-BACKEND-LIVE"), "Real backend should not serve shadow route");
  } catch {
    // Real server not running — also fine
  }

  preview.close();
  preview = null;

  // 3. Verify backend startup crash surfaces exact stderr error cleanly without touching workspace
  const crashProposal = queue.propose(
    originalFiles,
    { selector: "header", route: "#/", request: "Simulated backend startup crash" },
    {
      reply: "Broken server.js test",
      styles: {},
      edits: [
        {
          file: "server.js",
          before: 'app.disable("x-powered-by");',
          after: 'app.disable("x-powered-by");\nthrow new Error("VCR_SIMULATED_CRASH");',
        },
      ],
    },
  );
  let crashError = "";
  try {
    preview = await startPreview(root, queue.preview(crashProposal.id), hostOrigin);
  } catch (err) {
    crashError = err.message;
  }
  assert.ok(crashError.includes("VCR_SIMULATED_CRASH"), "Expected backend crash stderr in error, got: " + crashError);
  assert.deepEqual(snapshot(root, { fullStack: true }), originalFiles);

  // 4. Verify atomic multi-file Accept & apply + byte-identical Undo across server.js + src.jsx
  const applied = queue.decide(proposal.id, "accept");
  assert.equal(applied.state, "applied");
  assert.ok(fs.readFileSync(path.join(root, "server.js"), "utf8").includes("SHADOW-BACKEND-LIVE"));
  assert.ok(fs.readFileSync(path.join(root, "src.jsx"), "utf8").includes("vcr-fullstack-check"));

  const undone = queue.decide(proposal.id, "undo");
  assert.equal(undone.state, "undone");
  assert.deepEqual(snapshot(root, { fullStack: true }), originalFiles);

  console.log("PASS full-stack shadow backend+UI preview, live API telemetry, crash isolation, and atomic multi-file apply/undo.");
} finally {
  preview?.close();
  // Ensure clean workspace restore on any failure
  for (const [rel, text] of originalFiles) {
    const file = path.join(root, rel);
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") !== text) {
      fs.writeFileSync(file, text, "utf8");
    }
  }
  await browser.close();
  host.close();
}
