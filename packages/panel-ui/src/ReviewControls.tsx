import React, {useEffect, useState} from "react";
import type {ElementNode} from "@vcr/contracts";

export function ElementDetails({element}: {element: ElementNode}) {
  const {bounds, sourceHint, computedStyles: style} = element;
  const rows = [
    ["Selector", element.selector],
    ["Size", bounds.width + " × " + bounds.height],
    ["Text", style?.color],
    ["Background", style?.backgroundColor],
    ["Font size", style?.fontSize],
    ["Component", sourceHint?.componentName],
    ["Source", sourceHint?.file && [sourceHint.file, sourceHint.line].filter(Boolean).join(":")],
  ];
  return <dl className="element-details">{rows.map(([label,value]) => value &&
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

interface Snapshot {
  id: string;
  seq: number;
  timestamp: string;
  cause: string;
  visual: boolean;
  hasSource?: boolean;
  thumbnail?: string;
}

export function SnapshotStrip({entries, before, after, select, fetchImages}: {
  entries: Snapshot[];
  before: string;
  after: string;
  select: (id: string, side: "Before" | "After") => void;
  fetchImages: (ids: string[]) => Promise<Snapshot[]>;
}) {
  const [expanded, expand] = useState(false);
  const [offset, move] = useState(0);
  const [side, setSide] = useState<"Before" | "After">("Before");
  const [thumbs, setThumbs] = useState(new Map<string,string>());
  const batch = entries.slice().reverse().slice(offset, offset + 8);
  const ids = JSON.stringify(batch.filter(c => c.visual).map(c => c.id));
  useEffect(() => {
    let active = true;
    if (ids === "[]") return;
    fetchImages(JSON.parse(ids)).then(checkpoints => {
      if (!active) return;
      const images = new Map<string,string>();
      for (const c of checkpoints) if (c.thumbnail) images.set(c.id,c.thumbnail);
      setThumbs(images);
    }).catch(() => { if (active) setThumbs(new Map()); });
    return () => { active = false; };
  }, [ids, fetchImages]);
  return <section className="snapshots" aria-label="Snapshot timeline">
    <div className="row">
      <strong>History</strong>
      <div className="modes" role="group" aria-label="Choose snapshot for">
        {(["Before","After"] as const).map(v => <button key={v} aria-pressed={side===v} onClick={()=>setSide(v)}>{v}</button>)}
      </div>
      <button className="ghost" aria-expanded={expanded} onClick={()=>expand(!expanded)}>{expanded?"Compact":"Expand"}</button>
      {entries.length>8 && <>
        <button disabled={!offset} onClick={()=>move(Math.max(0,offset-8))}>Newer</button>
        <button disabled={offset+8>=entries.length} onClick={()=>move(offset+8)}>Older</button>
      </>}
    </div>
    <div className={expanded?"frames expanded":"frames"}>
      {batch.map(c => <button key={c.id} aria-pressed={c.id===(side==="Before"?before:after)}
        onClick={()=>select(c.id,side)}>
        {thumbs.has(c.id)? <img alt="" src={thumbs.get(c.id)} />:<span className="placeholder">#{c.seq}</span>}
        <span><b>#{c.seq}</b> {c.id===before?"Before ":""}{c.id===after?"After":""}
          <small>{new Date(c.timestamp).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})}</small>
          {expanded && <small>{c.cause.replaceAll("_"," ")} · {c.hasSource?"Source saved":"Image only"}</small>}
        </span>
      </button>)}
    </div>
  </section>;
}
