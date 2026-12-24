# Personal Desktop Setup Guide & Measured Limits

This guide covers installing, configuring, operating, and troubleshooting **Visual Change Review** on Windows for personal desktop use.

---

## 1. Prerequisites & Runner Requirements

Verified on **Windows 10 Pro (Build 19045, x64)**:

- **Node.js `v24.x`** (tested on `v24.22.3`; uses built-in `node:sqlite` — no C++ compiler required)
- **Git** (tested on `2.56.1.windows.2`)
- **Playwright Chromium** (`npx playwright install chromium`)
- **Windows Native Isolation (`windows_appcontainer`)**: Uses built-in Windows `.NET Framework` compiler (`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`) to compile `packages/isolation/native/VcrAppContainerRunner.exe` with Win32 AppContainer + Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`). No Visual Studio / C++ / Rust / .NET SDK install is required.
- **Docker Isolation (`docker`)**: Requires Docker Desktop with Linux containers running (tested on Docker `29.8.2`, WSL2 Ubuntu, image `node:24-alpine`). Runs `--user 1000:1000 --read-only --cap-drop=ALL --security-opt no-new-privileges:true --network=none`.
- **Fail-closed guarantee**: If a preferred runner is unavailable and the other cannot satisfy the same isolation boundary, canvas edits remain pending and **never** silently fall back to unrestricted host execution.

---

## 2. Install and use the desktop plugin

Run from the repository root in PowerShell with Node 24, the Codex CLI and the Windows ChatGPT desktop app installed.

```powershell
npm ci
npx playwright install chromium
.\scripts\install-desktop.ps1
node scripts/verify-install.mjs
```

The installer builds the project, stages a versioned runtime in `%LOCALAPPDATA%\VisualChangeReviewDesktop`, and registers `visual-change-review@vcr-local` with the local plugin marketplace. Edits in the checkout do not change installed code. Reinstall to pick up changes. The original checkout manifests target the development machine. Use the installer to generate paths for your machine.

1. Start a new local project chat. If the plugin is missing, quit and reopen ChatGPT. Ask "Open Visual Change Review for this workspace." The skill supplies the absolute project folder to `vcr_open_panel`.
2. Start your local development app. Enter a trusted, read-only local URL such as `http://localhost:3000/`, select a viewport and choose **Capture**. Edit the app, capture again and choose the Before and After checkpoints. Select an element in After or use J/K to navigate changes. **Attach selection to chat** requests a context update. It does not send a message. If the host declines, copy the displayed text into chat.
3. For automatic recording, first review the four plugin commands in **Settings > Hooks**. SessionStart and PreToolUse log lifecycle metadata. PostToolUse and Stop can trigger captures for a monitored workspace. Choose **Capture & monitor** for the desired URL. Source changes also trigger recording on filesystems supporting recursive watches. The panel follows distinct frames automatically. Selecting an element pins the comparison until **Show latest**. **Pause** stops future triggers. The monitor is in memory and must be started again after the local service exits. Pending events can be coalesced. An in-flight capture may finish after pause.
4. Manual tools work without trusted hooks. Ask "Use Visual Change Review to capture http://localhost:3000/ for this workspace" or "Compare the last two Visual Change Review checkpoints." If the panel does not render, the MCP tools still return summaries.

### Current release limits

- Desktop captures store viewport screenshots and element metadata in local history. They do not snapshot source, replay a signed-in tab or reconstruct an offline baseline. The browser starts fresh on every capture. Same-origin HTTP GET and HEAD requests are supported. External assets, other origins, service workers, WebSockets and POST requests are blocked by default. Embedded or live app behavior can differ. Use only trusted development pages without sensitive data or GET side effects.
- Password inputs and elements marked `data-vcr-private` are masked by default in this path. Review screenshots before sharing. Selectors, text and scope are included when you attach a selection. History persists. The hook log keeps recent event metadata, including workspace paths, without copying raw tool input or output.
- Review flags are local annotations for the current comparison. Isolated preview, approval, apply, rollback and backup are library workflows tested separately. There is no desktop tool for applying an edit. The following sections describe the underlying libraries and their test results.

### Verification and removal

```powershell
npm run build
npm test
npm run verify:phase1
npm run verify:phase6
npm run verify:phase7
npm run verify:desktop -- "$HOME\.codex\plugins\cache\vcr-local\visual-change-review\0.2.0"
node scripts/verify-install.mjs
```

The desktop test runs the MCP panel in a Chromium iframe with a test host. The installation check starts a fresh app server on the configured user profile and exercises a temporary project without submitting a model turn. After hook approval, use `npm run verify:install -- --hooks` to trigger all four lifecycle events in an ephemeral test thread using a local response fixture and a fixed Write-Output command. The test uses a separate temporary store. Neither test controls the ChatGPT window. Remove the plugin with `codex plugin remove visual-change-review@vcr-local`. This leaves local history and staged runtime files intact.

## 3. Central Storage Configuration, Backup & Relocation

- **Default store folder:** `%LOCALAPPDATA%\VisualChangeReview` (override with `VCR_STORE_DIR`).
- **Retention policy:** Permanent by default. History is **never** automatically pruned or expired, even if disk space runs low. Full-disk (`ENOSPC`) errors alert immediately, record a gap/failure, and leave all earlier checkpoints intact.
- **Deduplication:** Identical files, dependencies, and frames are stored once by SHA-256 hash across checkpoints and projects (`objects/<prefix>/<hash>`). Explicit deletion of a single checkpoint only reclaims blobs unreferenced across all projects.
- **Backup & Restore:** Use `DurableHistoryStore.exportProject(projectId, exportDir)` and `restoreProject(exportDir)` to transfer a single project cleanly into an empty store with zero unrelated project records.
- **Relocation:** Use `DurableHistoryStore.relocateStore(sourceDir, targetDir)`. All blobs and SQLite integrity are verified in the destination before switching; the original directory is preserved until manually deleted by the owner.

---

## 4. Privacy Exclusions & Test Data

- **Automatic defaults:** `.env*`, private keys (`*.pem`, `*.key`, `*.p12`, `*.pfx`), credential/cookie stores, production DBs (`prod*.sqlite`), and generated JS bundles containing accidental secret patterns (e.g., `.next/` chunks with embedded tokens) are excluded automatically and flagged with their replay impact.
- **Manual exclusions:** Configure `page`, `selector`, `region`, `source_glob`, and `test_data_allow` rules per project. Visual exclusions are applied to screenshots, thumbnails, full-page stitched captures, DOM element maps (including ancestor and sibling text scrubbing), and chat context attachments **before** persistence.
- **Important note:** Adding or editing a privacy rule applies to future captures and does not retroactively erase earlier saved snapshots.

---

## 5. Recovery Workflows

| Condition | Behavior | Recovery Action |
|---|---|---|
| **Offline start** | Preserves saved source (uncommitted + untracked files) as `source_only`; ordinary coding continues immediately. | Run `reconstructOfflineBaseline` when dependencies/runtime are ready; reconstructed view is labeled `reconstructed` separately. |
| **Transient build/capture error** | Retries with exponential backoff; earlier checkpoints stay intact. | Resolves automatically once app recovers. |
| **Expired auth (`401`/`403`) or full disk (`ENOSPC`)** | Stops retrying immediately, raises alert, logs `failed`, keeps ordinary coding running. | Sign in or free disk space, then resume. |
| **Recorder overload** | Drops excess queued jobs cleanly and writes a `recording_gap` checkpoint with exact `[from, to]` interval and `droppedCount`. | Never backdated; later captures keep their real timestamps. |
| **External file drift during canvas review** | Rejects stale approval (`StaleApprovalError`), preserves user's newer work untouched. | Regenerate isolated preview against latest files and re-approve. |
| **Interrupted apply** | Write journal rolls back all touched files from recovery backups cleanly. | Retry apply with a fresh or same `operationId` after verifying workspace state. |

---

## 6. Measured Performance & Storage Limits (Observed on This Workstation)

From [phase2-recording-report.json](evidence/phase2-recording-report.json), [phase4-diff-report.json](evidence/phase4-diff-report.json), [phase5-isolation-apply-report.json](evidence/phase5-isolation-apply-report.json), and [phase7-e2e-report.json](evidence/phase7-e2e-report.json):

- **Capture latency (Playwright + stability check + redaction + CAS write):** `550–960 ms` (avg `676 ms`) per stable capture.
- **Scripted transition fidelity:** `8 / 8` transitions captured (`0` missed), including modal open/close/reopen and continuous 1s clock + CSS animation (moving tile isolated automatically).
- **Storage footprint (8 full desktop/mobile captures + thumbnails + stitched full page + source/deps):** `1.15 MB` total unique bytes (`14.4 KB` source, `1.2 KB` deps, `1.02 MB` frames, `119 KB` metadata). At 10 distinct visual events/minute, projected frame growth is ~`73 MiB/hour`.
- **Isolation runner overhead:** Windows AppContainer canary `3.2 s`; Docker (`node:24-alpine`) canary `6.1 s`; full Phase 5 dual-runner suite `3.6 s`.

---

## 7. Remaining desktop checks

See the [capability matrix](capability-matrix.md). The live ChatGPT window, hook delivery in a live chat, actual composer context, host browser destination and long-session behavior still require interactive verification.

### Optional local session bootstrap

For a trusted local app that creates a guest on startup, put a JSON array in `session-origins.json` in the service store (Windows default `%LOCALAPPDATA%\VisualChangeReview`). Example entry inside the array:

    {"workspacePath":"C:\\projects\\example","origin":"http://127.0.0.1:5173","cookie":"guest"}

Use the canonical workspace path, exact origin and guest cookie name. The only additional request allowed per capture is the first same-origin POST to `/api/session` with content type `application/json` and body `{}`. This can create a real guest account. The named cookie is reused in memory for this workspace and origin until service exit. Removing the entry disables reuse and POST on the next capture. Never configure a privileged account. Use a server that serves current edits, or rebuild static assets before capturing.

### Full-window browser review

With the service running and the panel built, run this command from the plugin checkout, substituting your workspace path.

```powershell
node scripts/viewer.mjs "C:\projects\example"
```

Append `--open` to launch your default browser directly. Otherwise open the printed private link in your preferred browser on the same machine. The link expires after 15 minutes or its first use. You can refresh the same tab. Launch again for another browser window. The viewer follows an existing monitor and can only read the selected workspace's timeline and comparisons. Manage captures and attach selections in Codex. Press Ctrl+C in the launch terminal to stop the viewer. It also stops after two hours without authenticated requests.

To check the integration, run `node scripts/verify-viewer.mjs "C:\projects\example"` with a workspace that has saved screenshots.

### Live browse and select

For local PostAI development, serve a copy of `scripts/live-frame.html` as `/__vcr_live.html` on the Vite origin. Keep this file out of production. Start the site and review service, then run:

    node scripts/viewer.mjs C:\zsolusi\postai-website --live http://127.0.0.1:5173 --open

The original pane is a real site. Actions there can change data. The right pane mirrors the DOM without replaying scripts or form submissions. Credentials, typed values, private elements, nested frames, canvas pixels and some dynamic state are excluded or unsupported. Use a trusted local app. Reload site picks up saved source edits. History retains the monitored checkpoint viewer.

Click an element on the right, optionally select its parent, and describe a change. Ask Codex uses the signed-in CLI in a fresh read-only temporary directory. It submits the request, CSS selector, selected computed styles and prior styling proposal. The CLI may use account credits. No project source is sent as part of that prompt. Numbered CSS edits exist in memory per route until the tab reloads. Use Copy CSS to keep a rule. Selectors can become stale after a layout change. This mode cannot apply source edits or change app logic. Without --live the viewer exposes no request endpoint.

Run `node scripts/verify-live.mjs C:\zsolusi\postai-website` to test navigation. Add `--ask` for two real CLI requests.

### Source review

Add `--source` to the live launcher to enable numbered source proposals for an explicitly selected local project:

    node scripts/viewer.mjs C:\zsolusi\postai-website --live http://127.0.0.1:5173 --source --open

The Source review header identifies this mode. Ask Codex sends relevant frontend excerpts, the route, selector, selected styles and request to a separate read-only CLI session. Use only with trusted local projects whose frontend code is suitable to share. Each request gets its own number. Close a diff to defer the decision. Click the number to reopen it. CSS can be previewed on the right. Functional behavior runs after acceptance. Review all changed code before accepting because the dev server can execute it.

Accept & apply writes the reviewed replacements, then reloads the dev site. Save unfinished form data first. Reject leaves the project alone. Undo checks the current file before restoring the previous contents. Undo newer overlapping file changes first. An external change requires a fresh proposal. Proposals and undo data last for the current viewer server session, including browser refreshes. No commit or production build is performed.

The snapshot includes existing root JSX, TSX, CSS and common entry files, plus JS, TS, JSX, TSX and CSS under src, app, components and pages. It excludes server files at the root, dependency directories and symlinks. Syntax validation does not verify behavior. Use `node scripts/verify-decisions.mjs` for local queue checks. The PostAI-specific `node scripts/verify-source.mjs C:\zsolusi\postai-website` runs two real requests, temporarily accepts a search handler and undoes it. Use an idle test workspace.
