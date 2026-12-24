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

## 2. Installation & Hook Trust Review

1. Install dependencies and build all packages:
   ```powershell
   npm install
   npx playwright install chromium
   npm run build
   ```
2. Run the full verification suite before enabling on real workspaces:
   ```powershell
   npm test
   node scripts/verify-phase1.mjs
   node scripts/verify-phase6.mjs
   node scripts/verify-phase7-e2e.mjs
   ```
3. Load the local plugin folder `C:\zsolusi\diff-plugin\plugin` in `OpenAI.Codex` (ChatGPT desktop) via Settings -> Plugins / Local Plugins.
4. Review and approve lifecycle hooks (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`) in **Settings -> Hooks**. These hooks record workspace transitions into the local named-pipe daemon (`\\.\pipe\vcr-service-<username>`) without blocking ordinary coding.

---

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

## 7. Known Gaps & Remaining Live Desktop Checks

Per [capability-matrix.md](capability-matrix.md):

1. **Live `OpenAI.Codex` (`26.1218.6710.0`) GUI verification** (plugin load, conversation panel iframe rendering, live hook firing before panel open, composer `ui/message` attachment, `ui/open-link` targeting of the built-in browser, and wire trace confirming `_meta` panel-only payloads stay strictly local) remains marked open until exercised interactively inside the desktop GUI.
2. **Unsaved editor buffers:** Disk snapshots preserve uncommitted and untracked files saved to disk; unsaved in-memory editor buffers require editor integration.
3. **Windows AppContainer localhost preview loopback:** Canary proof verified zero-network isolation (`CapabilityCount = 0`). Serving an interactive HTTP preview *out* of an AppContainer requires a narrow loopback exemption (`CheckNetIsolation`) or using the Docker runner with `-p 127.0.0.1:<port>:<port>`.
4. **Playwright inside embedded frames:** Bundled `OpenAI.Codex` docs note that screenshots of apps containing embedded iframes are unsupported in `mcpapps`; use the blocked-iframe direct-link handoff or Playwright capture in the local daemon.
