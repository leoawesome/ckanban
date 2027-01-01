// The form and cards of a reply: the ticket chat's own, pressed through the chat (lib/pageCard.ts). Each names its board,
// for the chat is about all of them (contracts/api.md, "Forms and cards").
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { DeleteCard } from "../../components/DeleteCard";
import { toast } from "../../components/toast";
import { api, subscribe, type Huddle, type PageCard, type Ticket } from "../../lib/api";
import { browserStore, forget, formKey } from "../../lib/drafts";
import { cardOwnId, pressPageCard, type Press } from "../../lib/pageCard";
import { refused } from "../../lib/refused";
import { BranchCard } from "../board/BranchCard";
import { SnippetOfferCard } from "../chat/SnippetOfferCard";
import { SEND_LIMIT_MS } from "../chat/SendRecovery";
import { ConnectBox } from "../connections/ConnectBox";
import { KeysBox } from "../connections/KeysBox";
import { NewTicketCard } from "../family/ProposalCard";
import { HuddleCard } from "../huddle/HuddleCard";
import { usePresets } from "../huddle/HuddleRoster";
import { AutomationCard } from "../schedules/AutomationCard";
import { ScheduleDeleteCard } from "../schedules/ScheduleDeleteCard";
import { SquadCardView, SquadSavedView, useSquadSave } from "../team/SquadCard";
import { TeammateCard } from "../team/TeammateCard";
import type { TeamRequest } from "../team/Team";
import { deskWho } from "../ticket/deskView";
import { QuestionsForm } from "../ticket/QuestionsForm";
import type { TicketToOpen } from "./place";
import { useQuestionList } from "./useQuestions";

/** Opens what a card made: the Team page, or Automations (`loopId`), on the card's own board. */
export type OpenPage = (board: string, to: TeamRequest | { loopId: string }) => void;
export const OpenPageContext = createContext<OpenPage | undefined>(undefined);

export interface CardUse {
  /** The board the chats are kept on, and whose chat it is. */
  home: string;
  bot: string;
  onOpenTicket: (t: TicketToOpen) => void;
  /** Something was pressed: the chat is read again. */
  onPressed: () => void;
  /** The newest key box and connect box in the chat: an older open one is replaced by it. */
  newest: { keys?: string; connect?: string };
}

const fail = (m: string) => { toast(m, { tone: "error" }); };
const why = (e: unknown) => fail(e instanceof Error ? e.message : String(e));

/** The board a card is for, where the card doesn't say it itself as in a ticket, whose chat is on one board. */
const boardOf = (c: PageCard) => (c.branch ?? c.teammate ?? c.squad ?? c.automation ?? c.huddle ?? c.deletion ?? c.scheduleDeletion ?? c.connect)?.boardName;

export function ReplyCard(p: { c: PageCard; at: string; use: CardUse }) {
  const board = boardOf(p.c);
  return <>{board && <div className="muted small">Board: {board}</div>}<Card {...p} /></>;
}

function Card({ c, at, use }: { c: PageCard; at: string; use: CardUse }) {
  const { bot, onPressed } = use;
  const ref = { chat: bot, id: c.uuid };
  const press: Press = async (make, done) => {
    try { return await pressPageCard(ref, make, done); } finally { onPressed(); }
  };
  const openPage = useContext(OpenPageContext);
  const done = c.done;
  const put = async (p: Promise<unknown>) => { try { await p; } finally { onPressed(); } };
  const keep = () => press(async () => {}, () => ({ state: "dismissed" }));
  if (c.questions) return <Form c={c} use={use} />;
  if (c.proposal) {
    const { board, boardName, title, description, teammate, teammateName } = c.proposal;
    return <NewTicketCard proposal={{ title, description }} teammate={teammateName} boardName={boardName} made={done?.ticketId ? { title: done.title ?? title, started: done.state === "created" } : undefined}
      onOpen={() => use.onOpenTicket({ board, id: done!.ticketId! })}
      onCreate={(start) => press(
        // The card's own id: the same press again finds the ticket it made.
        () => api.createTicket(board, { title, body: description, status: start ? "ready" : "backlog", mode: "auto", requestId: cardOwnId(c.uuid), ...(teammate ? { teammate } : {}) }),
        // As the ticket says: a repeat with the other button gets the one the first press made.
        (t) => ({ state: t.status === "backlog" ? "backlog" : "created", board, ticketId: t.id })).then(() => {}, why)} />;
  }
  if (c.branch) {
    const { board, ticketId, title, reason } = c.branch;
    return <BranchCard of={title} reason={reason} here={false} running={false} branch={done?.ticketId ? { id: done.ticketId, title: done.title ?? title } : undefined}
      onOpen={(id) => use.onOpenTicket({ board, id })}
      onBranch={() => press(() => api.branchTicket(board, ticketId, cardOwnId(c.uuid)), (r) => ({ state: "copied", board, ticketId: r.ticket.id }))
        .then((r) => { if (r.warning) fail(r.warning); }, why)} />;
  }
  if (c.teammate) return <Teammate c={c} bot={bot} press={press} openPage={openPage} keep={keep} />;
  if (c.squad) return <Squad c={c} bot={bot} openPage={openPage} keep={keep} onPressed={onPressed} />;
  if (c.automation) {
    return <AutomationCard slug={c.automation.board} uuid={c.uuid} proposal={c.automation} saved={done?.loopId ? { loopId: done.loopId } : undefined} press={press}
      onOpenAutomations={openPage && ((loopId) => openPage(c.automation!.board, { loopId }))} onError={fail} />;
  }
  if (c.huddle) return <Meeting c={c} at={at} press={press} use={use} />;
  if (c.deletion) return <Deletion c={c} use={use} />;
  if (c.scheduleDeletion) {
    const { board, id, reason } = c.scheduleDeletion;
    return <ScheduleDeleteCard slug={board} uuid={c.uuid} scheduleId={id} reason={reason} onError={fail}
      answered={done && { state: done.state === "deleted" ? "deleted" : "kept", name: done.name, at: done.at ?? "" }}
      onAnswer={(state, name) => (state === "kept" ? press(async () => {}, () => ({ state: "dismissed", name })) : press(() => api.deleteSchedule(board, id), () => ({ state: "deleted", name, ids: [id] })))} />;
  }
  if (c.snippet) {
    return <SnippetOfferCard offer={{ state: done ? (done.state === "saved" ? "saved" : "dismissed") : "open", name: done?.name ?? c.snippet.name, text: c.snippet.text }} onError={fail}
      onAnswer={(state, name) => (state === "dismissed" ? keep() : press(() => api.createSnippet({ name, text: c.snippet!.text, scope: "global" }), (s) => ({ state: "saved", name: s.name })))} />;
  }
  if (c.keys) {
    return <KeysBox slug={c.keys.board} boardName={c.keys.boardName} uuid={c.uuid} ask={c.keys} old={use.newest.keys !== c.uuid} onError={fail}
      answered={done && { saved: done.saved ?? [], self: done.self, at: done.at }} onAnswer={(a) => put(api.answerPageKeys(ref, a))} />;
  }
  if (c.connect) {
    return <ConnectBox slug={c.connect.board} uuid={c.uuid} ask={c.connect} old={use.newest.connect !== c.uuid} onError={fail}
      answered={done && { state: done.state as "connected" | "skipped" | "carried", at: done.at }} onAnswer={(s) => put(api.answerPageConnect(ref, s))} />;
  }
  return null;
}

/** Several questions at once. What the user picked stays in this browser until the answers went in, as a ticket's does. */
function Form({ c, use }: { c: PageCard; use: CardUse }) {
  const { done, ask } = c, questions = useQuestionList();
  const key = formKey(use.home, `home${use.bot}`, c.uuid);
  /** The last try: the same answers again are the same message, which the board takes once. */
  const last = useRef<{ text: string; requestId: string } | null>(null);
  const after = () => { use.onPressed(); questions.reload(); };
  const press = async (what: "dismiss" | "reopen", id: string) => {
    try { await api.pressQuestion(id, what); } catch (e) { why(e); } finally { after(); }
  };
  const submit = async (text: string) => {
    if (!ask) return;
    if (last.current?.text !== text) last.current = { text, requestId: crypto.randomUUID() };
    try {
      await api.answerQuestion(ask.id, { text, typed: false, rev: ask.rev, requestId: last.current.requestId }, AbortSignal.timeout(SEND_LIMIT_MS));
      forget(browserStore(), key);
    } catch (e) {
      const no = refused(e as { status?: number; body?: unknown });
      if (no) last.current = null;
      fail(no ? (e as Error).message : "This may not have been sent. You can send it again: it won't go in twice.");
    } finally {
      after();
    }
  };
  return (
    <QuestionsForm questions={c.questions!} quiet storageKey={key} disabled={!ask || ask.sending} answered={done?.state === "answered"} answer={done?.text}
      replaced={done?.state === "replaced" ? { same: false } : undefined} replied={done?.state === "replied"}
      closed={done?.state === "dismissed" || done?.state === "closed"} skipped={done?.state === "dismissed"} why={done?.state === "closed" ? done.why : undefined}
      onReopen={c.reopen ? () => press("reopen", c.reopen!) : undefined} onSubmit={submit} onClose={ask && (() => press("dismiss", ask.id))} />
  );
}

type Keep = () => Promise<unknown>;

function Teammate({ c, bot, press, openPage, keep }: { c: PageCard; bot: string; press: Press; openPage?: OpenPage; keep: Keep }) {
  const { board, boardName: _n, ...proposal } = c.teammate!;
  const presets = usePresets(board);
  const { done } = c;
  return <TeammateCard slug={board} proposal={proposal} presets={presets} answered={done && { state: done.state === "saved" ? "saved" : "dismissed", name: done.name, scope: done.scope, at: done.at ?? "" }}
    onSave={(scope) => {
      const { why: _w, ...fields } = proposal;
      return press(() => api.saveHuddlePreset(board, fields, scope), (p) => ({ state: "saved", name: p.name, scope, board })).then(() => {}, why);
    }}
    onEdit={openPage && ((scope, draft, isNew) => openPage(board, { action: "edit", draft, isNew, scope, card: { chat: bot, id: c.uuid } }))}
    onDismiss={() => keep().then(() => {}, why)} onOpenTeam={openPage && ((name) => openPage(board, { action: "open", name }))} />;
}

function Squad({ c, bot, openPage, keep, onPressed }: { c: PageCard; bot: string; openPage?: OpenPage; keep: Keep; onPressed: () => void }) {
  const { board, boardName: _n, ...proposal } = c.squad!;
  const presets = usePresets(board);
  const card = { chat: bot, id: c.uuid };
  const { busy, save, confirm } = useSquadSave(board, card, onPressed, fail);
  const [closing, setClosing] = useState(false);
  const { done } = c;
  if (done?.state === "saved") return <SquadSavedView label={done.name ?? proposal.squad.label} scope={done.scope} onOpenTeam={openPage && (() => openPage(board, { action: "squads" }))} />;
  return <>
    <SquadCardView proposal={proposal} presets={presets} kicker="Proposed squad" busy={busy || closing} dismissed={!!done} onSave={(scope) => void save(proposal.squad, scope)}
      onEdit={openPage && (() => openPage(board, { action: "squad", draft: proposal.squad, card }))}
      onDismiss={() => { setClosing(true); void keep().catch(why).finally(() => setClosing(false)); }} />
    {confirm}
  </>;
}

/** A ticket's meeting needs the ticket it is held on: who sits there, and whether one is open now. */
function Meeting({ c, at, press, use }: { c: PageCard; at: string; press: Press; use: CardUse }) {
  const { board, ticketId, title, boardName: _n, ...h } = c.huddle!;
  const [got, setGot] = useState<{ ticket: Ticket; huddle: Huddle | null } | "gone" | null>(null);
  const load = useCallback(() => {
    Promise.all([api.ticket(board, ticketId), api.huddles(board, ticketId)])
      .then(([ticket, all]) => setGot({ ticket, huddle: [...all].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1) ?? null }), () => setGot((g) => g ?? "gone"));
  }, [board, ticketId]);
  useEffect(() => {
    load();
    return subscribe((e) => { if (e.type === "ticket.updated" && e.profile === board && e.ticket.id === ticketId) load(); });
  }, [load, c.done?.state]);
  const open = () => use.onOpenTicket({ board, id: ticketId });
  if (got === "gone") return <div className="proposal done"><span className="proposal-tag">Proposed review</span><div className="proposal-title">{title}</div><div className="muted small">This ticket isn't on the board any more.</div></div>;
  if (!got) return <div className="muted small" role="status"><span className="spinner" /> Loading the proposed meeting…</div>;
  return <>
    <div className="muted small">For “{got.ticket.title}”</div>
    {/* Who else could be invited from another ticket is offered on the ticket itself: here the board's list isn't loaded. */}
    <HuddleCard owner={deskWho(got.ticket, "")} slug={board} ticket={got.ticket} tickets={NO_TICKETS} uuid={c.uuid} at={at} {...h} huddle={got.huddle} press={press} onOpen={open} onError={fail} />
  </>;
}
const NO_TICKETS: Ticket[] = [];

function Deletion({ c, use }: { c: PageCard; use: CardUse }) {
  const { board, ids, reason, cancelJobs } = c.deletion!;
  const [tickets, setTickets] = useState<Ticket[] | null>(null);
  const [failed, setFailed] = useState(false);
  const { done } = c, many = ids.join(" ");
  const load = useCallback(() => { setFailed(false); api.ticketsByIds(board, ids).then((p) => setTickets(p.tickets), () => setFailed(true)); }, [board, many]);
  useEffect(load, [load]);
  const taken = useRef<number | null>(null);
  const ref = { chat: use.bot, id: c.uuid };
  if (failed) return <div className="proposal delete-card"><span className="small" role="alert">Couldn't load the tickets to delete.</span><div className="proposal-actions"><button type="button" className="btn small" onClick={load}>Try again</button></div></div>;
  if (!tickets) return <div className="muted small" role="status"><span className="spinner" /> Loading the tickets…</div>;
  return <DeleteCard slug={board} tickets={tickets} uuid={c.uuid} ids={ids} reason={reason} cancelJobs={cancelJobs} onError={fail}
    outside={{
      result: !done ? null : done.state === "deleted" ? done.name ?? "Deleted." : "Kept.",
      keep: () => pressPageCard(ref, async () => {}, () => ({ state: "dismissed" })).finally(use.onPressed),
      begin: async () => { taken.current = (await api.takePageCard(ref)).taken; },
      end: async (gone, summary) => {
        const t = taken.current ?? undefined;
        try {
          if (gone.length) await api.endPageCard(ref, { state: "deleted", ids: gone, name: summary, taken: t });
          else if (t !== undefined) await api.freePageCard(ref, t);
        } finally { use.onPressed(); }
      },
    }} />;
}
