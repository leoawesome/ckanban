// The running huddle's people: the table (desktop, up to 8 seats round an oval, the last speaker's words on it), the
// face strip (phone, or a narrow feed), the "Needs a look" list beside the chat and the face sheet a seat opens.
// Each seat shows its face with the AI it runs on now, the model and one status line; seats whose AI fell back,
// that wait or are paused, that came new from the gallery or that wait on you need a look. Words: runningSeatText.ts.
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { api, type Huddle, type HuddleMessage, type HuddleParticipant } from "../../lib/api";
import type { ProviderId } from "../../lib/models";
import { Modal } from "../../components/Modal";
import { CheckIcon } from "../../components/icons";
import { AvatarFace, copyLookToTwin, useAvatar } from "../avatar/AvatarFace";
import { FaceWithAi } from "../avatar/AiBadge";
import { useTeammateGallery } from "../team/useTeammateGallery";
import { twinChoices, twinHint, twinNote, type TwinOption } from "./twinText";
import { participantMood } from "../avatar/avatarMood";
import { useProviders } from "../../hooks/useProviders";
import { isForYou, members, participantActivity } from "./huddle";
import { participantRole } from "./huddleText";
import { aiName, choiceText, lookFirst, nowChoice, seatAi, seatChoiceText, seatView, sheetText, type AccountLike, type SeatView } from "./runningSeatText";
import { useClaudeAccounts } from "../claudeAccounts/useClaudeAccounts";

/** The table's seat cap: past it, the rest fold into a "+N" chair that opens the list. */
export const TABLE_SEATS = 8;
/** Below this feed width the table turns into the face strip. */
const TABLE_MIN_W = 600;

export type Seat = { p: HuddleParticipant; v: SeatView };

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

/** The width of an element, followed as it resizes. */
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
      {s.p.twinOf && <span className="hd-seat-twin">{twinNote(s.p.twinOf)}</span>}
      <span className={`hd-seat-st ${s.v.tone}`}>{s.v.status}</span>
    </button>
  );
}

/** The last thing someone at the table said (not @you, not a system line). */
const lastSaid = (messages: HuddleMessage[]) => {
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
export function HuddleTable({ h, seats, messages, open, onOpen, onAll }: {
  h: Huddle; seats: Seat[]; messages: HuddleMessage[]; open: string | null; onOpen: (handle: string) => void; onAll: () => void;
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
          <div key={said.seq} className={`hd-talk${tail ? ` tail-${tail.side}` : ""}`} style={tail ? ({ "--tail-x": tail.x } as CSSProperties) : undefined}>
            <span className="hd-talk-by"><b>@{said.from}</b> · {new Date(said.ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</span>
            <span className="hd-talk-text">{plain(said.text)}</span>
          </div>
        ) : (
          <span className="hd-talk-empty muted small">Nobody has spoken yet</span>
        )}
      </div>
      <div className="hd-table-row bottom">{bottom.map(seat)}{more}</div>
      {right && <div className="hd-table-end right">{seat(right)}</div>}
    </div>
  );
}

/** Phone (or a narrow feed): one line of faces, seats that need a look first; scrolls sideways when they don't fit. */
export function FaceStrip({ h, seats, open, onOpen }: { h: Huddle; seats: Seat[]; open: string | null; onOpen: (handle: string) => void }) {
  const closed = h.status === "closed";
  const accounts = useSeatAccounts();
  return (
    <div className="hd-strip" role="group" aria-label="People at the table">
      {lookFirst(seats.map((s) => ({ ...s, flag: s.v.flag }))).map((s) => (
        <button key={s.p.handle} className={`hd-strip-seat${open === s.p.handle ? " open" : ""}`} onClick={() => onOpen(s.p.handle)} aria-haspopup="dialog"
          aria-label={seatLabel(s, seatChoiceText(s.p, null, accounts))} title={participantActivity(s.p, closed)}>
          <span className="hd-seat-face" aria-hidden>
            <SeatFace p={s.p} size={40} closed={closed} />
            {s.v.tag?.kind === "new" && <span className="hd-strip-dot new" />}
          </span>
          <b>@{s.p.handle}</b>
          <small className={s.v.tone}>{s.v.short}</small>
        </button>
      ))}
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
        <p className="hd-look-empty"><span className="hd-look-ok" aria-hidden><CheckIcon size={16} /></span>Nothing needs a look. Every helper runs on its own AI.</p>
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
export function SeatSheet({ slug, h, p, onClose, onMessage, onOpenTeammate, onWork, onOpenChat }: {
  slug: string; h: Huddle; p: HuddleParticipant; onClose: () => void; onMessage: (handle: string) => void;
  onOpenTeammate?: (name: string) => void; onWork: (handle: string) => void; onOpenChat?: () => void;
}) {
  const providers = useProviders();
  const closed = h.status === "closed";
  const accounts = useSeatAccounts();
  const v = seatView(p, { closed, waitingOnYou: false, accounts });
  const t = sheetText(p, providers, undefined, accounts);
  const role = p.handle === "main" ? (h.host ? "this ticket's AI" : "runs the huddle") : participantRole(p);
  const teammate = p.kind === "agent" && p.preset ? p.preset : null;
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
        {p.twinOf && <p className="hd-fs-twin small">The same prompt as @{p.twinOf}, on another AI, for a second opinion.</p>}
        {p.kind === "agent" && !closed && <TwinActions slug={slug} h={h} p={p} />}
        {p.kind === "agent" && !closed && <p className="muted small hd-fs-hint">To change its AI, open the teammate. A seat already at work keeps the AI it started on.</p>}
        <div className="hd-fs-actions">
          {teammate && onOpenTeammate && <button className="btn" onClick={() => { onClose(); onOpenTeammate(teammate); }}>Open teammate</button>}
          {p.kind === "ticket-main" && onOpenChat && <button className="btn" onClick={() => { onClose(); onOpenChat(); }}>Open chat</button>}
          {p.kind !== "ticket-main" && <button className="btn" onClick={() => { onClose(); onWork(p.handle); }}>Its work</button>}
          {!closed && <button className="btn primary" onClick={() => { onClose(); onMessage(p.handle); }}>Message @{p.handle}</button>}
        </div>
      </div>
    </Modal>
  );
}

/** An AI's own face (its current look), as the badge shows it. Decorative. */
function AiFace({ ai, size }: { ai: ProviderId; size: number }) {
  return <AvatarFace look={useAvatar(ai)} size={size} flat />;
}

/**
 * "Also ask <AI>" on a helper's sheet: adds its twin on the first other AI that can run (one tap), "Another AI…" lists
 * the rest, greyed with why. Only where the server allows a twin (`twin.can`: not @main, not a twin, not a one-off
 * seat). Once added, the twin shows as at the table. Rules: twinText.ts.
 */
function TwinActions({ slug, h, p }: { slug: string; h: Huddle; p: HuddleParticipant }) {
  const gallery = useTeammateGallery(slug);
  const [busy, setBusy] = useState<ProviderId | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [others, setOthers] = useState(false);
  const [added, setAdded] = useState<string[]>([]);
  const c = twinChoices(p, gallery?.ais ?? null, h.participants, undefined, !!h.claudeCapped);
  if (!c) return null;
  const at = [...new Set([...c.added, ...added])];
  // With a twin here the "Also ask <AI>" button is gone: its AI is in the list instead.
  const list = at.length ? c.all : c.rest;
  const ask = async (o: TwinOption) => {
    setBusy(o.id);
    setErr(null);
    try {
      const r = await api.addHuddleTwin(slug, h.id, p.handle, o.id);
      // The server copies a saved look; with none, the twin keeps the face the screen shows for this seat.
      if (r.created) await copyLookToTwin(p, r.twin.name).catch(() => {});
      setAdded((a) => [...a, r.added.handle]);
      setOthers(false);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const loading = !gallery;
  return (
    <div className="hd-twin">
      {at.length > 0 && (
        <p className="hd-twin-added small" role="status">
          {at.map((x) => <b key={x}>@{x} </b>)}{at.length === 1 ? "is" : "are"} at the table: {at.length === 1 ? "a twin" : "twins"} of @{p.handle} on another AI.
        </p>
      )}
      {at.length === 0 && (
        <>
          <button className="btn icon-label hd-twin-ask" disabled={!c.first || !!busy} onClick={() => c.first && ask(c.first)}>
            {c.first && <span aria-hidden><AiFace ai={c.first.id} size={22} /></span>}
            {busy && busy === c.first?.id ? `Adding @${p.handle}-${c.first.id}…` : c.first ? `Also ask ${c.first.name}` : loading ? "Also ask another AI" : "No other AI can run now"}
          </button>
          {c.first && <p className="muted small hd-twin-hint">{twinHint(p.handle, c.first.id)}</p>}
        </>
      )}
      {list.length > 0 && (
        <button className="btn ghost hd-twin-more" aria-expanded={others} onClick={() => setOthers((o) => !o)} disabled={!!busy}>
          {at.length ? "Also ask another AI…" : "Another AI…"}
        </button>
      )}
      {others && (
        <ul className="hd-twin-list" aria-label="Other AIs">
          {list.map((o) => (
            <li key={o.id}>
              <button className="hd-twin-ai" disabled={!o.can || !!busy} onClick={() => ask(o)}
                aria-label={o.can ? `Also ask ${o.name}` : `${o.name}: ${o.why}`}>
                <span aria-hidden><AiFace ai={o.id} size={28} /></span>
                <span className="hd-twin-ai-text"><b>{o.name}</b>{o.why && <small>{o.why}</small>}</span>
                {busy === o.id && <small className="muted">Adding…</small>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {err && <p className="hd-fs-why warn" role="alert">{err}</p>}
    </div>
  );
}

export { TABLE_MIN_W };
