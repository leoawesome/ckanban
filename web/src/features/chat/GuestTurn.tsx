// Chat guests in the ticket chat (@codex, @gemini, @grok, @claude or a teammate): their faces, the guest's turn (the
// user's line, the short status line while it works, its answer as its own message with file chips and notes, the
// line saying the ticket's AI gets it), and the data behind them. Words: guestText.ts.
import { DeletedMark } from "../../components/DeletedMark";
import { useViewedOwner } from "../../lib/lookOnly";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, type GuestOptions, type GuestTurn, type Ticket } from "../../lib/api";
import { AvatarFace, useAvatar } from "../avatar/AvatarFace";
import { TeammateAvatar } from "../team/Team";
import type { Lead, LeadRow } from "../board/SnippetPicker";
import { Markdown } from "./Transcript";
import { Turn } from "./ConvTurn";
import { fullTime, timeAgo } from "../../lib/time";
import { useOwnerName, authorName } from "../../hooks/botNames";
import { aiName, answerState, fileChips, guestName, guestRows, guestTurnsKey, modelOnly, noteLine, pathParts, readOnlyLine, turnNotes, workingWords } from "./guestText";

/** How long the picker's list of who can join is reused before it is asked for again. */
const OPTIONS_FRESH_MS = 30_000;

/** A guest's face: an AI's own look (Codex's owl…), or the teammate's face with its AI as a badge. Decorative. */
export function GuestFace({ kind, ai, name, size }: { kind: "ai" | "teammate"; ai: string; name: string; size: number }) {
  return kind === "teammate" ? <TeammateAvatar name={name} ai={ai} size={size} /> : null;
}

/**
 * The guests of one ticket: its turns (the live stubs from the ticket view, each with its answer from GET .../guests,
 * fetched again only when a turn is added or changes state, or on "Try again" after a failed load) and the @ picker's options (fetched when an `@` opens,
 * reused for 30 s).
 */
export function useGuests(slug: string, ticket: Ticket) {
  const stubs = ticket.guestTurns ?? [];
  const key = guestTurnsKey(stubs);
  const [answers, setAnswers] = useState<Map<string, string | null>>(new Map());
  // The full turns, for a stub a board list cut short (`cut`: no text).
  const [full, setFull] = useState<Map<string, GuestTurn>>(new Map());
  // Whether the answers of this `key` came, or the last try failed: an answer not here yet is never "no answer".
  const [got, setGot] = useState<{ key: string; ok: boolean } | null>(null);
  const [reload, setReload] = useState(0);
  const retry = useCallback(() => { setGot(null); setReload((n) => n + 1); }, []);
  useEffect(() => onReconnect(() => setReload((n) => n + 1)), []);
  useEffect(() => {
    if (!key) return;
    let live = true;
    api.guests(slug, ticket.id).then((v) => {
      if (!live) return;
      setAnswers(new Map(v.turns.map((t) => [t.id, t.answer ?? null])));
      setFull(new Map(v.turns.map((t) => [t.id, t])));
      setGot({ key, ok: true });
    }).catch(() => { if (live) setGot({ key, ok: false }); });
    return () => { live = false; };
  }, [slug, ticket.id, key, reload]);
  const turns: GuestTurn[] = stubs.map((t) => ({ ...(t.cut ? full.get(t.id) : undefined), ...t, text: t.text ?? full.get(t.id)?.text ?? "", answer: answers.get(t.id) ?? null }));

  const [options, setOptions] = useState<GuestOptions | null>(null);
  const [loading, setLoading] = useState(false);
  const fetched = useRef<{ at: number; id: string } | null>(null);
  const want = useCallback(() => {
    const f = fetched.current;
    if (f && f.id === `${slug}/${ticket.id}` && Date.now() - f.at < OPTIONS_FRESH_MS) return;
    fetched.current = { at: Date.now(), id: `${slug}/${ticket.id}` };
    setLoading(true);
    api.guestOptions(slug, ticket.id).then(setOptions).catch(() => { fetched.current = null; }).finally(() => setLoading(false));
  }, [slug, ticket.id]);
  // The picker's rows before the snippets: other AIs, then teammates; one that can't run is greyed with its reason.
  const lead: Lead = {
    want,
    loading: loading && !options,
    note: options ? readOnlyLine(options.readOnly, options.readOnlyWhy) : null,
    rows: (q) => {
      const r = guestRows(options, q);
      const row = (g: (typeof r.ais)[number], group: string): LeadRow => ({
        key: `${g.kind}-${g.handle}`, group,
        mention: g.id && /^[a-f0-9]{32}$/.test(g.id) ? { id: g.id, handle: g.handle } : undefined,
        title: `@${g.handle}`, sub: g.sub, insert: `@${g.handle} `, off: g.off,
        face: <span className="guest-item-face"><GuestFace kind={g.kind} ai={g.ai} name={g.id ?? g.handle} size={32} /></span>,
      });
      return r.teammates.map((g) => row(g, "Teammates"));
    },
  };
  const here = got?.key === key ? got : null;
  const invalidate = () => { fetched.current = null; setOptions(null); };
  return { turns, lead, invalidate, answers: { got: here?.ok === true, err: here?.ok === false, retry } };
}

/** Where a guest turn's parts go in the chat by time: the ask (with its status line while it works) and the answer. */
export type GuestPart = { at: string; part: "ask" | "answer"; turn: GuestTurn };
export function guestParts(turns: readonly GuestTurn[]): GuestPart[] {
  const out: GuestPart[] = [];
  for (const t of turns) {
    out.push({ at: t.at, part: "ask", turn: t });
    if (t.status !== "queued" && t.status !== "working" && t.status !== "held") out.push({ at: t.endedAt && t.endedAt > t.at ? t.endedAt : t.at, part: "answer", turn: t });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** How far the answers of a ticket's guests are loaded, and a new try. */
export type AnswersLoad = { got: boolean; err: boolean; retry: () => void };

/** The files a guest changed, as chips: the count, the first paths, "and N more". Null when it changed none. */
function FileChips({ t }: { t: GuestTurn }) {
  const chips = fileChips(t.files, t.moreFiles ?? 0);
  if (!chips.total) return null;
  return (
    <>
      <span className="guest-chip ok">Changed {chips.total} file{chips.total === 1 ? "" : "s"}</span>
      {chips.shown.map((f) => {
        const { dir, name } = pathParts(f.path);
        const text = <><span className="guest-chip-dir">{dir}</span><span className="guest-chip-name">{name}</span></>;
        return <span key={f.path} className="guest-chip" title={`${f.path} (${f.how})`}>{f.how === "deleted" ? <s>{text}</s> : text}</span>;
      })}
      {chips.more > 0 && <span className="guest-chip">and {chips.more} more</span>}
    </>
  );
}

/** One part of a guest turn. ticketAi: the ticket's own AI's name, for the line saying it gets the answer. */
export function GuestPartView({ p, ticketAi, load, held }: {
  p: GuestPart; ticketAi: string; load: AnswersLoad;
  /** A message that waits for a visitor's credit: send it now, or take it back. */
  held?: { now: (t: GuestTurn) => void; back: (t: GuestTurn) => void };
}) {
  const names = useOwnerName(), id = guestName(p.turn);
  const who = names.deleted?.(id) ?? names(id);
  const owner = useViewedOwner();
  const t = p.turn.kind === "teammate" ? { ...p.turn, teammate: who } : p.turn;
  const face = (size: number) => <GuestFace kind={t.kind} ai={t.ai} name={p.turn.teammate || p.turn.key} size={size} />;
  if (p.part === "ask") {
    const busy = t.status === "queued" || t.status === "working" || t.status === "held";
    return (
      <>
        <div className="me-wrap guest-ask">
          <div className="conv-msg user"><Markdown text={t.text} handles={t.kind === "teammate" ? [who] : []} /></div>
          <div className="me-meta">{t.kind === "teammate" ? <>To {authorName(names, id)}<DeletedMark who={id} /></> : "Earlier message"} · <time dateTime={t.at} title={fullTime(t.at)}>{timeAgo(t.at)}</time></div>
        </div>
        {busy && (
          <div className="chat-note guest-status" role="status">
            <span className="guest-status-face" aria-hidden>{face(22)}</span>
            <span className="guest-status-text">
              <span>{workingWords(t)}</span>
              {t.status === "working" && t.activity && <span className="guest-status-activity">{t.activity}</span>}
            </span>
            {t.status === "working" && <span className="guest-dot" aria-hidden />}
            {t.status === "held" && held && (
              <span className="dk-held">
                <button type="button" className="link-btn" onClick={() => held.now(t)}>Try now</button>
                <button type="button" className="link-btn" onClick={() => held.back(t)}>Take back</button>
              </span>
            )}
          </div>
        )}
      </>
    );
  }
  const notes = turnNotes(t, ticketAi);
  const note = noteLine(t, ticketAi);
  const model = modelOnly(t.modelLabel, t.ai);
  const changed = !!(t.files?.length || t.moreFiles);
  const state = answerState(t, load.got, load.err);
  // No answer here: one grey line with the guest's face says why (failed, cut, it ended silent, or its answer isn't
  // loaded), with the files it changed all the same and whether the ticket's AI hears of them.
  if (state !== "shown") {
    const words = state === "loading" ? `Loading ${who}'s answer…` : state === "failed" ? `${who}'s answer couldn't be loaded.` : notes.join(" ") || `${who} gave no answer.`;
    return (
      <>
        <div className="chat-note guest-status guest-fail" role={state === "none" ? undefined : "status"}>
          <span className="guest-status-face" aria-hidden>{face(22)}</span>
          <span className="guest-status-text">
            <span>{words}</span>
            {changed && <span className="guest-chips"><FileChips t={t} /></span>}
          </span>
          {state === "failed" && <button type="button" className="btn guest-retry" onClick={load.retry}>Try again</button>}
        </div>
        {note && <div className="chat-note guest-handover">{note}</div>}
      </>
    );
  }
  const at = t.endedAt ?? t.at;
  return (
    <>
      <Turn start avatar={<span className="turn-av guest-av" aria-hidden>{face(28)}</span>} name={<>{who}<DeletedMark who={id} /></>} className="guest-turn"
        sub={<>asked by {owner ?? "you"}{model ? ` · ${model}` : ""} · <time dateTime={at} title={fullTime(at)}>{clock(at)}</time></>}>
        <div className="guest-bubble">
          <Markdown text={t.answer ?? ""} />
          {(changed || t.plan) && (
            <div className="guest-chips">
              <FileChips t={t} />
              {t.plan && <span className="guest-chip plan" title={`${who} ran on ${owner ? `${owner}'s` : "your"} own ${aiName(t.ai)} plan`}>on {owner ? `${owner}'s` : "your"} plan</span>}
            </div>
          )}
          {notes.length > 0 && <div className="guest-notes">{notes.map((n) => <div key={n}>{n}</div>)}</div>}
        </div>
      </Turn>
      {note && <div className="chat-note guest-handover">{note}</div>}
    </>
  );
}
