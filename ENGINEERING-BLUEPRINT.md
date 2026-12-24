# Engineering blueprint for visual change review

[Project guide](README.md) · [Source Page](https://chatgpt.com/space/page_00951459e6c8819187b0a04a31b82db8) · Revision 1

Proposed design for review. The first release runs on the owner’s Windows desktop. Its central test is whether a reviewer can find one changed control after a long session, revise it in isolation and keep unrelated work intact.

## First end-to-end test

Use a checkout page with two similar product cards. Begin with an uncommitted edit and the server stopped. Preserve the source. Start the app, capture the checkout, insert a banner and change one button. Open and close a modal, then refresh the price. Restart the desktop app and open the project in another chat.

Compare the first rendered checkout with the latest one. The navigator should distinguish the new banner, moved cards, changed button and price. The modal transitions should remain in the timeline. The offline starting point should have a separate reconstruction label.

Select the old button and ask for its outline back. Reject a proposed typography change, keep the outline and approve the combined preview. Confirm that the other button, price logic and staged work remain intact. Repeat with rejection and verify that no project files change.

## Components and responsibilities

**Desktop plugin.** Use a React and TypeScript panel beside chat. A local Node.js adapter speaks Model Context Protocol (MCP) over standard input and output. It translates panel requests and trusted desktop lifecycle events into calls to the local service. Test the combination of [conversation panels](https://developers.openai.com/plugins/build/extensions) and [desktop local servers](https://developers.openai.com/plugins/deploy/desktop-only) before committing to this route.

**Local service.** Use one process per Windows user, shared by concurrent chats through a user-restricted named pipe. It owns project identity, monitoring, storage, jobs and approval records. Keep monitoring active across panel closures while the project session is active. Record start, stop and reconnect times. Never imply coverage while the recorder is offline.

**Browser recorder.** Use a development-only bridge in the monitored page for event hints and selection. Use Playwright with Chromium for controlled capture and additional routes. Verify access to the actual interactive tab. A separate browser visiting the same URL cannot establish what the user saw.

**Comparison engine.** Keep capture, matching, visual differences and coverage independent of desktop APIs. Begin with typed TypeScript modules, image comparison in background workers and a versioned result format. Measure CPU, disk use and queue delay before considering native code.

**Proposal runner.** Use a disposable copy of the saved project for editing, building and testing. Restrict the editor and all subprocesses to the copy. Only the local approval service can apply a reviewed canvas proposal to the original. Ordinary chat edits remain direct.

**Local readiness.** The project directory was empty and had no Git repository. Node.js 24, Git, WSL and the Docker CLI were present. The Docker Desktop Linux engine did not respond during planning. No service was started. Verify runtime and sandbox support during implementation.

## Capture and history

**Discovery.** At startup, resume and project changes, inspect workspace manifests, HTML entry points, build configuration and running previews. Assign a project ID and separate app IDs for a monorepo. Support a manual URL or start command when detection is inconclusive. Detection alone should never execute arbitrary project scripts.

**Baseline.** Before the first supported write, snapshot saved source and required untracked files. Verify file versions during reads and retry inconsistent snapshots. Track dependency and output manifests separately to avoid blocking on repeated large copies. Mark missing assets explicitly. Unsaved editor buffers require editor integration.

**Continuous capture.** Observe the actual monitored view. Initially sample after interaction, rendering, route, scroll and data changes, with a periodic visual probe for canvas or other changes that emit no document events. Test two matching frames 100 ms apart as a starting point. Measure false positives and missed states before choosing the default.

**Moving regions.** Compare image tiles to isolate ongoing movement. Save stable updates elsewhere with the original full frame and identify moving regions. Test a one-second clock, an animation, video, hover states, rapid navigation and a virtualized list. Preserve repeated visits as distinct events. Keep scans and generated previews separate from user activity to avoid capture loops.

**Evidence.** Pair each capture with viewport, scale, scroll, route, time, source revision, frame identifier and element bounds. Recheck layout around the screenshot. If metadata drifts, retry or mark the image as missing reliable element data. Store a separate stitched view for long pages only when consistent capture is possible.

**Privacy.** Apply manual exclusions before persistent writes, thumbnails, exports and model attachments. Test screenshots, element attributes, logs and cached previews for excluded content. If a rule cannot be applied reliably, withhold the affected capture and warn. Source files and approved test fixtures need their own exclusion rules.

**Recovery.** Keep a bounded queue with sequence numbers. On overload, surface the affected time interval and count known losses. Retry transient failures with increasing delays. Stop retrying when user action is necessary, such as signing in or freeing disk space. Resume after the condition clears. Never label a later capture as an earlier observation.

## Storage and data contracts

Use SQLite for searchable records and a local file store keyed by content digest for immutable payloads. Give each event its own record even when blobs are shared. Write temporary objects, verify them and publish the manifest in a transaction only after the objects are durable. Reconcile orphan objects after a crash.

**Project and session.** Project ID, app ID, workspace aliases, branch or worktree, session ID, chat reference, capture settings, monitored views and privacy rules. Ask for a relink if moved copies cannot be distinguished.

**Checkpoint.** Ordered event ID, timestamp, observed or reconstructed origin, completeness, source manifest, screenshot and element references, view identity, cause when known and capture warnings. Reference the last unchanged source manifest on runtime-only events.

**Difference.** Before and after checkpoint IDs, matched elements, change kind, bounds in both views, confidence, affected routes and evidence. Keep raw pixels available when the reviewer questions a grouping.

**Proposal.** Project ID, immutable starting revision, selection, scope, proposed file changes, dependency groups, selected changes, preview revision, test results, approval and apply receipt. Approval expires when the proposed revision or relevant project files change.

**Operations.** The panel requests history, compares two checkpoints, resolves a selection, requests a proposal and revises the selection. Only an explicit reviewer action can approve a specific revision. A repeat apply request with the same operation ID returns the existing receipt. Test simultaneous chats and a crash immediately after writing.

**Capacity.** Measure unique bytes per hour separately for source, dependencies, frames and metadata. At one event per second, 100 KiB of new data per event would add about 352 MiB per hour. This is an illustration, not a measured rate. Warn about projected disk exhaustion. Never remove checkpoints automatically.

**Portability.** Export only the referenced objects and records for the chosen project. Verify restore on an empty store. Move the central directory by copying, checking all references and switching the configured path after verification. Preserve the original until the owner authorizes removal.

## Review and selective editing

**Panel layout.** Place the section navigator beside two synchronized views. Give each view a version selector. Use a shared viewport preset and show actual dimensions. Collapse the navigator on narrow screens and scale both views equally rather than accidentally changing responsive breakpoints. Keep keyboard navigation and text labels for change types.

**Matching.** Compare like routes and scenarios first. Match stable app identifiers, then role, label, ancestor structure and neighboring content. Use geometry as supporting evidence. Separate additions, removals, moves, changed content and style changes. Expose uncertain matches. Require a new target when a selection is ambiguous or gone.

**Source mapping.** Try framework development metadata and source maps, then search scoped components using available source references. Show confidence and affected instances. Use region selection for canvas graphics and inaccessible frames. Never claim exact source mapping from screen coordinates alone.

**Coverage.** Check the selected view first. Expand using observed component reuse, changed imports and shared styles. Offer desktop, tablet and mobile presets and a full scan of safe reachable routes and configured states. Avoid replaying transactions. Report observed, missing, untested and failed views independently.

### Windows and Docker isolation

**Agreed approach.** Support both runners behind the same interface. Each run receives a versioned source copy, toolchain description, approved test fixtures and network policy. It returns a preview endpoint, changed files, checks and logs. Record the chosen runner and why it was selected.

**Windows.** Prefer restricted native execution for projects that need Windows tools. Evaluate [AppContainer isolation](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation) with explicit access to the copy and required tools. Verify that the server, editor and child processes cannot write to the original or read unrelated user files. Test local preview connectivity before claiming support.

**Docker.** Prefer a pinned disposable image for compatible historical builds and projects with a matching container environment. Use a non-root account, drop unnecessary capabilities, restrict network access and expose the preview only locally. Keep the original workspace, host credentials and Docker socket outside the container. Validate browser sandboxing using [Playwright’s guidance](https://playwright.dev/docs/docker).

**If a runner fails.** Switch only if the other runner meets the same isolation requirements and supports the project. Never silently rerun a preview without restrictions. When neither qualifies, keep snapshots and ordinary tracking available, show the blocking condition and leave the proposal pending.

**Acceptance test.** Run the same fixture on both backends. Verify a child process can edit the copy, cannot alter a protected test file in the original, cannot read a test credential outside the copy and cannot reach a simulated production service. Stop the runner and verify its processes and ports are released. Repeat with Docker unavailable.

### Applying the result

**Review and apply.** Generate the smallest change for the requested instance. Group edits that cannot be safely separated. Rebuild the subset, run relevant tests and recompare affected views. If files drift, recompute in isolation and request fresh review. Use a write journal, recovery copies and final verification. Preserve the Git index. On conflicting external writes, stop and show recovery options.

## Implementation sequence and exit checks

1. **Prove desktop access.** Install a development plugin in a test workspace. Verify panel rendering, trusted hooks, local communication, selection attachment and browser handoff on Windows. Test a blocked iframe. Document any unsupported route before depending on it. Run a minimal isolation check on each backend here so an incompatible runner is discovered early.

2. **Prove recording fidelity.** Capture the actual checkout session and its source. Run the modal, clock, animation, offline and restart cases. Compare a scripted list of known transitions with recorded events. Report missed events, latency, CPU and storage growth. Verify manual exclusions before enabling real projects.

3. **Build durable history.** Add the local store, search, deduplication, backup, relocation, export and restore. Simulate disk exhaustion and interrupted writes. Verify that an interrupted save cannot corrupt earlier versions.

4. **Deliver visual review.** Implement synchronized comparison, navigator, selection and context preview. Pass the long-page banner test and duplicate-button test. Verify that an absent baseline never appears as unchanged.

5. **Prove isolated edits.** Run one canvas request against a disposable checkout. Test rejection, partial acceptance, file drift, interrupted apply and repeat approval. Require zero writes to the working project before approval, including writes by child processes.

6. **Expand coverage and replay.** Test static HTML, a component framework, a server-rendered app and a workspace with multiple apps. Include a non-Git project. Verify adaptive scans, browser fallback, local test data, unavailable dependencies and reconstruction labels.

7. **Qualify the personal release.** Run a multi-hour session with live data and ordinary coding alongside preview edits. Restart, restore to a fresh store and complete the first end-to-end test. Publish measured limits in the local setup guide. Review public packaging separately because lifecycle hooks and local server distribution have restrictions.

## Decisions requiring validation

The proposed stack and thresholds are starting points. Desktop access to the actual browser tab, safe preview execution, automatic handoff and capture fidelity require tests on this machine. If a capability fails, preserve the rest of the review workflow and disclose the gap before changing the agreed scope.
