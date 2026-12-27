// The user's own order of the boards, for both lists (BoardPicker.tsx and BoardSwitcher in Shortcuts.tsx): the six dots on
// a row, dragging them, and the same moves without dragging. The rules are in lib/boardOrder.ts.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { flushSync } from "react-dom";
import { GripIcon } from "../components/icons";
import { type BoardMove, draggedTo, type Heights, type Line, lineOf, moveOf, placeIn, regrouped, stepped, topsOf } from "../lib/boardOrder";
import { useLayer } from "../lib/layers";

type Board = { slug: string; name: string; lessUsed?: boolean };
interface RowProps { "data-board-row": string; "data-held"?: boolean; style?: CSSProperties }
interface Drag<T> { slug: string; boards: T[]; base: Line; line: Line; heights: Heights | null }

/** The pointer moves this far before a press on the dots becomes a drag; less is a tap, which opens the choices. */
const SLOP = 4;
/** Within this many pixels of the list's top or bottom edge the list scrolls, at this many pixels a second. */
const EDGE = 44;
const SCROLL_SPEED = 480;

/** A click that ends a drag picks nothing: called while the button is still down. */
function skipClick() {
  const stop = (e: Event) => { e.stopPropagation(); e.preventDefault(); };
  const off = () => setTimeout(() => window.removeEventListener("click", stop, true), 50);
  window.addEventListener("click", stop, true);
  window.addEventListener("pointerup", off, { once: true, capture: true });
  window.addEventListener("pointercancel", off, { once: true, capture: true });
}

/**
 * `boards`: as listed, main boards first. The list is the element with `data-board-list`; in it, one after the other, stand
 * the rows with `data-board-row` (the slug; the "Less used" line's is empty). `folded`: the Less used rows aren't drawn.
 * While a row is dragged `boards` stays as it was at the start, the rows only slide (`style`), and `line` is the order a
 * drop would give.
 */
export function useBoardMoves<T extends Board>({ boards: listed, folded = false, onMove, onRegroup }: {
  boards: T[];
  folded?: boolean;
  /** Missing: the boards can't be moved here. */
  onMove?: (move: BoardMove) => void;
  /** A board went to the other group by its menu, not by a drag. */
  onRegroup?: (lessUsed: boolean) => void;
}) {
  const [drag, setDrag] = useState<Drag<T> | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  // Over the list's own layer: Esc drops the drag or closes the choices, and the list stays.
  useLayer(() => stop.current?.(), { active: !!drag });
  useLayer(() => closeMenu(), { active: !!menu && !drag });

  const boards = drag?.boards ?? listed;
  const base = drag?.base ?? lineOf(listed);
  const line = drag?.line ?? base;
  const now = useRef({ listed, folded, onMove });
  now.current = { listed, folded, onMove };
  const list = useRef<HTMLElement | null>(null);

  // The board whose dots or choice has the focus keeps it when its row goes elsewhere in the page.
  const focus = useRef<{ slug: string; act: "" | "first" | "up" | "down" } | null>(null);
  const order = listed.map((b) => `${b.slug}${b.lessUsed ? "-" : ""}`).join();
  useLayoutEffect(() => {
    const want = focus.current;
    focus.current = null;
    if (!want) return;
    const row = rowIn(list.current, want.slug);
    row?.scrollIntoView?.({ block: "nearest" });
    const choice = want.act && list.current?.querySelector<HTMLElement>(want.act === "first" ? "[data-board-menu] button:not([aria-disabled])" : `[data-board-act="${want.act}"]`);
    (choice || row?.querySelector<HTMLElement>("[data-board-grip], .bs-more"))?.focus({ preventScroll: true });
  }, [order, menu]);

  const commit = (before: Line, after: Line, slug: string) => {
    const { listed, onMove } = now.current;
    const move = moveOf(before, after, slug);
    if (!move || !onMove) return;
    const { at, of, low } = placeIn(after, slug);
    setSaid(`${listed.find((b) => b.slug === slug)?.name ?? slug} is now ${at} of ${of} ${low ? "in Less used" : "main boards"}`);
    onMove(move);
  };

  function closeMenu() {
    if (menu && document.activeElement?.closest("[data-board-menu]")) focus.current = { slug: menu, act: "" };
    setMenu(null);
  }

  const start = (e: ReactPointerEvent<HTMLElement>, slug: string) => {
    const row = e.currentTarget.closest<HTMLElement>("[data-board-row]");
    const box = e.currentTarget.closest<HTMLElement>("[data-board-list]");
    if (e.button !== 0 || !e.isPrimary || stop.current || !row || !box) return;
    const id = e.pointerId;
    const x0 = e.clientX;
    const y0 = e.clientY;
    let y = y0;
    let ghost: HTMLElement | null = null;
    let grabbed = 0;
    // From the list's top edge to its first board, at the top of the scroll.
    let above = 0;
    let from: Line = [];
    let line: Line = [];
    let heights: Heights = new Map();
    let raf = 0;
    let last = 0;

    const lift = () => {
      const at = row.getBoundingClientRect();
      const boards = now.current.listed;
      line = from = lineOf(boards);
      grabbed = y0 - at.top;
      ghost = row.cloneNode(true) as HTMLElement;
      ghost.classList.add("board-ghost");
      ghost.setAttribute("aria-hidden", "true");
      for (const el of [ghost, ...ghost.querySelectorAll("*")]) {
        el.classList.remove("active");
        for (const a of ["id", "role", "data-board-row"]) el.removeAttribute(a);
      }
      Object.assign(ghost.style, { left: `${at.left}px`, top: `${at.top}px`, width: `${at.width}px` });
      skipClick();
      // Drawn first (the choices close and the line shows its name), then measured.
      flushSync(() => { setMenu(null); setDrag({ slug, boards, base: line, line, heights: null }); });
      const rows = [...box.querySelectorAll<HTMLElement>("[data-board-row]")];
      const tops = rows.map((r) => r.getBoundingClientRect().top);
      above = tops[0] - box.getBoundingClientRect().top + box.scrollTop;
      heights = new Map(rows.map((r, i) => [r.dataset.boardRow!, (tops[i + 1] ?? r.getBoundingClientRect().bottom) - tops[i]]));
      setDrag({ slug, boards, base: line, line, heights });
      box.append(ghost);
      raf = requestAnimationFrame(tick);
    };
    const tick = (t: number) => {
      const edge = box.getBoundingClientRect();
      const by = last ? ((t - last) / 1000) * SCROLL_SPEED : 0;
      last = t;
      if (y < edge.top + EDGE) box.scrollTop -= by;
      else if (y > Math.min(edge.bottom, window.innerHeight) - EDGE) box.scrollTop += by;
      place();
      raf = requestAnimationFrame(tick);
    };
    const place = () => {
      if (!ghost) return;
      const top = y - grabbed;
      ghost.style.top = `${top}px`;
      const middle = top + ghost.offsetHeight / 2 - box.getBoundingClientRect().top + box.scrollTop - above;
      const next = draggedTo(line, slug, middle, heights, now.current.folded);
      if (next.every((s, i) => s === line[i])) return;
      line = next;
      setDrag((d) => d && { ...d, line: next });
    };
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      y = ev.clientY;
      if (!ghost && Math.hypot(ev.clientX - x0, y - y0) > SLOP) lift();
    };
    const end = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      const dropped = !!ghost && ev.type === "pointerup";
      if (dropped) { y = ev.clientY; place(); }
      over();
      if (dropped) commit(from, line, slug);
    };
    // The page under the finger stays still (iOS also wants this said on the move itself).
    const still = (ev: TouchEvent) => { if (ghost && ev.cancelable) ev.preventDefault(); };
    const over = () => {
      stop.current = null;
      cancelAnimationFrame(raf);
      ghost?.remove();
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("touchmove", still);
      setDrag(null);
    };
    stop.current = over;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("touchmove", still, { passive: false });
  };

  const act = (slug: string, what: "up" | "down" | "group", focused: boolean) => {
    const from = lineOf(listed);
    const after = what === "group" ? regrouped(from, slug) : stepped(from, slug, what === "up" ? -1 : 1);
    if (!after) return;
    if (focused) focus.current = { slug, act: what === "group" ? "" : what };
    if (what === "group") {
      setMenu(null);
      onRegroup?.(!placeIn(from, slug).low);
    }
    commit(from, after, slug);
  };

  const canMove = !!onMove && listed.length > 1;
  const toggle = (slug: string, el: HTMLElement, byKey: boolean) => {
    list.current = el.closest<HTMLElement>("[data-board-list]");
    if (menu !== slug && byKey) focus.current = { slug, act: "first" };
    setMenu(menu === slug ? null : slug);
  };

  return {
    boards, line, canMove, menu, toggle, closeMenu: () => setMenu(null), dragging: !!drag,
    /** For the list's element. */
    listClass: drag ? "board-dragging" : "",
    /** For a row's element, or the line's (`LESS_USED`). */
    row: (slug: string): RowProps => {
      const by = drag?.heights ? topsOf(line, drag.heights).get(slug)! - topsOf(base, drag.heights).get(slug)! : 0;
      return { "data-board-row": slug, style: by ? { transform: `translateY(${by}px)` } : undefined, "data-held": drag?.slug === slug || undefined };
    },
    /** The six dots. `tab`: Tab reaches them. `back`: a plain arrow key on them goes back to the list, which moves on. */
    grip: (b: Board, { tab = false, back }: { tab?: boolean; back: (e: ReactKeyboardEvent) => void }) => canMove && (
      <button type="button" className={`board-grip${menu === b.slug ? " open" : ""}`} data-board-grip data-row-button tabIndex={tab ? 0 : -1} aria-label={`Move ${b.name}`} title="Drag to move, or click for more"
        aria-haspopup="menu" aria-expanded={menu === b.slug}
        onPointerDown={(e) => start(e, b.slug)}
        onClick={(e) => { e.stopPropagation(); toggle(b.slug, e.currentTarget, e.detail === 0); }}
        onKeyDown={(e) => {
          const by = e.key === "ArrowUp" ? "up" : e.key === "ArrowDown" ? "down" : null;
          if (!by) return;
          list.current = e.currentTarget.closest<HTMLElement>("[data-board-list]");
          if (!e.altKey) return back(e);
          e.preventDefault();
          e.stopPropagation();
          act(b.slug, by, true);
        }}>
        <GripIcon size={16} />
      </button>
    ),
    /** The choices under a row while its dots (or ⋯) are open. `only`: just the group, as in a search. */
    choices: (b: Board, only = false) => menu === b.slug && !drag && (
      <MoveChoices name={b.name} at={placeIn(base, b.slug)} only={only} onAct={(what, focused) => act(b.slug, what, focused)} onClose={closeMenu} />
    ),
    /** Says a board's new place to a screen reader. Draw it once, always. */
    said: <span className="sr-only" role="status">{said}</span>,
  };
}

const rowIn = (list: HTMLElement | null, slug: string) => [...(list?.querySelectorAll<HTMLElement>("[data-board-row]") ?? [])].find((r) => r.dataset.boardRow === slug);

function MoveChoices({ name, at: { at, of, low }, only, onAct, onClose }: {
  name: string;
  at: { at: number; of: number; low: boolean };
  only: boolean;
  onAct: (what: "up" | "down" | "group", focused: boolean) => void;
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  // In braces: newer browsers answer with a promise, which React would take for the clean-up.
  useEffect(() => { box.current?.scrollIntoView?.({ block: "nearest" }); }, []);
  const all = [
    ...(only ? [] : [{ act: "up" as const, label: "Move up", off: at === 1 }, { act: "down" as const, label: "Move down", off: at === of }]),
    { act: "group" as const, label: low ? "Move to main boards" : "Move to Less used", off: false },
  ];
  return (
    <div className="board-moves" role="menu" aria-label={`Move ${name}`} data-board-menu ref={box}
      onKeyDown={(e) => {
        e.stopPropagation();
        const step = ["ArrowDown", "ArrowRight"].includes(e.key) ? 1 : ["ArrowUp", "ArrowLeft"].includes(e.key) ? -1 : 0;
        if (e.key === "Tab") { e.preventDefault(); onClose(); }
        if (!step) return;
        e.preventDefault();
        const items = [...e.currentTarget.querySelectorAll<HTMLElement>("button")];
        items[(items.indexOf(document.activeElement as HTMLElement) + step + items.length) % items.length]?.focus();
      }}>
      {all.map((a) => (
        <button key={a.act} type="button" role="menuitem" tabIndex={-1} aria-disabled={a.off || undefined}
          data-board-act={a.act} onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => { if (!a.off) onAct(a.act, e.currentTarget === document.activeElement); }}>
          {a.label}
        </button>
      ))}
    </div>
  );
}
