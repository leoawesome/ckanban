// The marks at the right edge of the chat: one for each of the user's own messages, to jump to it. A computer's only, and
// only where the chat is wide enough.
import { useEffect, useState, type KeyboardEvent, type RefObject } from "react";
import { reducedMotion } from "../../lib/motion";
import { plainPreview } from "../../lib/time";
import type { ChatRow } from "./chatRows";

const MOST = 20;
/** The message whose place is above this part of the window is the one the user reads on from. */
const READ_AT = 0.6;
/** A narrower chat has no room beside its words: they are 800px wide (--chat-max), and the marks end 36px from the edge,
 *  12px of it the scroll bar's, which isn't counted here on either side. */
const ROOM = 856;

export function Marks({ log, rows, covers, onJump }: { log: RefObject<HTMLElement | null>; rows: ChatRow[]; /** So much of the log lies behind the message box. */ covers: number; onJump: () => void }) {
  const mine = rows.flatMap((r) => (r.kind === "user" ? [{ id: r.uuid, text: plainPreview(r.e.text).slice(0, 160) }] : [])).slice(-MOST);
  const ids = mine.map((m) => m.id).join(" ");
  const [on, setOn] = useState(-1);
  const [roomy, setRoomy] = useState(false);
  const find = (id: string) => log.current?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(id)}"]`);
  useEffect(() => {
    const el = log.current;
    if (!el || mine.length < 2) return;
    let frame = 0;
    const look = () => {
      frame = 0;
      const fits = el.clientWidth > ROOM;
      setRoomy(fits);
      if (!fits) return;
      const line = el.getBoundingClientRect().top + (el.clientHeight - covers) * READ_AT;
      let at = 0;
      mine.forEach((m, i) => { const row = find(m.id); if (row && row.getBoundingClientRect().top < line) at = i; });
      setOn(at);
    };
    const soon = () => { frame ||= requestAnimationFrame(look); };
    soon();
    el.addEventListener("scroll", soon, { passive: true });
    const size = new ResizeObserver(soon);
    size.observe(el, { box: "border-box" });
    return () => { cancelAnimationFrame(frame); el.removeEventListener("scroll", soon); size.disconnect(); };
  }, [ids, covers]);
  if (mine.length < 2 || !roomy) return null;
  const now = Math.min(Math.max(on, 0), mine.length - 1);
  // One stop for Tab; the arrow keys go from mark to mark.
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const all = [...e.currentTarget.querySelectorAll("button")];
    all[Math.min(Math.max(all.indexOf(document.activeElement as HTMLButtonElement) + step, 0), all.length - 1)]?.focus();
  };
  return (
    <nav className="chatp-marks" aria-label="Your messages" onKeyDown={onKeyDown}>
      {mine.map((m, i) => (
        <button key={m.id} type="button" tabIndex={i === now ? 0 : -1} className={i === now ? "on" : undefined} aria-label={`Go to: ${m.text}`}
          onClick={() => { onJump(); find(m.id)?.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" }); }}><span aria-hidden>{m.text}</span></button>
      ))}
    </nav>
  );
}
