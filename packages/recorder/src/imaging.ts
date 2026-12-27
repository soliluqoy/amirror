import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";
import type { ElementNode, PrivacyRule, Rect } from "@vcr/contracts";

export interface TileDiffSummary {
  totalTiles: number;
  changedTiles: Rect[];
  changedPixelRatio: number;
  width: number;
  height: number;
}

export function readPngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return null;
}

export function decodePng(buf: Buffer): PNG {
  return PNG.sync.read(buf);
}

/**
 * Compares two pre-decoded PNG objects using fixed-size tiles (default 64x64) so callers
 * running a stability loop never decode the same frame twice.
 */
export function compareDecodedPngTiles(
  imgA: PNG,
  imgB: PNG,
  tileSize = 64,
): TileDiffSummary {
  const width = Math.min(imgA.width, imgB.width);
  const height = Math.min(imgA.height, imgB.height);
  if (width === 0 || height === 0) {
    return { totalTiles: 0, changedTiles: [], changedPixelRatio: 0, width, height };
  }

  // If dimensions differ, treat entire frame as changed
  if (imgA.width !== imgB.width || imgA.height !== imgB.height) {
    return {
      totalTiles: 1,
      changedTiles: [{ x: 0, y: 0, width: imgB.width, height: imgB.height }],
      changedPixelRatio: 1,
      width: imgB.width,
      height: imgB.height,
    };
  }

  const totalTiles = Math.ceil(width / tileSize) * Math.ceil(height / tileSize);
  if (Buffer.compare(imgA.data, imgB.data) === 0) {
    return { totalTiles, changedTiles: [], changedPixelRatio: 0, width, height };
  }

  const diffOut = new Uint8Array(width * height * 4);
  const diffPixels = pixelmatch(imgA.data, imgB.data, diffOut, width, height, {
    threshold: 0.12,
    includeAA: false,
  });

  if (diffPixels === 0) {
    return { totalTiles, changedTiles: [], changedPixelRatio: 0, width, height };
  }

  const changedTiles: Rect[] = [];
  for (let ty = 0; ty < height; ty += tileSize) {
    const th = Math.min(tileSize, height - ty);
    for (let tx = 0; tx < width; tx += tileSize) {
      const tw = Math.min(tileSize, width - tx);
      let tileChanged = 0;
      for (let y = ty; y < ty + th && tileChanged < 4; y++) {
        for (let x = tx; x < tx + tw; x++) {
          const idx = (y * width + x) * 4;
          // pixelmatch marks differing pixels in red/yellow (non-zero alpha & red > 200 & low blue)
          if (diffOut[idx + 3] > 0 && diffOut[idx] > 200 && diffOut[idx + 2] < 100) {
            tileChanged += 1;
            if (tileChanged >= 4) break;
          }
        }
      }
      if (tileChanged >= 4) {
        changedTiles.push({ x: tx, y: ty, width: tw, height: th });
      }
    }
  }

  return {
    totalTiles,
    changedTiles,
    changedPixelRatio: diffPixels / (width * height),
    width,
    height,
  };
}

/**
 * Compares two PNG buffers using fixed-size tiles (default 64x64) so moving regions
 * (e.g., 1s clocks or CSS spinners) can be isolated from stable UI changes elsewhere.
 */
export function comparePngTiles(
  bufA: Buffer,
  bufB: Buffer,
  tileSize = 64,
): TileDiffSummary {
  if (bufA.equals(bufB)) {
    const dims = readPngDimensions(bufA);
    if (dims) {
      const totalTiles =
        dims.width > 0 && dims.height > 0
          ? Math.ceil(dims.width / tileSize) * Math.ceil(dims.height / tileSize)
          : 0;
      return {
        totalTiles,
        changedTiles: [],
        changedPixelRatio: 0,
        width: dims.width,
        height: dims.height,
      };
    }
  }
  const imgA = PNG.sync.read(bufA);
  const imgB = PNG.sync.read(bufB);
  return compareDecodedPngTiles(imgA, imgB, tileSize);
}

/**
 * Masks excluded rects directly in a PNG buffer BEFORE persistence and creates a redacted thumbnail.
 * When no rects need masking, returns the original pngBuf without re-encoding.
 */
export function redactPngAndMakeThumbnail(
  pngBuf: Buffer,
  redactRects: Rect[],
  scale = 1,
  predecodedImg?: PNG,
): { redactedPng: Buffer; thumbnailPng: Buffer; rectsMasked: number } {
  const img = predecodedImg ?? PNG.sync.read(pngBuf);
  let rectsMasked = 0;

  for (const r of redactRects) {
    const x0 = Math.max(0, Math.floor(r.x * scale));
    const y0 = Math.max(0, Math.floor(r.y * scale));
    const x1 = Math.min(img.width, Math.ceil((r.x + r.width) * scale));
    const y1 = Math.min(img.height, Math.ceil((r.y + r.height) * scale));
    if (x1 <= x0 || y1 <= y0) continue;
    rectsMasked += 1;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const idx = (y * img.width + x) * 4;
        // Solid neutral slate mask (#0f172a)
        img.data[idx] = 15;
        img.data[idx + 1] = 23;
        img.data[idx + 2] = 42;
        img.data[idx + 3] = 255;
      }
    }
  }

  const redactedPng = rectsMasked > 0 ? PNG.sync.write(img) : pngBuf;

  // Downsample 4x for thumbnail from the ALREADY-REDACTED buffer (guarantees zero leak into thumbnails)
  const thumbW = Math.max(1, Math.floor(img.width / 4));
  const thumbH = Math.max(1, Math.floor(img.height / 4));
  const thumb = new PNG({ width: thumbW, height: thumbH });
  for (let y = 0; y < thumbH; y++) {
    for (let x = 0; x < thumbW; x++) {
      const srcIdx = (y * 4 * img.width + x * 4) * 4;
      const dstIdx = (y * thumbW + x) * 4;
      thumb.data[dstIdx] = img.data[srcIdx];
      thumb.data[dstIdx + 1] = img.data[srcIdx + 1];
      thumb.data[dstIdx + 2] = img.data[srcIdx + 2];
      thumb.data[dstIdx + 3] = img.data[srcIdx + 3];
    }
  }
  const thumbnailPng = PNG.sync.write(thumb);
  return { redactedPng, thumbnailPng, rectsMasked };
}

/**
 * Applies page, selector, and coordinate-region exclusion rules to element nodes and returns
 * rectangles that must be masked from the PNG before saving.
 */
export function evaluatePrivacyExclusions(
  route: string,
  elements: ElementNode[],
  rules: PrivacyRule[],
  matchedSelectorRects: Rect[] = [],
): {
  withholdEntirePage: boolean;
  filteredElements: ElementNode[];
  redactRects: Rect[];
  redactionsApplied: number;
} {
  const active = rules.filter((r) => r.enabled);

  // Page-level exclusion
  for (const rule of active) {
    if (rule.kind === "page") {
      if (routeMatches(route, rule.pattern)) {
        return {
          withholdEntirePage: true,
          filteredElements: [],
          redactRects: [],
          redactionsApplied: 1,
        };
      }
    }
  }

  const redactRects: Rect[] = [...matchedSelectorRects];
  for (const rule of active) {
    if (rule.kind === "region" && rule.region) {
      if (!rule.routePattern || routeMatches(route, rule.routePattern)) {
        redactRects.push(rule.region);
      }
    }
  }

  const selectorPatterns = active
    .filter((r) => r.kind === "selector")
    .map((r) => r.pattern.toLowerCase());

  let removedNodes = 0;
  const filteredElements = elements.filter((el) => {
    const matchesSelector = selectorPatterns.some((pat) => {
      if (el.selector.toLowerCase().includes(pat)) return true;
      if (el.testId && pat.includes(el.testId.toLowerCase())) return true;
      if (el.domId && pat === `#${el.domId.toLowerCase()}`) return true;
      return false;
    });

    const overlapsRegion = redactRects.some((r) => rectsOverlap(el.bounds, r));
    if (matchesSelector || overlapsRegion) {
      if (matchesSelector && el.bounds.width > 0 && el.bounds.height > 0) {
        redactRects.push(el.bounds);
      }
      removedNodes += 1;
      return false;
    }
    return true;
  });

  return {
    withholdEntirePage: false,
    filteredElements,
    redactRects,
    redactionsApplied: removedNodes + redactRects.length,
  };
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function routeMatches(route: string, pattern: string): boolean {
  if (pattern === route) return true;
  const re = new RegExp(
    "^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$",
    "i",
  );
  return re.test(route);
}
