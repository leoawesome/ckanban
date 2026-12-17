// The meeting's answer in the chat: one numbered list without repeats, each line with the faces of who found it, and
// "Fix both" (or "Pick which", then fix those). The buttons send a message to whoever sits at the desk.
import { useEffect, useRef, useState } from "react";
import type { Huddle, MeetingResult as Result } from "../../lib/api";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { Markdown } from "../chat/Transcript";
import { deskMate, handleList } from "../desk/desk";
import { FaceStack } from "../desk/DeskFace";
import { spent } from "../ticket/deskView";
import { fixLabel, fixMessage, foundTitle, withoutLine } from "./meetingText";
import { seatsIn } from "./meetingPeople";

export function MeetingResultCard({ huddle: h, result, open, busy, onFix, onRead, onSummary, onSeen }: {
  huddle: Huddle; result: Result;
  /** Nobody answered it yet: the buttons show. */
  open: boolean;
  busy: boolean;
  onFix: (text: string) => void;
  onRead: () => void;
  /** Open the summary file, when there is one. */
  onSummary?: () => void;
  /** Told whether the card is on screen, so the desk can offer the way back to it. A stable function. */
  onSeen?: (on: boolean) => void;
}) {
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = card.current;
    if (!el || !onSeen || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((es) => onSeen(es[es.length - 1].isIntersecting), { root: el.closest(".chat-log"), rootMargin: "-40px 0px" });
    io.observe(el);
    return () => { io.disconnect(); onSeen(true); };
  }, [onSeen]);
  const saved = useSavedAvatars();
  const [picked, setPicked] = useState<number[] | null>(null);
  const ais = new Map(seatsIn(h).map((s) => [s.handle, s.ai]));
  const items = result.items, all = items.length;
  const time = h.closedAt ? spent(h.createdAt, Date.parse(h.closedAt)) : "";
  const sub = [[h.template ? squadName(h.template) : "Your pick", time].filter(Boolean).join(", "), withoutLine(h.leftOut)?.replace(/\.$/, "")].filter(Boolean).join(". ");
  const fix = () => onFix(fixMessage(picked ? items.filter((i) => picked.includes(i.n)) : items, all));
  return (
    <section ref={card} className="dk-result" aria-label="What the meeting found">
      <h3>{foundTitle(items)}</h3>
      <p>{sub}.</p>
      {all > 0 && (
        <ol>
          {items.map((i) => {
            const body = (
              <>
                <b aria-hidden={picked ? true : undefined}>{i.n}</b>
                <div className="dk-result-t"><Markdown text={i.text} /></div>
                {i.by.length > 0 && <FaceStack mates={i.by.map((w) => deskMate(w, { ai: ais.get(w), saved }))} size={24} max={3} still label={`Found by ${handleList(i.by.map((handle) => ({ handle })))}`} />}
              </>
            );
            return picked ? (
              <li key={i.n}><label><input type="checkbox" checked={picked.includes(i.n)} onChange={(e) => setPicked(e.target.checked ? [...picked, i.n] : picked.filter((n) => n !== i.n))} />{body}</label></li>
            ) : <li key={i.n}>{body}</li>;
          })}
        </ol>
      )}
      {all > 0 && open && (
        <div className="dk-result-acts">
          <button type="button" className="btn primary" disabled={busy || picked?.length === 0} onClick={fix}>{fixLabel(all, picked ? picked.length : null)}</button>
          {all > 1 && <button type="button" className="btn" onClick={() => setPicked(picked ? null : [])}>{picked ? "Not now" : "Pick which"}</button>}
        </div>
      )}
      <div className="dk-result-more">
        <button type="button" className="link-btn" onClick={onRead}>Read the whole meeting</button>
        {onSummary && <button type="button" className="link-btn" onClick={onSummary}>Open the summary</button>}
      </div>
    </section>
  );
}

/** A squad's name in words: "auto-review-important" → "Auto review important". */
const squadName = (n: string) => { const s = n.replace(/[-_]+/g, " ").trim(); return s ? s[0].toUpperCase() + s.slice(1) : n; };
