import fs from "node:fs";
import path from "node:path";
import type { ElementNode } from "@vcr/contracts";

export interface SourceMappingResult {
  mapped: boolean;
  confidence: "high" | "medium" | "low" | "none";
  file?: string;
  line?: number;
  componentName?: string;
  affectedInstances: number;
  fallbackMode?: "region_selection";
  note: string;
}

/**
 * Searches workspace source files using stable testIds, DOM IDs, and text/component references.
 * Never claims exact source mapping from screen coordinates alone.
 */
export function mapElementToSource(
  workspaceRoot: string,
  element: Pick<ElementNode, "testId" | "domId" | "textSnippet" | "tag" | "selector">,
): SourceMappingResult {
  const absRoot = path.resolve(workspaceRoot);
  const files = collectSourceFiles(absRoot);

  // 1. High-confidence match via data-testid or id attribute
  const probes: Array<{ needle: string; confidence: "high" | "medium" }> = [];
  if (element.testId) {
    probes.push({ needle: `data-testid="${element.testId}"`, confidence: "high" });
    probes.push({ needle: `data-testid='${element.testId}'`, confidence: "high" });
  }
  if (element.domId) {
    probes.push({ needle: `id="${element.domId}"`, confidence: "high" });
    probes.push({ needle: `id='${element.domId}'`, confidence: "high" });
  }
  if (element.textSnippet && element.textSnippet.length >= 4 && element.textSnippet.length <= 60) {
    probes.push({ needle: element.textSnippet, confidence: "medium" });
  }

  for (const probe of probes) {
    const hits: Array<{ file: string; line: number }> = [];
    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      if (!content.includes(probe.needle)) continue;
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes(probe.needle)) {
          hits.push({ file: path.relative(absRoot, file).replace(/\\/g, "/"), line: i + 1 });
        }
      }
    }
    if (hits.length > 0) {
      return {
        mapped: true,
        confidence: hits.length === 1 ? probe.confidence : "medium",
        file: hits[0].file,
        line: hits[0].line,
        componentName: path.basename(hits[0].file, path.extname(hits[0].file)),
        affectedInstances: hits.length,
        note:
          hits.length === 1
            ? `Unique reference matched via ${probe.needle}`
            : `Matched ${hits.length} references via ${probe.needle}; verify intended instance.`,
      };
    }
  }

  return {
    mapped: false,
    confidence: "none",
    affectedInstances: 0,
    fallbackMode: "region_selection",
    note: "No reliable source reference found; use region selection instead of guessing from screen coordinates.",
  };
}

function collectSourceFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".git" ||
      entry.name === "dist" ||
      entry.name === ".next"
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, acc);
    } else if (/\.(tsx?|jsx?|mjs|cjs|html|vue|svelte|astro|css)$/i.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}
