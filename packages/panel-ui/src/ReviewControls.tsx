import React, { useEffect, useRef, useState } from "react";
import type { ElementNode } from "@vcr/contracts";

export function ElementDetails({
  element,
  onCopy,
}: {
  element: ElementNode;
  onCopy?: (label: string, value: string) => void;
}) {
  const { bounds, sourceHint, computedStyles: style } = element;
  const [copiedKey, setCopiedKey] = useState("");
  const copyTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const rows: Array<[string, string | undefined]> = [
    ["Selector", element.selector],
    ["Size", bounds.width + " × " + bounds.height],
    ["Text", style?.color],
    ["Background", style?.backgroundColor],
    ["Font size", style?.fontSize],
    ["ARIA", element.ariaLabel],
    ["Test ID", element.testId],
    ["Component", sourceHint?.componentName],
    ["Source", sourceHint?.file ? [sourceHint.file, sourceHint.line].filter(Boolean).join(":") : undefined],
  ];

  async function copyValue(label: string, value: string) {
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedKey(label);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedKey(""), 1600);
      onCopy?.(label, value);
    } catch {
      onCopy?.(label, value);
    }
  }

  return (
    <dl className="element-details">
      {rows.map(
        ([label, value]) =>
          value && (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                <button
                  type="button"
                  className="detail-copy"
                  title={`Click to copy ${label.toLowerCase()}`}
                  onClick={() => void copyValue(label, value)}
                >
                  <span>{value}</span>
                  {copiedKey === label && <em className="copied-tag">✓</em>}
                </button>
              </dd>
            </div>
          ),
      )}
    </dl>
  );
}

interface Snapshot {
  id: string;
  seq: number;
  timestamp: string;
  cause: string;
  visual: boolean;
  hasSource?: boolean;
  viewport?: { width: number; height: number };
  thumbnail?: string;
}

function viewportBadge(vp?: { width: number; height: number }): string | undefined {
  if (!vp) return undefined;
  if (vp.width <= 480) return "Mob";
  if (vp.width <= 900) return "Tab";
  return "Desk";
}

export function SnapshotStrip({
  entries,
  before,
  after,
  select,
  fetchImages,
}: {
  entries: Snapshot[];
  before: string;
  after: string;
  select: (id: string, side: "Before" | "After") => void;
  fetchImages: (ids: string[]) => Promise<Snapshot[]>;
}) {
  const [expanded, expand] = useState(false);
  const [offset, move] = useState(0);
  const [side, setSide] = useState<"Before" | "After">("Before");
  const [thumbs, setThumbs] = useState(() => new Map<string, string>());
  const cacheRef = useRef(new Map<string, string>());
  const batch = entries.slice().reverse().slice(offset, offset + 8);
  const visibleIds = batch.filter((c) => c.visual).map((c) => c.id);
  const missingKey = JSON.stringify(visibleIds.filter((id) => !cacheRef.current.has(id)));

  useEffect(() => {
    let active = true;
    const missing: string[] = JSON.parse(missingKey);
    if (!missing.length) return;
    fetchImages(missing)
      .then((checkpoints) => {
        if (!active) return;
        let changed = false;
        for (const c of checkpoints) {
          if (c.thumbnail && cacheRef.current.get(c.id) !== c.thumbnail) {
            cacheRef.current.set(c.id, c.thumbnail);
            changed = true;
          }
        }
        if (changed) {
          // Bound persistent thumbnail cache to 64 most-recently-added entries
          while (cacheRef.current.size > 64) {
            const oldest = cacheRef.current.keys().next().value;
            if (!oldest) break;
            cacheRef.current.delete(oldest);
          }
          setThumbs(new Map(cacheRef.current));
        }
      })
      .catch(() => {
        // Keep already-cached thumbnails intact on transient fetch error
      });
    return () => {
      active = false;
    };
  }, [missingKey, fetchImages]);

  return (
    <section className="snapshots" aria-label="Snapshot timeline">
      <div className="row">
        <strong>History</strong>
        <div className="modes" role="group" aria-label="Choose snapshot for">
          {(["Before", "After"] as const).map((v) => (
            <button key={v} type="button" aria-pressed={side === v} onClick={() => setSide(v)}>
              {v}
            </button>
          ))}
        </div>
        <button type="button" className="ghost" aria-expanded={expanded} onClick={() => expand(!expanded)}>
          {expanded ? "Compact" : "Expand"}
        </button>
        {entries.length > 8 && (
          <>
            <button type="button" disabled={!offset} onClick={() => move(Math.max(0, offset - 8))}>
              Newer
            </button>
            <button type="button" disabled={offset + 8 >= entries.length} onClick={() => move(offset + 8)}>
              Older
            </button>
          </>
        )}
      </div>
      <div className={expanded ? "frames expanded" : "frames"}>
        {batch.map((c) => {
          const vp = viewportBadge(c.viewport);
          return (
            <button
              key={c.id}
              type="button"
              aria-pressed={c.id === (side === "Before" ? before : after)}
              onClick={() => select(c.id, side)}
            >
              {thumbs.has(c.id) ? (
                <img alt="" src={thumbs.get(c.id)} />
              ) : (
                <span className="placeholder">#{c.seq}</span>
              )}
              <span>
                <b>#{c.seq}</b> {vp && <em className="vp-tag">{vp}</em>} {c.id === before ? "Before " : ""}
                {c.id === after ? "After" : ""}
                <small>{new Date(c.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</small>
                {expanded && (
                  <small>
                    {c.cause.replaceAll("_", " ")} · {c.hasSource ? "Source saved" : "Image only"}
                  </small>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
