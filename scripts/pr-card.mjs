// Generates a self-contained interactive Visual PR Evidence Card (HTML) and
// GitHub/GitLab Pull Request Markdown summary from AMirror comparison & verification data.
import fs from "node:fs";
import path from "node:path";

function escHtml(input) {
  return String(input ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatRatio(ratio) {
  if (typeof ratio !== "number" || ratio < 0) return "n/a";
  return `${(ratio * 100).toFixed(2)}%`;
}

export function buildPrMarkdown({
  projectName,
  beforeLabel,
  afterLabel,
  comparison,
  verifyReport,
  htmlFileName = "amirror-pr-card.html",
}) {
  const changes = Array.isArray(comparison?.changes) ? comparison.changes : [];
  const fileDiffs = Array.isArray(comparison?.fileDiffs) ? comparison.fileDiffs : [];
  const counts = {
    added: changes.filter((c) => c.kind === "added").length,
    removed: changes.filter((c) => c.kind === "removed").length,
    style_changed: changes.filter((c) => c.kind === "style_changed").length,
    content_changed: changes.filter((c) => c.kind === "content_changed").length,
    moved: changes.filter((c) => c.kind === "moved").length,
  };
  const totalAdded = fileDiffs.reduce((n, f) => n + (f.added || 0), 0);
  const totalRemoved = fileDiffs.reduce((n, f) => n + (f.removed || 0), 0);

  const lines = [
    `## AMirror Visual & Behavioral Diff — \`${projectName}\``,
    "",
    `| Metric | Value |`,
    `| :--- | :--- |`,
    `| **Checkpoints** | \`${beforeLabel}\` -> \`${afterLabel}\` |`,
    `| **Pixel Diff** | **${formatRatio(comparison?.ratio)}** |`,
    `| **Semantic UI Changes** | ${changes.length} total (${counts.added} added, ${counts.removed} removed, ${counts.style_changed} style, ${counts.content_changed} content, ${counts.moved} layout shifts) |`,
    `| **Source Diff** | ${fileDiffs.length} file(s) (\`+${totalAdded}\` / \`-${totalRemoved}\` lines) |`,
  ];

  if (verifyReport) {
    lines.push(
      `| **UI Verification** | ${verifyReport.passed ? "PASS" : "FAIL"} (${verifyReport.score}/100 across ${(verifyReport.viewports || []).map((v) => v.viewport).join(", ")}) |`,
    );
  }
  lines.push("");

  if (changes.length > 0) {
    lines.push("### Semantic Visual Changes", "");
    for (const ch of changes.slice(0, 15)) {
      const shift = ch.shiftDelta ? ` (shifted dx=${ch.shiftDelta.dx}px, dy=${ch.shiftDelta.dy}px)` : "";
      lines.push(`- **\`${ch.kind}\`** · ${ch.summary}${shift}`);
    }
    if (changes.length > 15) {
      lines.push(`- *...and ${changes.length - 15} more changes*`);
    }
    lines.push("");
  }

  if (fileDiffs.length > 0) {
    lines.push("### Changed Files", "");
    for (const fd of fileDiffs.slice(0, 15)) {
      lines.push(`- \`${fd.file}\` (${fd.status}: \`+${fd.added}\` / \`-${fd.removed}\`)`);
    }
    lines.push("");
  }

  if (verifyReport?.issues?.length > 0) {
    lines.push("### UI Verification Alerts", "");
    for (const issue of verifyReport.issues.slice(0, 10)) {
      lines.push(`- **[${issue.severity.toUpperCase()} · ${issue.viewport} · ${issue.category}]** ${issue.message}`);
    }
    lines.push("");
  }

  lines.push(
    `> Interactive Before/After slider exported to \`${htmlFileName}\` · Verified locally with **AMirror** (https://github.com/soliluqoy/amirror)`,
  );
  return lines.join("\n");
}

export function buildPrCardHtml({
  projectName,
  beforeLabel,
  afterLabel,
  comparison,
  verifyReport,
  markdown,
}) {
  const beforeImg = typeof comparison?.before === "string" ? comparison.before : "";
  const afterImg = typeof comparison?.after === "string" ? comparison.after : "";
  const rawDiffImg = typeof comparison?.raw === "string" ? comparison.raw : "";
  const changes = Array.isArray(comparison?.changes) ? comparison.changes : [];
  const fileDiffs = Array.isArray(comparison?.fileDiffs) ? comparison.fileDiffs : [];
  const generatedAt = new Date().toISOString();
  const prMarkdown =
    typeof markdown === "string" && markdown
      ? markdown
      : buildPrMarkdown({ projectName, beforeLabel, afterLabel, comparison, verifyReport });
  const safeJson = (val) => JSON.stringify(val).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

  const changeRows = changes.length
    ? changes
        .slice(0, 40)
        .map((c) => {
          const shift = c.shiftDelta ? ` <span class="meta">dx=${c.shiftDelta.dx}px, dy=${c.shiftDelta.dy}px</span>` : "";
          return `<div class="chg"><span class="pill ${escHtml(c.kind)}">${escHtml(c.kind)}</span><span>${escHtml(c.summary)}${shift}</span></div>`;
        })
        .join("\n")
    : `<div class="empty">No semantic DOM changes detected between checkpoints.</div>`;

  const fileRows = fileDiffs.length
    ? fileDiffs
        .slice(0, 20)
        .map((f) => {
          const hunks = (f.hunks || [])
            .slice(0, 3)
            .map((h) =>
              (h.lines || [])
                .slice(0, 30)
                .map((l) => {
                  const cls = l.kind === "add" ? "add" : l.kind === "del" ? "del" : "ctx";
                  const pfx = l.kind === "add" ? "+ " : l.kind === "del" ? "- " : "  ";
                  return `<div class="dl ${cls}">${escHtml(pfx + l.text)}</div>`;
                })
                .join(""),
            )
            .join("");
          return `<details class="fdiff"><summary><code>${escHtml(f.file)}</code><span class="meta">+${f.added || 0} / -${f.removed || 0}</span></summary><div class="code">${hunks || '<div class="dl ctx">(summary only)</div>'}</div></details>`;
        })
        .join("\n")
    : `<div class="empty">No source file diffs recorded between these checkpoints.</div>`;

  const verifyBadge = verifyReport
    ? `<span class="badge ${verifyReport.passed ? "ok" : "bad"}">UI Verify: ${verifyReport.passed ? "PASS" : "FAIL"} (${verifyReport.score}/100)</span>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AMirror PR Evidence · ${escHtml(projectName)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;font:14px/1.5 system-ui,-apple-system,sans-serif;background:#0e1217;color:#e7edf3;color-scheme:dark}
header{display:flex;flex-wrap:wrap;align-items:center;gap:12px;padding:14px 20px;border-bottom:1px solid #242c35;background:#131820}
header h1{margin:0;font-size:17px;letter-spacing:-.01em}
.badge{font-size:12px;padding:3px 10px;border-radius:999px;background:#1b242d;border:1px solid #303d4b;color:#93e9d2}
.badge.ok{background:#123329;border-color:#266956;color:#9cf7dc}
.badge.bad{background:#3a1b22;border-color:#743444;color:#ffb4c0}
.tabs{margin-left:auto;display:flex;gap:6px}
button{font:inherit;font-size:13px;padding:6px 12px;border-radius:8px;border:1px solid #343f4b;background:#1c222a;color:#e7edf3;cursor:pointer}
button.active{background:#7cead0;color:#0d231e;border-color:transparent;font-weight:650}
main{max-width:1320px;margin:0 auto;padding:18px 20px;display:grid;gap:18px}
.stage{background:#151b23;border:1px solid #27313d;border-radius:12px;padding:14px;overflow:hidden}
.split-wrap{position:relative;width:100%;max-height:70vh;overflow:auto;border-radius:8px;background:#0b0e12}
.split-box{position:relative;display:inline-block;width:100%;cursor:ew-resize;touch-action:none}
.split-box img{display:block;width:100%;height:auto;user-select:none;pointer-events:none}
.split-after{position:absolute;inset:0;overflow:hidden;border-right:2px solid #7cead0;pointer-events:none}
.split-after img{max-width:none}
.split-handle{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:30px;height:30px;border-radius:50%;background:#131820;border:2px solid #7cead0;color:#7cead0;display:grid;place-items:center;font:700 13px/1 system-ui;pointer-events:none;box-shadow:0 2px 10px #000a}
.slider-row{display:flex;align-items:center;gap:10px;margin-top:10px;color:#9eb0bf;font-size:13px}
.slider-row input{flex:1;accent-color:#7cead0}
.sbs{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.sbs figure{margin:0}
.sbs figcaption{font-size:12px;color:#9eb0bf;margin-bottom:6px}
.sbs img,.diff-img{width:100%;border-radius:8px;border:1px solid #27313d}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media(max-width:900px){.grid,.sbs{grid-template-columns:1fr}}
.card{background:#151b23;border:1px solid #27313d;border-radius:12px;padding:14px}
.card h2{margin:0 0 10px;font-size:15px}
.chg{display:flex;align-items:flex-start;gap:8px;padding:6px 0;border-bottom:1px solid #1f2731;font-size:13px}
.pill{font-size:11px;padding:2px 7px;border-radius:6px;text-transform:uppercase;font-weight:650;white-space:nowrap}
.pill.added{background:#123429;color:#9ef6da}.pill.removed{background:#3e1d25;color:#ffb4be}
.pill.moved{background:#232c3a;color:#9bc4ff}.pill.style_changed{background:#2e2442;color:#d6b8ff}
.pill.content_changed{background:#342b17;color:#ffe09c}
.meta{color:#8fa1b2;font-size:12px;margin-left:6px}
.fdiff{border:1px solid #252f3a;border-radius:8px;margin-bottom:8px;overflow:hidden}
.fdiff summary{padding:8px 10px;background:#1b222b;cursor:pointer;display:flex;justify-content:space-between}
.code{font:12px/1.45 Consolas,monospace;max-height:220px;overflow:auto;background:#0e1217}
.dl{padding:1px 10px;white-space:pre-wrap;overflow-wrap:anywhere}
.dl.add{background:#112e24;color:#a5f9de}.dl.del{background:#381a21;color:#ffc4cc}.dl.ctx{color:#93a4b4}
.empty{color:#8fa1b2;font-size:13px;padding:8px 0}
footer{padding:14px 20px;text-align:center;color:#7f91a2;font-size:12px;border-top:1px solid #212832}
footer a{color:#7cead0;text-decoration:none}
[hidden]{display:none!important}
</style>
</head>
<body>
<header>
  <h1>AMirror · ${escHtml(projectName)}</h1>
  <span class="badge">${escHtml(beforeLabel)} → ${escHtml(afterLabel)}</span>
  <span class="badge">Pixel diff: ${escHtml(formatRatio(comparison?.ratio))}</span>
  <span class="badge">${changes.length} semantic change(s)</span>
  ${verifyBadge}
  <div class="tabs">
    <button id="mSplit" class="active">Split slider</button>
    <button id="mSbs">Side by side</button>
    ${rawDiffImg ? '<button id="mDiff">Pixel diff</button>' : ""}
    <button id="copyMd" title="Copy PR Markdown summary to clipboard">Copy PR Markdown</button>
  </div>
</header>
<main>
  <section class="stage">
    <div id="vSplit">
      ${
        beforeImg && afterImg
          ? `<div class="split-wrap"><div class="split-box" id="sbox" title="Drag across image to compare Before and After"><img id="aimg" alt="After"><div class="split-after" id="clip" style="width:50%"><img id="bimg" alt="Before"></div><div class="split-handle" id="shandle" aria-hidden="true">‹›</div></div></div>
      <div class="slider-row"><span>Before (${escHtml(beforeLabel)})</span><input id="rng" type="range" min="0" max="100" value="50"><span>After (${escHtml(afterLabel)})</span></div>`
          : `<div class="empty">Visual frames unavailable for one or both checkpoints.</div>`
      }
    </div>
    <div id="vSbs" class="sbs" hidden>
      <figure><figcaption>Before (${escHtml(beforeLabel)})</figcaption>${beforeImg ? `<img id="sbsBefore" alt="Before">` : '<div class="empty">Unavailable</div>'}</figure>
      <figure><figcaption>After (${escHtml(afterLabel)})</figcaption>${afterImg ? `<img id="sbsAfter" alt="After">` : '<div class="empty">Unavailable</div>'}</figure>
    </div>
    ${rawDiffImg ? `<div id="vDiff" hidden><img class="diff-img" id="diffImg" alt="Pixel diff"></div>` : ""}
  </section>
  <section class="grid">
    <div class="card"><h2>Semantic Visual Changes (${changes.length})</h2>${changeRows}</div>
    <div class="card"><h2>Source Code Diff (${fileDiffs.length} file${fileDiffs.length === 1 ? "" : "s"})</h2>${fileRows}</div>
  </section>
</main>
<footer>Generated ${escHtml(generatedAt)} with <a href="https://github.com/soliluqoy/amirror" target="_blank" rel="noreferrer">AMirror</a> — Live Split Full-Stack Sandbox &amp; Visual Diff</footer>
<script>
const $=id=>document.getElementById(id);
const BEFORE_IMG=${safeJson(beforeImg)};
const AFTER_IMG=${safeJson(afterImg)};
const DIFF_IMG=${safeJson(rawDiffImg)};
const PR_MARKDOWN=${safeJson(prMarkdown)};
for(const [id,src] of [["bimg",BEFORE_IMG],["sbsBefore",BEFORE_IMG],["aimg",AFTER_IMG],["sbsAfter",AFTER_IMG],["diffImg",DIFF_IMG]]){
  const el=$(id);if(el&&src)el.src=src;
}
const rng=$("rng"),clip=$("clip"),bimg=$("bimg"),sbox=$("sbox"),shandle=$("shandle");
function syncW(){if(bimg&&sbox)bimg.style.width=sbox.clientWidth+"px";}
function setPct(v){
  const pct=Math.max(0,Math.min(100,Math.round(v*10)/10));
  if(clip)clip.style.width=pct+"%";
  if(shandle)shandle.style.left=pct+"%";
  if(rng)rng.value=String(Math.round(pct));
}
if(rng&&clip){
  rng.oninput=()=>setPct(Number(rng.value));
  if(sbox){
    const updateFromClientX=clientX=>{
      const r=sbox.getBoundingClientRect();
      if(r.width>0)setPct((100*(clientX-r.left))/r.width);
    };
    sbox.onpointerdown=e=>{if(e.button!==0)return;sbox.setPointerCapture(e.pointerId);updateFromClientX(e.clientX);};
    sbox.onpointermove=e=>{if(sbox.hasPointerCapture(e.pointerId))updateFromClientX(e.clientX);};
  }
  window.addEventListener("resize",syncW);
  if(bimg)bimg.onload=syncW;
  syncW();
}
function setMode(m){
  for(const [id,v] of [["mSplit","vSplit"],["mSbs","vSbs"],["mDiff","vDiff"]]){
    if($(id))$(id).classList.toggle("active",id===m);
    if($(v))$(v).hidden=id!==m;
  }
  syncW();
}
if($("mSplit"))$("mSplit").onclick=()=>setMode("mSplit");
if($("mSbs"))$("mSbs").onclick=()=>setMode("mSbs");
if($("mDiff"))$("mDiff").onclick=()=>setMode("mDiff");
if($("copyMd"))$("copyMd").onclick=async()=>{
  const btn=$("copyMd");
  try{
    await navigator.clipboard.writeText(PR_MARKDOWN);
    btn.textContent="Copied!";
    setTimeout(()=>{btn.textContent="Copy PR Markdown";},1500);
  }catch{
    prompt("Copy PR Markdown:",PR_MARKDOWN);
  }
};
</script>
</body>
</html>`;
}

export function writePrEvidenceCard({
  workspacePath,
  beforeLabel,
  afterLabel,
  comparison,
  verifyReport,
  outDir,
}) {
  const projectName = path.basename(workspacePath) || "project";
  const targetDir = outDir ? path.resolve(outDir) : path.join(workspacePath, ".amirror-pr");
  fs.mkdirSync(targetDir, { recursive: true });
  const htmlPath = path.join(targetDir, "amirror-pr-card.html");
  const markdownPath = path.join(targetDir, "amirror-pr-summary.md");

  const markdown = buildPrMarkdown({
    projectName,
    beforeLabel,
    afterLabel,
    comparison,
    verifyReport,
    htmlFileName: path.basename(htmlPath),
  });
  const html = buildPrCardHtml({ projectName, beforeLabel, afterLabel, comparison, verifyReport, markdown });

  fs.writeFileSync(htmlPath, html, "utf8");
  fs.writeFileSync(markdownPath, markdown, "utf8");

  return {
    outDir: targetDir,
    htmlPath,
    markdownPath,
    html,
    markdown,
    projectName,
    beforeLabel,
    afterLabel,
    changeCount: Array.isArray(comparison?.changes) ? comparison.changes.length : 0,
    fileDiffCount: Array.isArray(comparison?.fileDiffs) ? comparison.fileDiffs.length : 0,
    pixelDiffRatio: typeof comparison?.ratio === "number" ? comparison.ratio : -1,
    verified: typeof verifyReport?.passed === "boolean" ? verifyReport.passed : undefined,
  };
}

export const DEFAULT_PR_CLOUD_URL =
  process.env.AMIRROR_CLOUD_URL || "https://amirror-pr-cloud.solehudinthehu.workers.dev";

/**
 * Publishes an exported PR Evidence Card to AMirror PR Cloud (Cloudflare Workers + R2)
 * and updates amirror-pr-summary.md with the live clickable preview URL.
 */
export async function publishPrEvidenceCard(card, options = {}) {
  const endpoint = String(options.cloudUrl || DEFAULT_PR_CLOUD_URL).replace(/\/+$/, "");
  const token = options.token || process.env.AMIRROR_CLOUD_TOKEN || "";
  const html = card.html || fs.readFileSync(card.htmlPath, "utf8");
  const markdown = card.markdown || fs.readFileSync(card.markdownPath, "utf8");

  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${endpoint}/api/cards`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      html,
      markdown,
      projectName: card.projectName,
      beforeLabel: card.beforeLabel,
      afterLabel: card.afterLabel,
      changeCount: card.changeCount,
      fileDiffCount: card.fileDiffCount,
      pixelDiffRatio: card.pixelDiffRatio,
      verified: card.verified,
      ...(typeof options.ttlDays === "number" ? { ttlDays: options.ttlDays } : {}),
    }),
    signal: AbortSignal.timeout(30000),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `PR Cloud publish failed (HTTP ${res.status})`);
  }

  if (card.markdownPath && typeof data.markdown === "string") {
    fs.writeFileSync(card.markdownPath, data.markdown, "utf8");
  }

  return {
    id: data.id,
    url: data.url,
    markdownUrl: data.markdownUrl,
    metaUrl: data.metaUrl,
    expiresAt: data.expiresAt,
    deleteToken: data.deleteToken,
    markdown: data.markdown,
  };
}
