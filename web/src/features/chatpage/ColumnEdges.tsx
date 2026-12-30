// The edges between the Chat page's columns. They keep the widths themselves and write them as CSS variables, so the chat and
// the lists aren't drawn again while one is dragged.
import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { useDragEdge } from "../../hooks/useDragEdge";
import { LIMITS, savedWidths, saveWidths, shownWidths, widest, type Side, type Widths } from "./columnWidths";

const NAMES: Record<Side, string> = { mates: "Width of the teammates", tickets: "Width of the tickets" };

/** Under this the teammates' rows and the row under them leave their least needed words out. */
const SLIM = 280;

/** `only`: a narrow page shows one side. */
export function ColumnEdges({ page, only }: { page: RefObject<HTMLElement | null>; only: Side | null }) {
  const [saved, setSaved] = useState(savedWidths);
  const [room, setRoom] = useState(() => window.innerWidth);
  // Not a layout effect: the page around this has no element yet when those run.
  useEffect(() => {
    const el = page.current;
    if (!el) return;
    const measure = () => { if (el.clientWidth) setRoom(el.clientWidth); };
    measure();
    const o = new ResizeObserver(measure);
    o.observe(el);
    return () => o.disconnect();
  }, []);
  const shown = shownWidths(saved, room, only);
  const save = (side: Side, w: number | null) => setSaved((s) => {
    const { [side]: _, ...rest } = s;
    const next = w === null ? rest : { ...rest, [side]: w };
    saveWidths(next);
    return next;
  });
  const use = (side: Side) => {
    const max = widest(side, room, only ? null : shown[side === "mates" ? "tickets" : "mates"]);
    return {
      width: shown[side], grows: side === "mates" ? "ArrowRight" as const : "ArrowLeft" as const,
      widthAt: (x: number) => { const r = page.current!.getBoundingClientRect(); return side === "mates" ? x - r.left : r.right - x; },
      fit: (w: number) => Math.round(Math.max(LIMITS[side].min, Math.min(w, max))),
      save: (w: number | null) => save(side, w), max,
    };
  };
  const left = use("mates"), right = use("tickets");
  const mates = useDragEdge(left), tickets = useDragEdge(right);
  const now: Widths = { mates: mates.width, tickets: tickets.width };
  // On the page's root: the dock, which stands outside, keeps under the middle of the chat.
  useLayoutEffect(() => {
    const css = document.documentElement.style;
    css.setProperty("--chatp-l", `${now.mates}px`);
    css.setProperty("--chatp-r", `${now.tickets}px`);
    document.documentElement.toggleAttribute("data-mates-slim", now.mates < SLIM);
  }, [now.mates, now.tickets]);
  useLayoutEffect(() => () => {
    const root = document.documentElement;
    for (const v of ["--chatp-l", "--chatp-r"]) root.style.removeProperty(v);
    root.removeAttribute("data-mates-slim");
  }, []);
  const edge = (side: Side, e: typeof mates, max: number) => (!only || only === side) && (
    <div key={side} className={`chatp-edge is-${side}${e.dragging ? " dragging" : ""}`} aria-label={NAMES[side]} aria-valuemin={LIMITS[side].min} aria-valuemax={max}
      title="Drag, or use the arrow keys. Double-click to reset" {...e.edge} />
  );
  return <>{edge("mates", mates, left.max)}{edge("tickets", tickets, right.max)}</>;
}
