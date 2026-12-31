// The running huddle's view tabs (Chat / Table / Threads / Timeline), the Threads and Timeline views and the bar of
// the person filter. Grouping and placing live in huddleViewData.ts; both views use only the messages loaded in the log.
import { DeletedMark } from "../../components/DeletedMark";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { MoreSheet } from "../../app/PhoneNav";
import { CheckIcon, ChevronDownIcon } from "../../components/icons";
import type { Huddle, HuddleMessage } from "../../lib/api";
import { fullTime } from "../../lib/time";
import { SeatFace, useWidth, type Seat } from "./HuddleTable";
import { groupDots, HUDDLE_VIEWS, oneLine, threadsOf, timelineOf, type HuddleView } from "./huddleViewData";

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const to = (m: HuddleMessage) => (m.mentions ?? []).filter((x) => x !== m.from).map((x) => `@${x}`).join(", ");

/** The four tabs; arrow keys move between them. */
export function ViewTabs({ view, onPick, forYou = 0, onNextForYou }: {
  view: HuddleView; onPick: (v: HuddleView) => void;
  /** Messages that tag you: a count on Chat; Chat again while it shows jumps to the next one. */
  forYou?: number; onNextForYou?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const i = HUDDLE_VIEWS.findIndex((x) => x.key === view);
    const next = HUDDLE_VIEWS[(i + (e.key === "ArrowRight" ? 1 : -1) + HUDDLE_VIEWS.length) % HUDDLE_VIEWS.length];
    onPick(next.key);
    ref.current?.querySelector<HTMLButtonElement>(`[data-view="${next.key}"]`)?.focus();
  };
  return (
    <div className="hd-tabs" role="tablist" aria-label="Huddle view" ref={ref} onKeyDown={onKeyDown}>
      {HUDDLE_VIEWS.map(({ key, label }) => (
        <button key={key} role="tab" data-view={key} aria-selected={view === key} tabIndex={view === key ? 0 : -1}
          className={`hd-tab${view === key ? " on" : ""}`}
          onClick={() => (key === "chat" && view === "chat" && forYou > 0 && onNextForYou ? onNextForYou() : onPick(key))}
          title={key === "chat" && forYou > 0 ? `${forYou} for you: click again to jump` : undefined}>
          {label}{key === "chat" && forYou > 0 && <span className="for-you-pill">{forYou}</span>}
        </button>
      ))}
    </div>
  );
}

/**
 * The phone's view picker: one button at the start of the face row instead of a second tab row under Chat / People /
 * Finds. It reads "Views" on Chat (so "Chat" isn't shown twice) and the view's name elsewhere; a tap opens a sheet.
 */
export function ViewPick({ view, onPick }: { view: HuddleView; onPick: (v: HuddleView) => void }) {
  const [open, setOpen] = useState(false);
  const label = view === "chat" ? "Views" : HUDDLE_VIEWS.find((x) => x.key === view)!.label;
  return (
    <>
      <button className="hd-viewpick" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}
        aria-label={`View: ${HUDDLE_VIEWS.find((x) => x.key === view)!.label}. Change view`}>
        {label}<ChevronDownIcon size={14} />
      </button>
      {open && <MoreSheet label="Huddle view" onClose={() => setOpen(false)}
        items={HUDDLE_VIEWS.map(({ key, label }) => ({ label, icon: view === key ? <CheckIcon size={16} /> : null, onSelect: () => onPick(key) }))} />}
    </>
  );
}

/** "Showing only @x" above the chat, with Show all. */
export function FilterBar({ handle, onClear }: { handle: string; onClear: () => void }) {
  return (
    <div className="hd-filter" role="status">
      <span>Showing only <b>@{handle}</b> <span className="muted">(wrote it or tagged)</span></span>
      <button className="btn small" onClick={onClear}>Show all</button>
    </div>
  );
}

/** Threads: the loaded messages by conversation pair; a line opens its message in Chat. */
export function ThreadsView({ messages, hasMore, onJump }: { messages: HuddleMessage[]; hasMore: boolean; onJump: (seq: number) => void }) {
  // Loaded messages only (see huddleViewData.ts): a long huddle's earlier messages come in with Load earlier in Chat.
  const threads = useMemo(() => threadsOf(messages), [messages]);
  return (
    <div className="hd-view-scroll">
      <div className="hd-threads">
        {hasMore && <p className="muted small">From the messages loaded so far. Load earlier ones in Chat to see more.</p>}
        {!threads.length && <p className="muted hd-view-empty">Nobody has said anything yet.</p>}
        {threads.map((t) => (
          <section key={t.key} className="hd-thread" aria-label={`${t.label}, ${t.messages.length} message${t.messages.length === 1 ? "" : "s"}`}>
            <h3>{t.label} <span className="muted small">{t.messages.length} message{t.messages.length === 1 ? "" : "s"}</span></h3>
            <ol>
              {t.messages.map((m) => (
                <li key={m.seq}>
                  <button className="hd-thread-line" onClick={() => onJump(m.seq)} title={`${fullTime(m.ts)}: open in Chat`}>
                    <b>@{m.from}</b> <span className="muted">{hhmm(m.ts)}</span> {oneLine(m.text)}
                  </button>
                </li>
              ))}
            </ol>
          </section>
        ))}
      </div>
    </div>
  );
}

/** Timeline: one lane per seat; a big dot for what they wrote (opens it in Chat), a small one for each tag. */
export function TimelineView({ h, seats, messages, hasMore, onJump }: {
  h: Huddle; seats: Seat[]; messages: HuddleMessage[]; hasMore: boolean; onJump: (seq: number) => void;
}) {
  const closed = h.status === "closed";
  // Loaded messages only (see huddleViewData.ts).
  const t = useMemo(() => timelineOf(messages, seats.map((s) => s.p.handle)), [messages, seats]);
  const byHandle = new Map(seats.map((s) => [s.p.handle, s.p]));
  // Dots closer than one tap target (44px) fold into one, so no button covers another.
  const track = useRef<HTMLDivElement>(null);
  const trackW = useWidth(track);
  const minGap = trackW ? (44 / trackW) * 100 : 0;
  const mid = t.start && t.end ? new Date((t.start + t.end) / 2).toISOString() : null;
  return (
    <div className="hd-view-scroll">
      <div className="hd-lanes">
        {hasMore && <p className="muted small">From the messages loaded so far. Load earlier ones in Chat to see more.</p>}
        {t.lanes.map((l, i) => (
          <div key={l.handle} className="hd-lane" role="group"
            aria-label={`@${l.handle}: wrote ${l.wrote.length}, tagged ${l.tagged.length} time${l.tagged.length === 1 ? "" : "s"}`}>
            <span className="hd-lane-label" aria-hidden>
              {byHandle.get(l.handle) && <SeatFace p={byHandle.get(l.handle)!} size={28} closed={closed} />}
              <span className="hd-lane-name">@{l.handle}</span><DeletedMark on={!!byHandle.get(l.handle)?.gone} />
            </span>
            <div className="hd-track" ref={i === 0 ? track : undefined}>
              {l.tagged.map(({ m, at }) => (
                <span key={`t${m.seq}`} className="hd-pt to" style={{ left: `${at}%` }} role="img"
                  aria-label={`Tagged by @${m.from} at ${hhmm(m.ts)}`} title={`@${m.from} tagged @${l.handle} at ${hhmm(m.ts)}`} />
              ))}
              {groupDots(l.wrote, minGap).map(({ at, dots }) => {
                const m = dots[0].m;
                const more = dots.length > 1 ? ` (and ${dots.length - 1} more till ${hhmm(dots.at(-1)!.m.ts)})` : "";
                return (
                  <button key={`w${m.seq}`} className={`hd-pt${dots.length > 1 ? " many" : ""}`} style={{ left: `${at}%` }} onClick={() => onJump(m.seq)}
                    aria-label={`@${l.handle} at ${hhmm(m.ts)}${to(m) ? ` to ${to(m)}` : ""}: ${oneLine(m.text, 80)}${more}. Open in Chat`}
                    title={`${hhmm(m.ts)}${to(m) ? ` to ${to(m)}` : ""}: ${oneLine(m.text, 80)}${more}`}>
                    {dots.length > 1 && <span className="hd-pt-n" aria-hidden>{dots.length}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
        {t.start > 0 && (
          <div className="hd-axis" aria-hidden>
            <span />
            <span className="hd-axis-times"><span>{hhmm(new Date(t.start).toISOString())}</span>{mid && <span>{hhmm(mid)}</span>}<span>{hhmm(new Date(t.end).toISOString())}</span></span>
          </div>
        )}
        <p className="hd-legend muted small">
          <span className="hd-pt-key" aria-hidden /> Said something (tap to open it in Chat) <span className="hd-pt-key to" aria-hidden /> Was tagged
        </p>
      </div>
    </div>
  );
}
