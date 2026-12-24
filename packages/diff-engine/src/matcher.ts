import crypto from "node:crypto";
import type { ChangeItem, ElementNode, Rect } from "@vcr/contracts";

export interface MatchPair {
  before: ElementNode;
  after: ElementNode;
  confidence: number;
  reason: string;
}

export interface TargetResolution {
  status: "matched" | "ambiguous" | "missing";
  target?: ElementNode;
  candidates: ElementNode[];
  confidence: number;
  message: string;
}

/**
 * Layout-shift-aware element matching & difference classification.
 * Priority: stable app IDs (testId/domId) -> role+label -> ancestor+tag+text -> sibling+geometry.
 */
export function matchAndDiffElements(
  beforeNodes: ElementNode[],
  afterNodes: ElementNode[],
): {
  pairs: MatchPair[];
  changes: ChangeItem[];
  uncertainMatches: string[];
} {
  const visibleBefore = beforeNodes.filter(isVisibleNode);
  const visibleAfter = afterNodes.filter(isVisibleNode);

  const matchedAfterIds = new Set<string>();
  const matchedBeforeIds = new Set<string>();
  const pairs: MatchPair[] = [];
  const uncertainMatches: string[] = [];

  // Pass 1: Stable testId or domId
  for (const b of visibleBefore) {
    const match = visibleAfter.find(
      (a) =>
        !matchedAfterIds.has(a.nodeId) &&
        ((b.testId && a.testId === b.testId) || (b.domId && a.domId === b.domId)),
    );
    if (match) {
      matchedBeforeIds.add(b.nodeId);
      matchedAfterIds.add(match.nodeId);
      pairs.push({ before: b, after: match, confidence: 0.99, reason: "stable_id" });
    }
  }

  // Pass 2: Role + ariaLabel + tag
  for (const b of visibleBefore) {
    if (matchedBeforeIds.has(b.nodeId)) continue;
    if (!b.role && !b.ariaLabel) continue;
    const candidates = visibleAfter.filter(
      (a) =>
        !matchedAfterIds.has(a.nodeId) &&
        a.tag === b.tag &&
        a.role === b.role &&
        a.ariaLabel === b.ariaLabel,
    );
    if (candidates.length === 1) {
      const match = candidates[0];
      matchedBeforeIds.add(b.nodeId);
      matchedAfterIds.add(match.nodeId);
      pairs.push({ before: b, after: match, confidence: 0.9, reason: "role_and_label" });
    }
  }

  // Pass 3: Ancestor structure + tag + text + sibling context (geometry as tie-breaker only)
  for (const b of visibleBefore) {
    if (matchedBeforeIds.has(b.nodeId)) continue;
    let best: { node: ElementNode; score: number } | null = null;
    for (const a of visibleAfter) {
      if (matchedAfterIds.has(a.nodeId)) continue;
      if (a.tag !== b.tag) continue;
      let score = 0;
      if (a.ancestorPath.join("/") === b.ancestorPath.join("/")) score += 0.4;
      if (a.textSnippet && a.textSnippet === b.textSnippet) score += 0.35;
      if (a.siblingContext && a.siblingContext === b.siblingContext) score += 0.15;
      const dx = Math.abs(a.bounds.x - b.bounds.x);
      const dy = Math.abs(a.bounds.y - b.bounds.y);
      if (dx < 20) score += 0.05;
      if (dy < 40) score += 0.05;

      if (score >= 0.45 && (!best || score > best.score)) {
        best = { node: a, score };
      }
    }
    if (best) {
      matchedBeforeIds.add(b.nodeId);
      matchedAfterIds.add(best.node.nodeId);
      pairs.push({
        before: b,
        after: best.node,
        confidence: Number(best.score.toFixed(2)),
        reason: "structural_heuristic",
      });
      if (best.score < 0.75) {
        uncertainMatches.push(
          `Uncertain match (${Math.round(best.score * 100)}%): ${b.selector} -> ${best.node.selector}`,
        );
      }
    }
  }

  const changes: ChangeItem[] = [];

  // Added elements (in After, not in Before)
  for (const a of visibleAfter) {
    if (matchedAfterIds.has(a.nodeId)) continue;
    changes.push({
      changeId: `chg_${crypto.createHash("sha1").update(`add:${a.selector}:${a.bounds.y}`).digest("hex").slice(0, 8)}`,
      section: inferSection(a),
      kind: "added",
      summary: `Added ${a.tag} "${a.textSnippet.slice(0, 48) || a.selector}"`,
      confidence: 0.95,
      afterNodeId: a.nodeId,
      // Provide insertion point in Before so long-page navigation aligns cleanly
      beforeBounds: { x: a.bounds.x, y: Math.max(0, a.bounds.y - 24), width: a.bounds.width, height: 4 },
      afterBounds: a.bounds,
      sourceHint: a.sourceHint,
    });
  }

  // Removed elements (in Before, not in After)
  for (const b of visibleBefore) {
    if (matchedBeforeIds.has(b.nodeId)) continue;
    changes.push({
      changeId: `chg_${crypto.createHash("sha1").update(`rem:${b.selector}:${b.bounds.y}`).digest("hex").slice(0, 8)}`,
      section: inferSection(b),
      kind: "removed",
      summary: `Removed ${b.tag} "${b.textSnippet.slice(0, 48) || b.selector}"`,
      confidence: 0.95,
      beforeNodeId: b.nodeId,
      beforeBounds: b.bounds,
      afterBounds: { x: b.bounds.x, y: b.bounds.y, width: b.bounds.width, height: 4 },
      sourceHint: b.sourceHint,
    });
  }

  // Matched pairs: separate style/content edits from pure layout-shift moves
  for (const pair of pairs) {
    const { before, after, confidence } = pair;
    const dx = after.bounds.x - before.bounds.x;
    const dy = after.bounds.y - before.bounds.y;
    const moved = Math.abs(dx) >= 4 || Math.abs(dy) >= 4;
    const contentChanged = before.textSnippet !== after.textSnippet;
    const styleDiffKeys = diffStyles(before.computedStyles, after.computedStyles);
    const styleChanged = styleDiffKeys.length > 0;

    if (styleChanged) {
      changes.push({
        changeId: `chg_${crypto.createHash("sha1").update(`sty:${before.nodeId}`).digest("hex").slice(0, 8)}`,
        section: inferSection(after),
        kind: "style_changed",
        summary: `Style changed (${styleDiffKeys.join(", ")}) on ${after.tag} "${after.textSnippet.slice(0, 40) || after.selector}"${moved ? ` (also shifted dy=${dy}px)` : ""}`,
        confidence,
        beforeNodeId: before.nodeId,
        afterNodeId: after.nodeId,
        beforeBounds: before.bounds,
        afterBounds: after.bounds,
        shiftDelta: moved ? { dx, dy } : undefined,
        sourceHint: after.sourceHint,
      });
    } else if (contentChanged) {
      changes.push({
        changeId: `chg_${crypto.createHash("sha1").update(`cnt:${before.nodeId}`).digest("hex").slice(0, 8)}`,
        section: inferSection(after),
        kind: "content_changed",
        summary: `Content changed on ${after.tag}: "${before.textSnippet.slice(0, 28)}" -> "${after.textSnippet.slice(0, 28)}"`,
        confidence,
        beforeNodeId: before.nodeId,
        afterNodeId: after.nodeId,
        beforeBounds: before.bounds,
        afterBounds: after.bounds,
        shiftDelta: moved ? { dx, dy } : undefined,
        sourceHint: after.sourceHint,
      });
    } else if (moved) {
      changes.push({
        changeId: `chg_${crypto.createHash("sha1").update(`mov:${before.nodeId}`).digest("hex").slice(0, 8)}`,
        section: inferSection(after),
        kind: "moved",
        summary: `Shifted ${after.tag} "${after.textSnippet.slice(0, 36) || after.selector}" by (${dx >= 0 ? "+" : ""}${dx}px, ${dy >= 0 ? "+" : ""}${dy}px)`,
        confidence,
        beforeNodeId: before.nodeId,
        afterNodeId: after.nodeId,
        beforeBounds: before.bounds,
        afterBounds: after.bounds,
        shiftDelta: { dx, dy },
        sourceHint: after.sourceHint,
      });
    }
  }

  return { pairs, changes, uncertainMatches };
}

/**
 * Resolves a historical selected control against current DOM nodes using Playwright-style strictness.
 * Ambiguous duplicates (e.g., two "Select Plan" buttons without unique testId) prompt disambiguation.
 */
export function resolveTargetSelection(
  historicalTarget: Pick<ElementNode, "tag" | "testId" | "domId" | "role" | "ariaLabel" | "textSnippet">,
  currentNodes: ElementNode[],
): TargetResolution {
  const visible = currentNodes.filter(isVisibleNode);

  if (historicalTarget.testId) {
    const exact = visible.filter((n) => n.testId === historicalTarget.testId);
    if (exact.length === 1) {
      return {
        status: "matched",
        target: exact[0],
        candidates: exact,
        confidence: 0.99,
        message: `Matched by stable data-testid="${historicalTarget.testId}".`,
      };
    }
    if (exact.length > 1) {
      return {
        status: "ambiguous",
        candidates: exact,
        confidence: 0.5,
        message: `Found ${exact.length} controls with data-testid="${historicalTarget.testId}". Pick the exact instance.`,
      };
    }
  }

  if (historicalTarget.domId) {
    const exact = visible.filter((n) => n.domId === historicalTarget.domId);
    if (exact.length === 1) {
      return {
        status: "matched",
        target: exact[0],
        candidates: exact,
        confidence: 0.96,
        message: `Matched by DOM id="#${historicalTarget.domId}".`,
      };
    }
  }

  // Fallback: tag + visible text / ariaLabel
  const byLabel = visible.filter(
    (n) =>
      n.tag === historicalTarget.tag &&
      ((historicalTarget.ariaLabel && n.ariaLabel === historicalTarget.ariaLabel) ||
        (historicalTarget.textSnippet && n.textSnippet === historicalTarget.textSnippet)),
  );

  if (byLabel.length === 1) {
    return {
      status: "matched",
      target: byLabel[0],
      candidates: byLabel,
      confidence: 0.85,
      message: `Matched single ${historicalTarget.tag} labeled "${historicalTarget.textSnippet}".`,
    };
  }
  if (byLabel.length > 1) {
    return {
      status: "ambiguous",
      candidates: byLabel,
      confidence: 0.4,
      message: `Ambiguous target: ${byLabel.length} controls match ${historicalTarget.tag} "${historicalTarget.textSnippet}". Please pick one instance.`,
    };
  }

  return {
    status: "missing",
    candidates: [],
    confidence: 0,
    message: `Original ${historicalTarget.tag} "${historicalTarget.textSnippet || historicalTarget.testId}" is no longer present. Select a replacement or request that it be added back.`,
  };
}

function isVisibleNode(n: ElementNode): boolean {
  if (n.computedStyles?.display === "none" || n.computedStyles?.visibility === "hidden") {
    return false;
  }
  return n.bounds.width > 0 && n.bounds.height > 0;
}

function diffStyles(
  a?: Record<string, string>,
  b?: Record<string, string>,
): string[] {
  if (!a || !b) return [];
  const keys = ["color", "backgroundColor", "border", "outline", "fontSize", "fontWeight"];
  return keys.filter((k) => (a[k] ?? "") !== (b[k] ?? ""));
}

function inferSection(node: ElementNode): string {
  for (const anc of node.ancestorPath) {
    if (anc.includes("header")) return "Header";
    if (anc.includes("banner")) return "Promo Banner";
    if (anc.includes("product")) return "Product Cards";
    if (anc.includes("checkout")) return "Checkout Actions";
    if (anc.includes("modal")) return "Modal Dialog";
  }
  if (node.testId?.includes("banner")) return "Promo Banner";
  if (node.testId?.includes("card") || node.testId?.includes("price")) return "Product Cards";
  if (node.testId?.includes("checkout")) return "Checkout Actions";
  if (node.testId?.includes("modal")) return "Modal Dialog";
  return "Main Content";
}
