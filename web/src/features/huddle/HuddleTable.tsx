// The running huddle's people: the table (its own tab, up to 8 seats round an oval, the last speaker's words on it), the
// slim face row above the chat, the "Needs a look" list beside the chat and the face sheet a seat opens.
// Each seat shows its face with the AI it runs on now, the model and one status line; seats whose AI fell back,
// that wait or are paused, that came new from the gallery or that wait on you need a look. Words: runningSeatText.ts.
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { api, type Huddle, type HuddleMessage, type HuddleParticipant } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { CheckIcon } from "../../components/icons";
import { useAvatar } from "../avatar/AvatarFace";
import { FaceWithAi } from "../avatar/AiBadge";
import { participantMood } from "../avatar/avatarMood";
import { useProviders } from "../../hooks/useProviders";
import { isForYou, members, participantActivity } from "./huddle";
import { participantRole } from "./huddleText";
import { aiName, choiceText, lookFirst, nowChoice, seatAi, seatChoiceText, seatView, sheetText, type AccountLike, type SeatView } from "./runningSeatText";
import { useClaudeAccounts } from "../claudeAccounts/useClaudeAccounts";

/** The table's seat cap: past it, the rest fold into a "+N" chair that opens the list. */
export const TABLE_SEATS = 8;
/** Below this feed width the Table tab draws narrower seats. */
const TABLE_MIN_W = 600;

export type Seat = { p: HuddleParticipant; v: SeatView };

/** An element's width, kept current as it resizes. */
export function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

/** The Claude accounts as the seats name them (account words show only with two or more). */
export function useSeatAccounts(): AccountLike[] | null {
  const s = useClaudeAccounts();
  return useMemo(() => s?.accounts?.map(({ id, name }) => ({ id, name })) ?? null, [s]);
}

/** Every seat's view: members in roster order (@main, or the host, first). */
export function useSeats(h: Huddle, messages: HuddleMessage[]): Seat[] {
  const closed = h.status === "closed";
  const since = h.forYouSince ?? 0;
  const accounts = useSeatAccounts();
  return useMemo(() => {
    const tagging = new Set(closed ? [] : messages.filter((m) => isForYou(m, since)).map((m) => m.from));
    const ps = members(h);
    const head = h.host ?? "main";
    const ordered = [...ps.filter((p) => p.handle === head), ...ps.filter((p) => p.handle !== head)];
    return ordered.map((p) => ({ p, v: seatView(p, { closed, waitingOnYou: tagging.has(p.handle), accounts }) }));
  }, [h, messages, closed, since, accounts]);
}

/** A seat's face: its look with the AI it runs on now (badge) and its mood (the grey paused face with a clock). */
export function SeatFace({ p, size, closed }: { p: HuddleParticipant; size: number; closed: boolean }) {
  const look = useAvatar(p);
  return <FaceWithAi look={look} ai={seatAi(p)} mood={participantMood(p, closed)} size={size} />;
}

/** "Codex · Sol" or "Claude · account B · Opus" under a seat (@main: "Claude · account A"); a fallen-back seat says
 *  "now Claude Opus" or "now Claude account A · Opus" (warn). */
function seatSub(p: HuddleParticipant, providers: ReturnType<typeof useProviders>, accounts: AccountLike[] | null): { text: string; warn: boolean } | null {
  // "account B" stays on one line when the seat's line wraps.
  const text = seatChoiceText(p, providers, accounts)?.replace(/account (\S+)/g, "account\u00a0$1");
  if (!text) return null;
  return p.ai?.state === "fallback" ? { text: `now ${text.replace(" · ", " ")}`, warn: true } : { text, warn: false };
}

/** The words a screen reader reads for a seat (the face itself is decorative). */
const seatLabel = (s: Seat, sub: string | null) => `@${s.p.handle}${sub ? `, ${sub}` : ""}: ${s.v.status}. Open details`;

function SeatButton({ s, closed, open, onOpen, lead }: { s: Seat; closed: boolean; open: boolean; onOpen: (h: string) => void; lead: boolean }) {
  const providers = useProviders();
  const sub = seatSub(s.p, providers, useSeatAccounts());
  return (
    <button className={`hd-seat${open ? " open" : ""}${lead ? " lead" : ""}`} onClick={() => onOpen(s.p.handle)} aria-haspopup="dialog"
      aria-label={seatLabel(s, sub?.text ?? null)} title={participantActivity(s.p, closed)}>
      <span className="hd-seat-face" aria-hidden>
        <SeatFace p={s.p} size={44} closed={closed} />
        {s.v.tag && <span className={`hd-seat-tag ${s.v.tag.kind}`}>{s.v.tag.label}</span>}
      </span>
      <span className="hd-seat-plate">@{s.p.handle}</span>
      {sub && <span className={`hd-seat-sub${sub.warn ? " warn" : ""}`}>{sub.text}</span>}
      {s.p.gone && <span className="hd-seat-sub">deleted from your team</span>}
      <span className={`hd-seat-st ${s.v.tone}`}>{s.v.status}</span>
    </button>
  );
}

/** The last thing someone at the table said (not @you, not a system line). */
export const lastSaid = (messages: HuddleMessage[]) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if ((m.kind === "message" || m.kind === "finding") && m.from !== "you") return m;
  }
  return null;
};

/** Markdown to one plain line for the speech bubble. */
const plain = (s: string) => s.replace(/```[\s\S]*?```/g, " ").replace(/[*_`#>]+/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\s+/g, " ").trim();

/**
 * Desktop: the oval table. The head of the table (the host, else @main) sits at its left end, the next seat at the right
 * end, the rest above and below; the latest words sit on the table with a tail toward who said them.
 */
export function HuddleTable({ h, seats, messages, open, onOpen, onAll, onPost }: {
  h: Huddle; seats: Seat[]; messages: HuddleMessage[]; open: string | null; onOpen: (handle: string) => void; onAll: () => void; onPost: (seq: number) => void;
}) {
  const closed = h.status === "closed";
  const over = seats.length > TABLE_SEATS;
  const shown = over ? seats.slice(0, TABLE_SEATS - 1) : seats;
  const n = shown.length + (over ? 1 : 0);
  const left = n >= 3 ? shown[0] : null;
  const right = n >= 4 && !over ? shown[shown.length - 1] : null;
  const rest = shown.filter((s) => s !== left && s !== right);
  const topN = Math.ceil((rest.length + (over ? 1 : 0)) / 2);
  const top = rest.slice(0, topN);
  const bottom = rest.slice(topN);
  const said = lastSaid(messages);
  // Where the bubble's tail points: the speaker's row and its place along it.
  const tail = (() => {
    if (!said) return null;
    const at = (row: Seat[], extra = 0) => {
      const i = row.findIndex((s) => s.p.handle === said.from);
      return i < 0 ? null : `${((i + 0.5) / (row.length + extra)) * 100}%`;
    };
    if (left?.p.handle === said.from) return { side: "left", x: "50%" };
    if (right?.p.handle === said.from) return { side: "right", x: "50%" };
    const t = at(top);
    if (t) return { side: "top", x: t };
    const b = at(bottom, over ? 1 : 0);
    return b ? { side: "bottom", x: b } : null;
  })();
  const seat = (s: Seat) => <SeatButton key={s.p.handle} s={s} closed={closed} open={open === s.p.handle} onOpen={onOpen} lead={s.p.handle === (h.host ?? "main")} />;
  const more = over && (
    <button className="hd-seat hd-seat-more" onClick={onAll} aria-label={`${seats.length - shown.length} more people: show everyone`}>
      <span className="hd-seat-more-n" aria-hidden>+{seats.length - shown.length}</span>
      <span className="hd-seat-st muted">show everyone</span>
    </button>
  );
  return (
    <div className="hd-table" role="group" aria-label={`The table: ${seats.length} ${seats.length === 1 ? "seat" : "seats"}`}>
      {left && <div className="hd-table-end left">{seat(left)}</div>}
      <div className="hd-table-row top">{top.map(seat)}</div>
      <div className="hd-table-felt">
        {said ? (
          <button onClick={() => onPost(said.seq)} title="Open in Chat" key={said.seq} className={`hd-talk${tail ? ` tail-${tail.side}` : ""}`} style={tail ? ({ "--tail-x": tail.x } as CSSProperties) : undefined}>
            <span className="hd-talk-by"><b>@{said.from}</b> · {new Date(said.ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</span>
            <span className="hd-talk-text">{plain(said.text)}</span>
            <span className="hd-open-post">Open in Chat ›</span>
          </button>
        ) : (
          <span className="hd-talk-empty muted small">Nobody has spoken yet</span>
        )}
      </div>
      <div className="hd-table-row bottom">{bottom.map(seat)}{more}</div>
      {right && <div className="hd-table-end right">{seat(right)}</div>}
    </div>
  );
}

/** The status dot on a face in the face row: needs a look, working, done, failed, waiting on you or asleep. */
const dotOf = (s: Seat) => (s.v.flag ? "need" : s.v.tone || "run");

/** The words a screen reader adds for the face row's highlight. */
const stripLabel = (s: Seat, sub: string | null, speaking: boolean) =>
  seatLabel(s, sub).replace(/\. Open details$/, `${s.v.flag ? ", needs a look" : speaking ? ", speaking" : ""}. Open details`);

/**
 * The slim face row above the chat (desktop and phone): one pill per seat with its face, a status dot, the handle
 * and one status line; seats that need a look come first and are tinted, the one speaking now too. Scrolls sideways
 * when they don't fit. A tap opens the face sheet.
 */
export function FaceStrip({ h, seats, open, onOpen, speaking = null }: {
  h: Huddle; seats: Seat[]; open: string | null; onOpen: (handle: string) => void; speaking?: string | null;
}) {
  const closed = h.status === "closed";
  const accounts = useSeatAccounts();
  return (
    <div className="hd-strip" role="group" aria-label="People at the table">
      {lookFirst(seats.map((s) => ({ ...s, flag: s.v.flag }))).map((s) => {
        const talk = !s.v.flag && speaking === s.p.handle;
        return (
          <button key={s.p.handle} className={`hd-strip-seat${open === s.p.handle ? " open" : ""}${s.v.flag ? " need" : talk ? " talk" : ""}`}
            onClick={() => onOpen(s.p.handle)} aria-haspopup="dialog"
            aria-label={stripLabel(s, seatChoiceText(s.p, null, accounts), talk)} title={participantActivity(s.p, closed)}>
            <span className="hd-seat-face" aria-hidden>
              <SeatFace p={s.p} size={36} closed={closed} />
              <span className={`hd-strip-dot ${dotOf(s)}`} />
            </span>
            <span className="hd-strip-text">
              <b>@{s.p.handle}</b>
              <small className={s.v.tone}>{talk ? "speaking · " : ""}{s.v.status}</small>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** One line for a seat that needs a look ("Saved: Codex Astra · now: Claude Opus"). */
function lookLine(s: Seat, providers: ReturnType<typeof useProviders>, accounts: AccountLike[] | null): string {
  const ai = s.p.ai;
  switch (s.v.flag) {
    case "fallback": return `Saved: ${choiceText(ai!.saved, providers, true, accounts).replace(" · ", " ")} · now: ${choiceText(nowChoice(s.p) ?? ai!.now, providers, true, accounts).replace(" · ", " ")}`;
    case "waiting":
    case "paused": return `${ai?.reason ?? "Its AI can't run"} · ${s.v.status}`;
    case "new": return `New · added from the gallery, on ${aiName(ai?.now.provider)}`;
    case "you": return "Waiting on you";
    default: return s.v.status;
  }
}

/** Beside the chat: the seats that need a look. It keeps its place while the huddle runs (none: one quiet line) and hides once closed. */
export function NeedsLook({ h, seats, open, onOpen }: { h: Huddle; seats: Seat[]; open: string | null; onOpen: (handle: string) => void }) {
  const providers = useProviders();
  const accounts = useSeatAccounts();
  const closed = h.status === "closed";
  const list = lookFirst(seats.filter((s) => s.v.flag).map((s) => ({ ...s, flag: s.v.flag })));
  if (closed) return null;
  return (
    <section className="hd-look">
      <h3>Needs a look <span className="hd-cap">{list.length}</span></h3>
      {!list.length && (
        <p className="hd-look-empty"><span className="hd-look-ok" aria-hidden><CheckIcon size={16} /></span>Nothing needs a look. Everyone runs on their own AI.</p>
      )}
      {list.map((s) => (
        <button key={s.p.handle} className={`hd-look-row${open === s.p.handle ? " open" : ""}`} onClick={() => onOpen(s.p.handle)} aria-haspopup="dialog">
          <span aria-hidden><SeatFace p={s.p} size={32} closed={closed} /></span>
          <span className="hd-look-text">
            <span className="hd-look-name"><b>@{s.p.handle}</b>{s.v.flag === "new" && <span className="hd-new-chip">new</span>}</span>
            <small className={s.v.flag === "new" ? "" : s.v.flag === "you" ? "q" : "warn"}>{lookLine(s, providers, accounts)}</small>
          </span>
        </button>
      ))}
    </section>
  );
}

/**
 * The face sheet: what the seat runs on (Saved against Now), why, and Open teammate, Message and Its work. No AI picker:
 * to change its AI, open the teammate (a running seat keeps the AI it started on).
 */
export function SeatSheet({ h, p, onClose, onMessage, onOpenTeammate, onWork, onOpenChat, filtered = false, onFilter }: {
  h: Huddle; p: HuddleParticipant; onClose: () => void; onMessage: (handle: string) => void;
  onOpenTeammate?: (name: string) => void; onWork: (handle: string) => void; onOpenChat?: () => void;
  /** The chat shows only this seat's messages now; onFilter(handle) shows only theirs, onFilter(null) shows all again. */
  filtered?: boolean; onFilter?: (handle: string | null) => void;
}) {
  const providers = useProviders();
  const closed = h.status === "closed";
  const accounts = useSeatAccounts();
  const v = seatView(p, { closed, waitingOnYou: false, accounts });
  const t = sheetText(p, providers, undefined, accounts);
  const role = p.handle === "main" ? (h.host ? "at the desk" : "runs the huddle") : participantRole(p);
  const teammate = p.kind === "agent" && p.preset && !p.gone ? p.preset : null;
  return (
    <Modal title={`@${p.handle}`} subtitle={[role, v.status].filter(Boolean).join(" · ")} onClose={onClose} className="hd-face-sheet">
      <div className="hd-fs">
        <div className="hd-fs-head">
          <span aria-hidden><SeatFace p={p} size={56} closed={closed} /></span>
          {t.rows.length > 0 && (
            <dl className="hd-fs-kv">
              {t.rows.map(([k, val]) => <div key={k}><dt>{k}</dt><dd>{val}</dd></div>)}
            </dl>
          )}
        </div>
        {t.why && <p className={`hd-fs-why ${t.tone ?? ""}`}>{t.why}</p>}
        {t.plan && <p className="hd-fs-plan muted small">{t.plan}</p>}
        {p.gone && <p className="hd-fs-why">@{p.handle} was deleted from your team. What it said and found in this huddle stays.</p>}
        {p.kind === "agent" && !closed && !p.gone && <p className="muted small hd-fs-hint">To change its AI, open the teammate. A seat already at work keeps the AI it started on.</p>}
        <div className="hd-fs-actions">
          {teammate && onOpenTeammate && <button className="btn" onClick={() => { onClose(); onOpenTeammate(teammate); }}>Open teammate</button>}
          {p.kind === "ticket-main" && onOpenChat && <button className="btn" onClick={() => { onClose(); onOpenChat(); }}>Open chat</button>}
          {p.kind !== "ticket-main" && <button className="btn" onClick={() => { onClose(); onWork(p.handle); }}>Its work</button>}
          {onFilter && (
            <button className="btn" onClick={() => { onClose(); onFilter(filtered ? null : p.handle); }}>
              {filtered ? "Show all messages" : "Show only their messages"}
            </button>
          )}
          {!closed && <button className="btn primary" onClick={() => { onClose(); onMessage(p.handle); }}>Message @{p.handle}</button>}
        </div>
      </div>
    </Modal>
  );
}

export { TABLE_MIN_W };
