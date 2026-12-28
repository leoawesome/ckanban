import { useEffect, useRef, useState, type RefObject } from "react";
import { useLayer } from "../../lib/layers";
import { reducedMotion } from "../../lib/motion";
import { partLabel } from "../files/mockParts";
import type { WebCommentsView } from "./useWebComments";
import type { WebSession, WebState } from "./webSession";
import { keyFor, textPieces, type ToBoard } from "./webTalk";

/** The mouse's moves go out at most this often. */
const EVERY_MS = 50;
/** Scrolling goes out about once per picture on the screen: any less often and the page visibly jumps. */
const SCROLL_MS = 16;
/** A press that moves less than this is a click. */
const STILL_PX = 5;
/** A finger held this long takes hold of what is under it (a slider) instead of scrolling the page. */
const HOLD_MS = 350;
/** So long the note about a second Escape stands, and that long the second one counts. */
const AGAIN_MS = 2500;
const DOUBLE_MS = 450;
const LINE_PX = 16;

const share = (v: number) => Math.max(0, Math.min(1, v));

/**
 * The page's picture and everything the user does on it. A field that is never seen takes the keyboard, so typing with
 * accents, an input method and paste work; it is emptied at once and nothing of it is kept. While commenting, a click or
 * the keyboard's cross picks a part instead.
 */
export function PageView({ session, state, canvas, c, boxed, onTap, leave, out }: {
  session: WebSession;
  state: WebState;
  canvas: RefObject<HTMLCanvasElement>;
  c: WebCommentsView;
  /** Typing goes through the box under the page (a touch screen). */
  boxed: boolean;
  onTap: (at: { x: number; y: number }) => void;
  /** Moves the keyboard to the window's buttons. */
  leave: () => void;
  /** Escape twice in the page: what it does, as the note says it ("close the browser"). */
  out: { does: string; go: () => void };
}) {
  const pane = useRef<HTMLDivElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  const [focused, setFocused] = useState(false);
  /** The keyboard came by Tab, not with a click: then it says how to get out again. */
  const [tabbed, setTabbed] = useState(false);
  /** The keyboard's cross while commenting, in shares of the picture; null until an arrow key is used. */
  const [cross, setCross] = useState<{ x: number; y: number } | null>(null);
  const blocked = state.questions.length > 0 || state.link !== "on" || !!state.error;
  const now = useRef({ c, blocked, cross, onTap, boxed, leave });
  now.current = { c, blocked, cross, onTap, boxed, leave };
  const send = (m: ToBoard) => { if (!now.current.blocked) session.send(m); };

  // Escape belongs to the page while the keyboard is in it (a menu there closes). A second one, while the note about it
  // stands, closes the browser or makes it small again.
  const [again, setAgain] = useState(false);
  /** Escape is still down: a key held long is one press. */
  const down = useRef(false);
  useLayer(() => {
    if (down.current) return;
    down.current = true;
    if (again) { setAgain(false); return out.go(); }
    setAgain(true);
    send({ t: "key", key: "Escape" });
  }, { active: focused && !c.on });
  useEffect(() => {
    const up = (e: KeyboardEvent) => { if (e.key === "Escape") down.current = false; };
    window.addEventListener("keyup", up, true);
    return () => window.removeEventListener("keyup", up, true);
  }, []);
  useEffect(() => {
    if (!again) return;
    const t = setTimeout(() => setAgain(false), AGAIN_MS);
    return () => clearTimeout(t);
  }, [again]);

  useEffect(() => {
    setCross(null);
    if (c.on) keys.current?.focus({ preventScroll: true });
  }, [c.on]);

  /** Where on the picture, in shares; null beside it. */
  const at = (e: { clientX: number; clientY: number }, clamp = false) => {
    const r = canvas.current?.getBoundingClientRect();
    if (!r?.width || !r.height) return null;
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    if (!clamp && (x < 0 || y < 0 || x > 1 || y > 1)) return null;
    return { x: share(x), y: share(y) };
  };

  // Scrolling is added up and sent once per picture.
  const roll = useRef<{ x: number; y: number; dx: number; dy: number; sent: number; timer: ReturnType<typeof setTimeout> | null }>({ x: 0, y: 0, dx: 0, dy: 0, sent: 0, timer: null });
  const scroll = (p: { x: number; y: number }, dx: number, dy: number) => {
    const r = roll.current;
    // The held picture can be smaller than the page.
    const pic = canvas.current;
    const k = (pic && Number(pic.dataset.width) / pic.getBoundingClientRect().width) || 1;
    Object.assign(r, { x: p.x, y: p.y, dx: r.dx + dx * k, dy: r.dy + dy * k });
    const go = () => {
      r.timer = null;
      r.sent = performance.now();
      const { x, y, dx, dy } = r;
      r.dx = r.dy = 0;
      if (!dx && !dy) return;
      if (now.current.c.on) now.current.c.moved();
      send({ t: "scroll", x, y, dx: Math.round(dx), dy: Math.round(dy) });
    };
    if (r.timer) return;
    // The first step goes at once; the ones after it wait only for what is left of their turn.
    const wait = r.sent + SCROLL_MS - performance.now();
    if (wait <= 1) go();
    else r.timer = setTimeout(go, wait);
  };
  const scrollRef = useRef(scroll);
  scrollRef.current = scroll;
  useEffect(() => () => { if (roll.current.timer) clearTimeout(roll.current.timer); }, []);

  useEffect(() => {
    const el = pane.current!;
    // Not React's own: that one can't stop the browser from scrolling or zooming the board.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = at(e);
      if (!p || e.ctrlKey || now.current.c.editing) return;
      const k = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? el.clientHeight : 1;
      scrollRef.current(p, e.deltaX * k, e.deltaY * k);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // ---- mouse and finger
  const press = useRef<{ id: number; from: { x: number; y: number }; px: number; py: number; lx: number; ly: number; at: number; far: boolean; grab: boolean; touch: boolean; vx: number; vy: number } | null>(null);
  const lastMove = useRef(0);
  const clicked = useRef(false);
  /** The clicks just before, for a double or triple click. */
  const clicks = useRef({ n: 0, at: 0, x: 0, y: 0 });
  const countClick = (e: { clientX: number; clientY: number }) => {
    const l = clicks.current;
    const more = Date.now() - l.at < DOUBLE_MS && Math.hypot(e.clientX - l.x, e.clientY - l.y) < STILL_PX;
    clicks.current = { n: more ? Math.min(3, l.n + 1) : 1, at: Date.now(), x: e.clientX, y: e.clientY };
    return clicks.current.n;
  };
  const glide = useRef(0);
  const stopGlide = () => { cancelAnimationFrame(glide.current); glide.current = 0; };
  useEffect(() => stopGlide, []);

  const tap = (p: { x: number; y: number }, e: { clientX: number; clientY: number }, count: number, button?: "right" | "middle") => {
    if (now.current.blocked) return;
    if (c.on) {
      if (c.ready && !button && !c.busy()) c.ask("take", p.x, p.y);
      return;
    }
    onTap({ x: e.clientX, y: e.clientY });
    send({ t: "tap", ...p, ...(count > 1 ? { count } : {}), ...(button ? { button } : {}) });
  };

  // ---- keyboard
  useEffect(() => {
    const el = keys.current!;
    const flush = () => {
      const text = el.value;
      el.value = "";
      if (!now.current.c.on) for (const piece of textPieces(text)) send({ t: "text", text: piece });
    };
    const onInput = (e: Event) => { if (!(e as InputEvent).isComposing) flush(); };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const { c, cross } = now.current;
      if (e.key !== "Escape") setAgain(false);
      // As in any browser: from the page to the browser's own buttons.
      if (e.key === "F6") now.current.leave();
      else if (c.on) {
        const step = e.shiftKey ? 64 : 16;
        const move = { ArrowUp: [0, -step], ArrowDown: [0, step], ArrowLeft: [-step, 0], ArrowRight: [step, 0] }[e.key];
        const r = canvas.current?.getBoundingClientRect();
        if (move && r?.width) {
          const from = cross ?? { x: 0.5, y: 0.5 };
          const to = { x: share(from.x + move[0] / r.width), y: share(from.y + move[1] / r.height) };
          setCross(to);
          if (c.ready) c.ask("look", to.x, to.y);
        } else if (e.key === "Enter" || e.key === " ") {
          if (cross && c.ready && !c.busy()) c.ask("take", cross.x, cross.y);
        } else if (e.key === "PageDown" || e.key === "PageUp") {
          scrollRef.current({ x: 0.5, y: 0.5 }, 0, (e.key === "PageDown" ? 0.8 : -0.8) * (pane.current?.clientHeight ?? 0));
        } else return;
      } else {
        const key = keyFor(e);
        // ⌘V goes on: the words come as a paste.
        if (!key || key.key === "Escape") return;
        send({ t: "key", ...key });
      }
      e.preventDefault();
      e.stopPropagation();
    };
    el.addEventListener("input", onInput);
    el.addEventListener("compositionend", flush);
    el.addEventListener("keydown", onKey);
    return () => {
      el.removeEventListener("input", onInput);
      el.removeEventListener("compositionend", flush);
      el.removeEventListener("keydown", onKey);
    };
  }, []);

  const title = state.page?.title || "the page";
  const box = (r: { x: number; y: number; w: number; h: number }) => ({ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` });
  return (
    <div ref={pane} className={`wv-pane${c.on ? " held" : ""}${tabbed ? " tabbed" : ""}`}
      onContextMenu={(e) => {
        e.preventDefault();
        const p = at(e);
        // A long press on a touch screen isn't a right click.
        if (p && !press.current?.touch) tap(p, e, 1, "right");
      }}
      onPointerDown={(e) => {
        stopGlide();
        const p = at(e);
        if (!p || e.button !== 0 || press.current || (e.target as Element).closest(".wv-mark")) return;
        press.current = { id: e.pointerId, from: p, px: e.clientX, py: e.clientY, lx: e.clientX, ly: e.clientY, at: Date.now(), far: false, grab: false, touch: e.pointerType !== "mouse", vx: 0, vy: 0 };
        e.currentTarget.setPointerCapture?.(e.pointerId);
      }}
      onMouseDown={(e) => {
        if ((e.target as Element).closest(".wv-mark")) return;
        clicked.current = true;
        setTabbed(false);
        setAgain(false);
        // The keyboard goes with the click, without the browser choosing another place for it.
        e.preventDefault();
        if (!c.editing) keys.current?.focus({ preventScroll: true });
      }}
      onPointerMove={(e) => {
        const d = press.current;
        if (!d || d.id !== e.pointerId) {
          if (e.pointerType !== "mouse" || Date.now() - lastMove.current < EVERY_MS) return;
          const p = at(e);
          if (!p) return;
          lastMove.current = Date.now();
          if (!c.on) send({ t: "move", ...p });
          else if (c.ready && !c.editing) { setCross(null); c.ask("look", p.x, p.y); }
          return;
        }
        if (!d.far) {
          if (Math.hypot(e.clientX - d.px, e.clientY - d.py) < STILL_PX) return;
          d.far = true;
          d.grab = !d.touch || (!c.on && Date.now() - d.at > HOLD_MS);
        }
        if (!d.grab) {
          const dx = d.lx - e.clientX, dy = d.ly - e.clientY;
          d.vx = 0.6 * d.vx + 0.4 * dx;
          d.vy = 0.6 * d.vy + 0.4 * dy;
          if (!c.editing) scroll(d.from, dx, dy);
        }
        d.lx = e.clientX;
        d.ly = e.clientY;
      }}
      onPointerUp={(e) => {
        const d = press.current;
        if (!d || d.id !== e.pointerId) return;
        press.current = null;
        if (!d.far) return tap(d.from, e, countClick(e));
        if (d.grab) {
          const to = at(e, true);
          if (to && !c.on) send({ t: "drag", from: d.from, to });
          return;
        }
        // The page glides on after a flick, as on any phone.
        if (reducedMotion() || Math.hypot(d.vx, d.vy) < 2) return;
        let { vx, vy } = d;
        const go = () => {
          vx *= 0.94;
          vy *= 0.94;
          scrollRef.current(d.from, vx, vy);
          glide.current = Math.hypot(vx, vy) > 0.6 ? requestAnimationFrame(go) : 0;
        };
        go();
      }}
      onPointerCancel={() => { press.current = null; }}
      onPointerLeave={() => { if (c.on) c.leave(); }}>
      <textarea ref={keys} className="wv-keys" inputMode={boxed ? "none" : undefined} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} aria-describedby="wv-keys-help"
        aria-label={c.on ? `Picture of ${title}. Arrow keys move a cross, Enter comments on the part under it` : `The web page${state.page?.title ? ` ${title}` : ""}. What you type goes to it`}
        onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); setAgain(false); down.current = false; setTabbed(false); clicked.current = false; }} onKeyUp={(e) => { if (e.key === "Tab" && !tabbed && !clicked.current) setTabbed(true); }} />
      <div className="wv-sheet" hidden={!state.drawn}>
        <canvas ref={canvas} aria-hidden />
        {c.on && c.ready && (
          <>
            {c.look && <span className="wv-look" style={box(c.look.rect)} />}
            {c.marks.map((m) => m.at && <span key={m.id} className="wv-sel" style={box(m.rect)} />)}
            {c.picked && <span className="wv-sel" style={box(c.picked)} />}
            {cross && !c.editing && <span className="wv-cross" style={{ left: `${cross.x * 100}%`, top: `${cross.y * 100}%` }} />}
            {c.marks.filter((m) => m.rect.x + m.rect.w > 0 && m.rect.x < 1 && m.rect.y + m.rect.h > 0 && m.rect.y < 1).map((m) => (
              <button key={m.id} type="button" className="wv-mark" aria-label={`Comment ${m.n}`} style={{ left: `${share(m.rect.x) * 100}%`, top: `${share(m.rect.y) * 100}%` }}
                onClick={(e) => { e.stopPropagation(); c.edit(m.id); }}>{m.n}</button>
            ))}
          </>
        )}
      </div>
      <span className="sr-only" id="wv-keys-help">{c.on ? "Escape stops commenting." : `Press F6 to get to the browser's buttons, Escape twice to ${out.does}.`}</span>
      <span className="sr-only" role="status">{c.on && cross && c.look ? partLabel(c.look.part) : ""}</span>
      {tabbed && !c.on && <span className="wv-hint" aria-hidden>Keys go to the page. F6: back to the buttons</span>}
      <div className="wv-again" role="status">{again && <span>Press <kbd>Esc</kbd> again to {out.does}</span>}</div>
    </div>
  );
}
