import { uploadTokens } from "./attachText";

export type Part = { index: number; name: string; token: string };
export type Mark = { id: string; failed?: boolean; before: string; gap?: string; crossed?: boolean; quote: string; parts: Part[] };
export type Box = { v: string; marks?: Mark[]; at?: number };
export const pending = (part: Part) => uploadTokens(part.token).length > 0;
export const prefix = (m: Mark) => m.before + (m.gap ?? (m.before && "\n\n"));

// One edit replaces the differing middle. An edit wholly before a share shifts
// its start. A replacement through it joins the two sides for the next move.
export function editBox(box: Box, v: string): Box {
  if (!box.marks?.length) return { v };
  const old = box.v;
  let start = 0, end = old.length, tail = v.length;
  while (start < end && old[start] === v[start]) start++;
  while (end > start && tail > start && old[end - 1] === v[tail - 1]) { end--; tail--; }
  const shifted = box.marks.map(m => {
    const cut = prefix(m).length;
    if (!old.startsWith(prefix(m))) return { ...m, before: "", gap: "", crossed: true };
    if (start >= cut) return m;
    const crossed = end > cut;
    // A replacement can contain an edited quote. Remember its actual start
    // for a subsequent Change even though this move must include both sides.
    const header = "Shared from another app:";
    const found = crossed && m.quote ? v.lastIndexOf(header, tail) : -1;
    const left = v.slice(0, crossed ? (found >= start ? found : start) : cut + tail - end);
    const gap = left.endsWith("\n\n") ? "\n\n" : "";
    return { ...m, before: left.slice(0, left.length - gap.length), gap, crossed: crossed || m.crossed };
  });
  const marks = shifted.flatMap((m, i) => {
    const parts = m.parts.filter(p => v.includes(p.token));
    const from = prefix(m).length;
    const next = shifted[i + 1];
    const until = next && prefix(next).length > from ? prefix(next).length : v.length;
    const quote = m.quote && v.slice(from, until).includes("Shared from another app:") ? m.quote : "";
    return parts.length || quote ? [{ ...m, parts, quote, failed: m.failed && parts.some(pending) }] : [];
  });
  return { v, marks };
}
