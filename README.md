# Visual change review for ChatGPT desktop

Track a web app across long coding sessions, compare any two recorded views and request an edit by selecting an element. Keep the working project untouched until the user approves a canvas proposal.

**Project status** — Personal Windows desktop implementation built and verified across Phases 1–7 automated suites (`npm run build`, `npm test`, `verify:phase1`, `verify:phase6`, `verify:phase7`). Live interactive GUI verification inside `OpenAI.Codex` and a multi-hour live soak remain tracked in [docs/capability-matrix.md](docs/capability-matrix.md) and [IMPLEMENTATION.md](IMPLEMENTATION.md). See [docs/setup-and-limits.md](docs/setup-and-limits.md) to install and run locally.

## Reading order

| Document | Use it to answer |
| --- | --- |
| [Product brief](PRODUCT-BRIEF.md) | What did the user choose? What existing systems informed the design? |
| [Engineering blueprint](ENGINEERING-BLUEPRINT.md) | Which components own each responsibility? How do capture, storage, matching, isolation and approval work? |
| [Implementation directives and acceptance checklist](IMPLEMENTATION.md) | What should be built first? What evidence is needed to complete each phase? |

The brief and blueprint contain the full text of the two planning Pages, with local navigation and adjusted heading levels. The checklist translates those decisions into work items. This is a local snapshot. Later changes to the Pages do not automatically update these files.

## Two workflows share one timeline

| Entry point | Where edits run | When the working project changes |
| --- | --- | --- |
| Ordinary ChatGPT coding request | Existing coding workspace | Immediately under the usual coding workflow. Capture history automatically. |
| Request from a canvas selection | Restricted Windows process or disposable Docker environment | Only after the user approves the exact combined preview. |

## Proposed architecture

```mermaid
flowchart TD
  A[Ordinary chat edits] --> W[Working project]
  W --> R[Source and browser recorder]
  B[Monitored app interactions and live data] --> R
  R --> H[Local checkpoint history]
  H --> D[Visual comparison engine]
  D --> C[Side-by-side canvas and change navigator]
  C -->|Selected edit and context| P[Isolated proposal runner]
  P -->|Rendered proposal| D
  C -->|Explicit approval| V[Verify project and revision]
  V -->|Current and approved| W
  V -->|Stale| P
  C -->|Reject| X[Close proposal without changing project]
```

## How to interpret the plan

The product decisions apply to the personal desktop release. The technology choices, example thresholds and implementation techniques are proposals unless explicitly agreed. Both Windows and Docker isolation are required. Public distribution is a later goal.

The first engineering milestone is to verify desktop integration on Windows. Confirm access to the actual monitored view, capture timing, browser handoff and isolation before claiming support. The environment observations in the blueprint describe the planning session only.
