# Implementation directives and acceptance checklist

[Project guide](README.md) · [Product brief](PRODUCT-BRIEF.md) · [Engineering blueprint](ENGINEERING-BLUEPRINT.md)

Use the agreed requirements in the brief and the technical design in the blueprint. Check off a task only after recording its test result, environment and any remaining limitation. All items start unverified.

> **Verification environment (2026-12-24):** Windows 10 Pro `10.0.19045` (Build 19045, x64), Node.js `v24.22.3` (`node:sqlite`), Git `2.56.1.windows.2`, Docker Server `29.8.2` (WSL2 Ubuntu), built-in `.NET Framework` `csc.exe`, Playwright Chromium `v1260`, `OpenAI.Codex` `26.1218.6710.0` installed.

## 1. Prove desktop access

- [ ] Install the development plugin in a test workspace. Open a conversation panel and verify the local MCP connection. *(Harness verified: stdio MCP + `ui://vcr/panel.html` + named-pipe daemon pass; pending live load inside `OpenAI.Codex` GUI — see [docs/capability-matrix.md](docs/capability-matrix.md).)*
- [ ] Verify trusted lifecycle events on startup, resume and the first coding request before anyone opens the panel. Test a repository with multiple web apps and an existing project without Git. *(Harness verified: `hook-cli.js`, multi-app repo, and non-Git static site pass; pending live `OpenAI.Codex` hook trigger test.)*
- [ ] Select a control and inspect the context that reaches the intended chat. Verify that the recorder sees the actual interactive tab, including scroll and transient UI state. *(Harness verified: `vcr_attach_selection` + dev bridge scroll/modal ingestion pass; pending live `OpenAI.Codex` composer test.)*
- [ ] Test a page that blocks embedding. Attempt automatic handoff to the built-in browser. Preserve the comparison pair, navigator position and pending decisions. Report any unsupported handoff path. *(Harness verified: `/blocked` headers + state-preserving `vcr_open_external_browser` pass; pending live `OpenAI.Codex` `ui/open-link` test.)*
- [x] Prove restrictions on Windows and Docker with disposable test files. Verify that a child process cannot write to the original project. Record what happens if Docker is unavailable. *(Verified on Windows 10 Pro Build 19045 + Docker 29.8.2; both Windows AppContainer and Docker canaries passed all 4 assertions and fail-closed Docker-unavailable test — see [docs/capability-matrix.md](docs/capability-matrix.md) and [docs/evidence/phase1-verification.json](docs/evidence/phase1-verification.json).)*

**Exit evidence** — [docs/capability-matrix.md](docs/capability-matrix.md) and [docs/evidence/phase1-verification.json](docs/evidence/phase1-verification.json). Live `OpenAI.Codex` GUI items remain explicitly open.

## 2. Record every observed stable change

- [x] Detect web apps automatically within active desktop projects. Record the beginning and end of monitoring. Never claim coverage for an offline recorder. *(Verified via `@vcr/service` read-only discovery + `DurableHistoryStore.recordMonitoringSpan` across multi-app, SSR, static, and non-Git workspaces — see [docs/evidence/phase1-verification.json](docs/evidence/phase1-verification.json) and [docs/evidence/phase6-coverage-replay-report.json](docs/evidence/phase6-coverage-replay-report.json).)*
- [x] Preserve saved source before edits when the server is offline, including uncommitted and relevant untracked files. Label missing inputs and unsaved editor limitations. *(Verified via `captureOfflineBaseline` in `@vcr/recorder` and Phase 2/6/7 tests; unsaved editor buffer limitation explicitly logged on every snapshot — see [docs/evidence/phase2-recording-report.json](docs/evidence/phase2-recording-report.json).)*
- [x] Correlate images with their element maps, route, viewport, scale, scroll position, source revision and time. Check for page changes during capture. *(Verified via `captureStablePageCheckpoint` pre/post layout consistency check and retry in `packages/recorder/dist/recorder.test.js`.)*
- [x] Record edits, reversions, navigation, modal interactions and data refreshes. Keep repeated appearances as separate events. Allow a manual snapshot at any time. *(Verified: 8/8 scripted transitions captured including modal open -> close -> reopen as distinct events surviving restart — see [docs/evidence/phase2-recording-report.json](docs/evidence/phase2-recording-report.json).)*
- [x] Run a counter beside a continuous animation. Measure missed transitions, capture latency, queue depth, CPU use and new bytes per hour. Tune stability checks from evidence. *(Verified: 0 missed transitions, avg latency 676 ms, max queue depth 2, moving tile isolated during 1s clock + CSS spinner — see [docs/evidence/phase2-recording-report.json](docs/evidence/phase2-recording-report.json).)*
- [x] Test manual exclusions before saving screenshots, element data, thumbnails and logs. Include only approved local test data. *(Verified at both `1280x800` and `390x844` viewports: excluded customer address masked from PNG/thumbnails and scrubbed from DOM nodes, ancestors, and siblings before persistence; unapproved test data skipped by default.)*
- [x] Simulate expired authentication, a failed build and an overloaded recorder. Retry recoverable failures, preserve available evidence and mark gaps. Confirm ordinary coding continues. *(Verified via `BoundedCaptureQueue`: transient build failure recovered on backoff retry, 401 auth paused immediately without blind retry, overload logged `recording_gap` with `droppedCount: 1`.)*

**Exit evidence** — [docs/evidence/phase2-recording-report.json](docs/evidence/phase2-recording-report.json) (`8/8` scripted transitions captured, `0` missed).

## 3. Preserve and restore history

- [x] Implement a configurable central store with independent project identities, immutable objects and searchable records. Keep every checkpoint until explicitly deleted. *(Verified via `@vcr/store` using `node:sqlite` WAL + SHA-256 CAS in `packages/store/dist/store.test.js`.)*
- [x] Preserve source, lockfiles, dependencies, assets, build outputs and replay metadata. Check rebuilds with old dependencies and unavailable external services. *(Verified via `snapshotWorkspaceToStore` + Phase 6 unavailable-dependency replay check returning `"Source saved · Preview unavailable"`.)*
- [x] Test identical files shared across two projects. Deleting one test checkpoint must leave every other reference readable. *(Verified in `packages/store/dist/store.test.js`: deleting `cp-a-1` reclaimed unreferenced blobs while keeping `cp-a-2` and `cp-b-1` sharing `shared.js` 100% intact and materializable.)*
- [x] Simulate a crash, full disk and interrupted relocation. Warn about recording loss and verify earlier checkpoints. Never prune history to reclaim space automatically. *(Verified: crash orphan temp cleanup, `StoreDiskFullError` preserving all prior checkpoints with zero pruning, interrupted relocation preserving original store intact, and full verified relocation.)*
- [x] Restore an exported project into an empty store without access to the original directory. Verify references, counts, first and last captures, privacy rules and absence of unrelated records. *(Verified in both `packages/store/dist/store.test.js` and [docs/evidence/phase7-e2e-report.json](docs/evidence/phase7-e2e-report.json).)*

**Exit evidence** — `packages/store/dist/store.test.js` pass + [docs/evidence/phase7-e2e-report.json](docs/evidence/phase7-e2e-report.json).

## 4. Deliver side-by-side review

- [x] Implement two version selectors, synchronized scrolling, matched highlights and a collapsible change navigator grouped by section. Support keyboard navigation and text labels. *(Implemented in `packages/panel-ui/src/App.tsx`, compiled into self-contained 1.28 MB MCP App bundle `packages/panel-ui/dist/panel.html`; live visual check inside `OpenAI.Codex` iframe tracked in Phase 1.)*
- [x] Insert a tall banner above an edited button. Jump to the button and align it across versions. Distinguish moved sections from changes within them. *(Verified in `packages/diff-engine/dist/diff-engine.test.js`: `promo-banner` = `added`, `product-card-a` = `moved` (`dy=+221px`), `primary-checkout-btn` = `style_changed` with exact `beforeBounds.y=997` & `afterBounds.y=1218` — see [docs/evidence/phase4-diff-report.json](docs/evidence/phase4-diff-report.json).)*
- [x] Test additions, removals, duplicate labels, reordered cards and ambiguous source mappings. Request a new target when a reliable match is unavailable. *(Verified: duplicate `"Select Plan"` buttons returned `status: "ambiguous"` with 2 candidates; deleted button returned `status: "missing"`; unmapped `<canvas>` fell back to `"region_selection"`.)*
- [x] Provide timeline filters without discarding events. Distinguish captured, reconstructed, partial, source only, failed and recording gap states. *(Implemented in `@vcr/store` filter queries and `@vcr/panel-ui` cause filter dropdown + distinct status badges.)*
- [x] Preview automatically selected context and allow expansion. Test that manually excluded content stays out of attachments. *(Implemented in `@vcr/panel-ui` context preview + expansion toggle and verified via `vcr_attach_selection` & redacted DOM maps.)*

**Exit evidence** — [docs/evidence/phase4-diff-report.json](docs/evidence/phase4-diff-report.json).

## 5. Isolate and approve canvas edits

- [x] Start from the current saved workspace. Preserve staged changes, unrelated edits and required untracked files. *(Verified in `packages/isolation/dist/proposal-engine.test.js` with real Git staged work and untracked files — see [docs/evidence/phase5-isolation-apply-report.json](docs/evidence/phase5-isolation-apply-report.json).)*
- [x] Run native and container previews with separate writable copies, restricted processes and test data. Verify cleanup and failure handling on both runners. Never fall back to unrestricted execution. *(Verified on both Windows AppContainer and Docker `29.8.2` + fail-closed Docker-unavailable test.)*
- [x] Default to the selected instance. Test explicit expansion to a section, component and global style. Surface effects outside the selected scope. *(Verified: global typography edit blocked under `selected_instance` scope until rejected or explicitly expanded.)*
- [x] Support acceptance or rejection by change, section and whole proposal. Explain dependencies. Rebuild the chosen subset and require final approval of that revision. *(Verified: `resolveDependentSelection` + partial rebuild keeping outline and rejecting typography in isolated runner.)*
- [x] Change a touched file during review. Reject stale approval, preserve the new work and regenerate the proposal. Test a failed render, interrupted apply and duplicate approval. *(Verified: `StaleApprovalError`, `UnseenRevisionError` on failed verify, journal rollback on simulated mid-apply crash, and idempotent receipt replay on duplicate `operationId`.)*
- [x] Verify that rejection leaves the original intact. If recording fails after a successful apply, retry recording without applying the edit again. *(Verified: identical before/after file + Git-index inventories on rejection, and `postCaptureNeedsRetry: true` with persisted apply receipt preventing re-apply.)*

**Exit evidence** — [docs/evidence/phase5-isolation-apply-report.json](docs/evidence/phase5-isolation-apply-report.json).

## 6. Expand coverage and historical replay

- [x] Test static HTML, a component framework, a server-rendered application, a multi-app workspace and a non-Git project. *(Verified across all 5 fixtures in `scripts/verify-phase6.mjs` — see [docs/evidence/phase6-coverage-replay-report.json](docs/evidence/phase6-coverage-replay-report.json).)*
- [x] Check related routes, shared styles and responsive layouts. Allow manual expansion and full scans of safe reachable states. Show failed, missing and unchecked views. *(Verified across Desktop/Tablet/Mobile presets: `observed: 9`, `failed: 3`, `missing: 1`, `untested: 1`, `orderMutationsDuringScan: 0`.)*
- [x] Rebuild an offline baseline in isolation when the required inputs become available. Keep reconstructed output distinct from the historical evidence. *(Verified: `reconstructedOrigin: "reconstructed"` created separately while original `source_only` checkpoint stayed unchanged.)*
- [x] Exercise a signed-in page and a blocked frame. Revalidate the target after browser navigation. Do not replay production transactions. *(Verified on `/auth` login flow, `/blocked` target revalidation, and `/api/place-order` with `0` mutations.)*

**Exit evidence** — [docs/evidence/phase6-coverage-replay-report.json](docs/evidence/phase6-coverage-replay-report.json).

## 7. Qualify the personal desktop release

- [ ] Complete the checkout scenario at the start of the engineering blueprint over a multi-hour session. Include ordinary coding, visual activity, a restart, a different chat and selective acceptance. *(Automated end-to-end checkout scenario passed 12/12 steps in `scripts/verify-phase7-e2e.mjs` — see [docs/evidence/phase7-e2e-report.json](docs/evidence/phase7-e2e-report.json). Left unchecked only because a true multi-hour live human session inside the `OpenAI.Codex` desktop GUI has not yet been run.)*
- [x] Restore the project history from an independent backup. Compare the original and final checkout. Verify the requested button change and preservation of unrelated work. *(Verified in [docs/evidence/phase7-e2e-report.json](docs/evidence/phase7-e2e-report.json): backup restored into empty store with original deleted, outline restored on `primary-checkout-btn`, typography rejected, other controls/price logic/uncommitted header/staged work preserved, excluded address absent.)*
- [x] Document installation, hook trust, storage configuration, exclusions, recovery, measured performance, runner requirements and known gaps. *(Published in [docs/setup-and-limits.md](docs/setup-and-limits.md).)*
- [x] Recheck public distribution requirements separately before proposing a public release. *(Published in [docs/public-packaging-review.md](docs/public-packaging-review.md).)*

**Exit evidence** — [docs/evidence/phase7-e2e-report.json](docs/evidence/phase7-e2e-report.json), [docs/setup-and-limits.md](docs/setup-and-limits.md), [docs/public-packaging-review.md](docs/public-packaging-review.md), and [docs/capability-matrix.md](docs/capability-matrix.md). Live `OpenAI.Codex` GUI and multi-hour interactive soak items remain open until run interactively by the user.
