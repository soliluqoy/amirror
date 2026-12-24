# Implementation directives and acceptance checklist

[Project guide](README.md) · [Product brief](PRODUCT-BRIEF.md) · [Engineering blueprint](ENGINEERING-BLUEPRINT.md)

Use the agreed requirements in the brief and the technical design in the blueprint. Check off a task only after recording its test result, environment and any remaining limitation. All items start unverified.

## 1. Prove desktop access

- [ ] Install the development plugin in a test workspace. Open a conversation panel and verify the local MCP connection. *(Harness verified: stdio MCP + `ui://vcr/panel.html` + named-pipe daemon pass; pending live load inside `OpenAI.Codex` GUI — see [docs/capability-matrix.md](docs/capability-matrix.md).)*
- [ ] Verify trusted lifecycle events on startup, resume and the first coding request before anyone opens the panel. Test a repository with multiple web apps and an existing project without Git. *(Harness verified: `hook-cli.js`, multi-app repo, and non-Git static site pass; pending live `OpenAI.Codex` hook trigger test.)*
- [ ] Select a control and inspect the context that reaches the intended chat. Verify that the recorder sees the actual interactive tab, including scroll and transient UI state. *(Harness verified: `vcr_attach_selection` + dev bridge scroll/modal ingestion pass; pending live `OpenAI.Codex` composer test.)*
- [ ] Test a page that blocks embedding. Attempt automatic handoff to the built-in browser. Preserve the comparison pair, navigator position and pending decisions. Report any unsupported handoff path. *(Harness verified: `/blocked` headers + state-preserving `vcr_open_external_browser` pass; pending live `OpenAI.Codex` `ui/open-link` test.)*
- [x] Prove restrictions on Windows and Docker with disposable test files. Verify that a child process cannot write to the original project. Record what happens if Docker is unavailable. *(Verified 2026-12-24 on Windows 10 Pro Build 19045 + Docker 29.8.2; both Windows AppContainer and Docker canaries passed all 4 assertions and fail-closed Docker-unavailable test — see [docs/capability-matrix.md](docs/capability-matrix.md) and [docs/evidence/phase1-verification.json](docs/evidence/phase1-verification.json). Localhost preview loopback and Playwright-in-Docker remain scheduled for Phase 5.)*

**Exit evidence** — A desktop capability matrix with observed results for each case. Keep unverified capabilities visible throughout the project.

## 2. Record every observed stable change

- [ ] Detect web apps automatically within active desktop projects. Record the beginning and end of monitoring. Never claim coverage for an offline recorder.
- [ ] Preserve saved source before edits when the server is offline, including uncommitted and relevant untracked files. Label missing inputs and unsaved editor limitations.
- [ ] Correlate images with their element maps, route, viewport, scale, scroll position, source revision and time. Check for page changes during capture.
- [ ] Record edits, reversions, navigation, modal interactions and data refreshes. Keep repeated appearances as separate events. Allow a manual snapshot at any time.
- [ ] Run a counter beside a continuous animation. Measure missed transitions, capture latency, queue depth, CPU use and new bytes per hour. Tune stability checks from evidence.
- [ ] Test manual exclusions before saving screenshots, element data, thumbnails and logs. Include only approved local test data.
- [ ] Simulate expired authentication, a failed build and an overloaded recorder. Retry recoverable failures, preserve available evidence and mark gaps. Confirm ordinary coding continues.

**Exit evidence** — Compare a scripted event list against the recorded timeline. Explain each missing or partial event.

## 3. Preserve and restore history

- [ ] Implement a configurable central store with independent project identities, immutable objects and searchable records. Keep every checkpoint until explicitly deleted.
- [ ] Preserve source, lockfiles, dependencies, assets, build outputs and replay metadata. Check rebuilds with old dependencies and unavailable external services.
- [ ] Test identical files shared across two projects. Deleting one test checkpoint must leave every other reference readable.
- [ ] Simulate a crash, full disk and interrupted relocation. Warn about recording loss and verify earlier checkpoints. Never prune history to reclaim space automatically.
- [ ] Restore an exported project into an empty store without access to the original directory. Verify references, counts, first and last captures, privacy rules and absence of unrelated records.

**Exit evidence** — A backup and restore report, measured growth rate and successful reopen in another chat.

## 4. Deliver side-by-side review

- [ ] Implement two version selectors, synchronized scrolling, matched highlights and a collapsible change navigator grouped by section. Support keyboard navigation and text labels.
- [ ] Insert a tall banner above an edited button. Jump to the button and align it across versions. Distinguish moved sections from changes within them.
- [ ] Test additions, removals, duplicate labels, reordered cards and ambiguous source mappings. Request a new target when a reliable match is unavailable.
- [ ] Provide timeline filters without discarding events. Distinguish captured, reconstructed, partial, source only, failed and recording gap states.
- [ ] Preview automatically selected context and allow expansion. Test that manually excluded content stays out of attachments.

**Exit evidence** — A reviewer can find a small change several screens down, inspect the evidence and select the intended instance.

## 5. Isolate and approve canvas edits

- [ ] Start from the current saved workspace. Preserve staged changes, unrelated edits and required untracked files.
- [ ] Run native and container previews with separate writable copies, restricted processes and test data. Verify cleanup and failure handling on both runners. Never fall back to unrestricted execution.
- [ ] Default to the selected instance. Test explicit expansion to a section, component and global style. Surface effects outside the selected scope.
- [ ] Support acceptance or rejection by change, section and whole proposal. Explain dependencies. Rebuild the chosen subset and require final approval of that revision.
- [ ] Change a touched file during review. Reject stale approval, preserve the new work and regenerate the proposal. Test a failed render, interrupted apply and duplicate approval.
- [ ] Verify that rejection leaves the original intact. If recording fails after a successful apply, retry recording without applying the edit again.

**Exit evidence** — Before and after file inventories, a preserved Git index and one apply receipt for the accepted revision. Verify zero writes to the working project by a pending or rejected proposal.

## 6. Expand coverage and historical replay

- [ ] Test static HTML, a component framework, a server-rendered application, a multi-app workspace and a non-Git project.
- [ ] Check related routes, shared styles and responsive layouts. Allow manual expansion and full scans of safe reachable states. Show failed, missing and unchecked views.
- [ ] Rebuild an offline baseline in isolation when the required inputs become available. Keep reconstructed output distinct from the historical evidence.
- [ ] Exercise a signed-in page and a blocked frame. Revalidate the target after browser navigation. Do not replay production transactions.

**Exit evidence** — A compatibility and coverage report identifying limitations for each tested app and screen size.

## 7. Qualify the personal desktop release

- [ ] Complete the checkout scenario at the start of the engineering blueprint over a multi-hour session. Include ordinary coding, visual activity, a restart, a different chat and selective acceptance.
- [ ] Restore the project history from an independent backup. Compare the original and final checkout. Verify the requested button change and preservation of unrelated work.
- [ ] Document installation, hook trust, storage configuration, exclusions, recovery, measured performance, runner requirements and known gaps.
- [ ] Recheck public distribution requirements separately before proposing a public release.

**Exit evidence** — A reproducible demonstration, linked test results and a clear account of any remaining limitations. A failed test remains open until corrected or explicitly accepted by the user.
