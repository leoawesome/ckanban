// The small menu of a link in a text (Transcript.tsx, Markdown): point at it on a computer, hold it on a phone, or ↓ on
// the link with the keyboard. One click on the link does its first row at once.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject, type KeyboardEvent as ReactKey, type MouseEvent as ReactMouse, type PointerEvent as ReactPointer } from "react";
import { createPortal } from "react-dom";
import { afterBackSteps } from "../../app/backEntry";
import { CheckIcon, CopyIcon } from "../../components/icons";
import { Keys } from "../../components/KeyHint";
import { MenuSheet } from "../../components/MenuSheet";
import { usePhone } from "../../hooks/usePhone";
import { copy } from "../../lib/api";
import type { FileLinks } from "../../lib/fileLinkContext";
import { useLayer } from "../../lib/layers";
import { isTouch } from "../../lib/sheet";
import { clickLink, linkRows, type LinkRow, type LinkTarget } from "./linkRows";

/** The mouse rests on the link this long before the menu opens, so passing over it shows nothing. */
export const OPEN_MS = 350;
/** Time to move from the link into the menu. */
export const LEAVE_MS = 250;
/** A finger held this long opens it: sooner than the phone's own menu (500 ms). */
export const HOLD_MS = 450;
const HOLD_MOVES = 10;
const GAP = 6, EDGE = 8;

/** The menu that is open: another link's takes its place. */
let shutOther: (() => void) | null = null;

type Shown = { a: HTMLAnchorElement; target: LinkTarget; x: number | null; byKey: boolean };

/** `html`: what the text shows now. A new one may have taken the link away. */
export function useLinkMenu(root: RefObject<HTMLElement | null>, { links, look, html }: { links: FileLinks | null; look: boolean; html: string }) {
  const [shown, setShown] = useState<Shown | null>(null);
  const now = useRef(shown);
  now.current = shown;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hold = useRef<{ x: number; y: number; a: HTMLElement } | null>(null);
  /** The finger still lies on a link whose menu it opened: letting go is no tap on the link. */
  const held = useRef(false);
  const stop = () => clearTimeout(timer.current);
  const close = useRef(() => { stop(); setShown(null); }).current;

  const targetOf = (el: EventTarget | null): { a: HTMLAnchorElement; target: LinkTarget } | null => {
    const a = (el as Element | null)?.closest?.("a");
    if (look || !a || !root.current?.contains(a)) return null;
    if (a.classList.contains("path-chip")) {
      const path = a.dataset.path!, about = links?.about?.(path);
      return about && links ? { a, target: { path, about, links } } : null;
    }
    // Ticket links, attached files and pictures keep what they do.
    if (a.matches(".tk-link, .file-open, [download]") || a.closest(".file-card") || a.querySelector("img") || !/^https?:$/.test(a.protocol) || a.origin === location.origin) return null;
    return { a, target: { web: a.href } };
  };
  const open = (at: { a: HTMLAnchorElement; target: LinkTarget }, x: number | null, byKey: boolean) => {
    stop();
    // The button for selected words stands there: one thing at a time.
    if (!at.a.isConnected || (!byKey && document.querySelector(".ask-btn"))) return;
    if (shutOther && shutOther !== close) shutOther();
    shutOther = close;
    setShown({ ...at, x, byKey });
  };
  const endHold = () => {
    if (!hold.current) return;
    stop();
    hold.current.a.style.removeProperty("-webkit-user-select");
    hold.current.a.style.removeProperty("user-select");
    hold.current = null;
  };
  useEffect(() => () => { stop(); if (shutOther === close) shutOther = null; }, []);
  useEffect(() => { if (now.current && !now.current.a.isConnected) close(); }, [html]);
  useEffect(() => {
    if (!shown) return;
    shown.a.classList.add("menu-open");
    return () => shown.a.classList.remove("menu-open");
  }, [shown]);

  const byHold = (at: { a: HTMLAnchorElement; target: LinkTarget }) => {
    held.current = true;
    endHold();
    document.getSelection()?.removeAllRanges();
    open(at, null, false);
  };
  const handlers = {
    onPointerOver: (e: ReactPointer) => {
      if (e.pointerType !== "mouse" || e.buttons) return;
      const at = targetOf(e.target);
      if (!at) return;
      stop();
      if (now.current?.a === at.a) return;
      at.a.removeAttribute("title"); // the menu says it
      const x = e.clientX;
      timer.current = setTimeout(() => open(at, x, false), OPEN_MS);
    },
    onPointerOut: (e: ReactPointer) => {
      const a = (e.target as Element).closest("a");
      if (e.pointerType !== "mouse" || !a || a.contains(e.relatedTarget as Node | null)) return;
      stop();
      if (now.current && !now.current.byKey) timer.current = setTimeout(close, LEAVE_MS);
    },
    onPointerDown: (e: ReactPointer) => {
      held.current = false;
      if (e.pointerType === "mouse") return stop();
      const at = targetOf(e.target);
      endHold();
      if (!at || !e.isPrimary) return;
      hold.current = { x: e.clientX, y: e.clientY, a: at.a };
      // Or the phone selects the words under the finger while it waits. Words around the link can still be selected.
      at.a.style.setProperty("-webkit-user-select", "none");
      at.a.style.setProperty("user-select", "none");
      stop();
      timer.current = setTimeout(() => byHold(at), HOLD_MS);
    },
    onPointerMove: (e: ReactPointer) => {
      if (hold.current && Math.hypot(e.clientX - hold.current.x, e.clientY - hold.current.y) > HOLD_MOVES) endHold();
    },
    onPointerUp: endHold,
    onPointerCancel: endHold,
    onContextMenu: (e: ReactMouse) => {
      if (!held.current && !hold.current) return; // a right click keeps the browser's menu
      e.preventDefault();
      const at = hold.current && targetOf(e.target);
      if (at) byHold(at);
    },
    onClickCapture: (e: ReactMouse) => {
      if (!held.current) return;
      held.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
    onKeyDown: (e: ReactKey) => {
      if (e.key !== "ArrowDown" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const at = targetOf(e.target);
      if (!at) return;
      e.preventDefault();
      e.stopPropagation();
      open(at, null, true);
    },
    onFocus: (e: React.FocusEvent) => { targetOf(e.target)?.a.setAttribute("aria-keyshortcuts", "ArrowDown"); },
  };
  /** A click on a link with a menu. True: it was dealt with here, and the browser does nothing. */
  const click = (e: ReactMouse): boolean => {
    const at = targetOf(e.target);
    if (!at || e.button !== 0) return false;
    close();
    const done = clickLink(at.target, e.shiftKey && (e.metaKey || e.ctrlKey));
    if (!done) return false;
    e.preventDefault();
    e.stopPropagation(); // e.g. a click on the ticket description opens its editor
    if (done === "menu") open(at, null, true);
    return true;
  };
  const menu = shown && <LinkMenu key={shown.a.href + (shown.a.dataset.path ?? "")} {...shown} onClose={close} onStay={stop} onLeave={() => { stop(); timer.current = setTimeout(close, LEAVE_MS); }} />;
  return { handlers, click, menu };
}

function LinkMenu({ a, target, x, byKey, onClose, onStay, onLeave }: Shown & { onClose: () => void; onStay: () => void; onLeave: () => void }) {
  // The device decides, never the width alone: a ticket beside the Chat page is as narrow as a phone on a computer.
  const touch = isTouch();
  const sheet = usePhone() && touch;
  const box = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const { text, rows, note } = linkRows(target, touch);
  const back = () => { if (box.current?.contains(document.activeElement)) a.focus({ preventScroll: true }); };
  useLayer(() => { back(); onClose(); }, { escapeOnly: true });
  const items = () => [...(box.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
  useEffect(() => { if (byKey || touch) items()[0]?.focus({ preventScroll: true }); }, []);

  // By the link and never over it: above, else below, else where there is more room.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || sheet) return;
    // Not the unseen folder of a short address (.path-dir), which may stand at the end of the line before.
    const lines = [...a.getClientRects()].filter((r) => r.width > 2);
    if (!lines.length) return onClose();
    const top = Math.min(...lines.map((r) => r.top)), bottom = Math.max(...lines.map((r) => r.bottom));
    const w = el.offsetWidth, h = el.offsetHeight;
    const above = top - GAP - EDGE, below = window.innerHeight - bottom - GAP - EDGE;
    const up = h <= above || (h > below && above > below);
    el.style.maxHeight = `${Math.max(0, up ? above : below)}px`;
    el.style.top = `${up ? Math.max(EDGE, top - GAP - h) : bottom + GAP}px`;
    const left = x === null || lines.length === 1 ? lines[0].left : x - w / 2;
    el.style.left = `${Math.max(EDGE, Math.min(left, window.innerWidth - w - EDGE))}px`;
  }, []);

  useEffect(() => {
    if (sheet) return;
    const onScroll = (e: Event) => { if (!(e.target instanceof Node && box.current?.contains(e.target)) && (e.target as Node).contains?.(a)) onClose(); };
    const onDown = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node) && !a.contains(e.target as Node)) onClose(); };
    const onSelect = () => { if (!document.getSelection()?.isCollapsed) onClose(); };
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("selectionchange", onSelect);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("selectionchange", onSelect);
      window.removeEventListener("resize", onClose);
    };
  }, [sheet]);

  const pick = (r: LinkRow) => {
    if (r.inTap) r.run();
    back();
    onClose();
    // What opens next has its own step for Back: the phone's sheet goes back over its own first.
    if (!r.inTap) afterBackSteps(r.run);
  };
  const onKey = (e: ReactKey) => {
    e.stopPropagation();
    const list = items(), at = list.indexOf(document.activeElement as HTMLButtonElement);
    const to = e.key === "ArrowDown" ? at + 1 : e.key === "ArrowUp" ? (at < 0 ? -1 : at - 1) : e.key === "Home" ? 0 : e.key === "End" ? -1 : null;
    if (to !== null) { e.preventDefault(); list[(to + list.length) % list.length]?.focus(); }
    else if (e.key === "Tab" && !sheet && (e.shiftKey ? document.activeElement === box.current?.querySelector("button") : at === list.length - 1)) { back(); onClose(); }
  };
  // Clicks here belong to the menu, not to the text or window the link stands in (a portal's events go on to those).
  const mine = (e: React.SyntheticEvent) => e.stopPropagation();
  return createPortal(
    <div className="link-menu-host" onClick={mine} onDoubleClick={mine} onMouseDown={mine} onPointerDown={mine} onKeyDown={onKey}>
      <MenuSheet onClose={onClose} on={sheet}>
        <div ref={box} className="link-menu" onPointerEnter={(e) => { if (e.pointerType === "mouse") onStay(); }} onPointerLeave={(e) => { if (e.pointerType === "mouse" && !byKey) onLeave(); }}>
          <div className="link-menu-head">
            <span>{text}</span>
            <button type="button" className="icon-btn" aria-label={copied ? "Copied" : "web" in target ? "Copy address" : "Copy path"} title="Copy"
              onClick={() => void copy(text).then((ok) => { setCopied(ok); if (ok) setTimeout(() => setCopied(false), 1500); })}>
              {copied ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
            </button>
          </div>
          {note && <p className="link-menu-note">{note}</p>}
          <div role="menu" aria-label={text}>
            {rows.map((r) => (
              <button key={r.label} type="button" role="menuitem" className="menu-item" onClick={() => pick(r)}>
                <span className="menu-icon" aria-hidden>{r.icon}</span>
                <span className="menu-label">{r.label}</span>
                {r.keys && !touch && <span className="menu-keys" aria-hidden><Keys keys={[r.keys]} /></span>}
              </button>
            ))}
          </div>
        </div>
      </MenuSheet>
    </div>,
    document.body,
  );
}
