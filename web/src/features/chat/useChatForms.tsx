import { useEffect, useMemo, useRef, useState } from "react";
import { api, NotStarted, START_LIMIT_MS, type Level, type Proposal, type SessionEntry, type TeammateProposal, type Ticket } from "../../lib/api";
import { usePresets } from "../huddle/HuddleRoster";
import { followUpFor, followUpPlace, followUpState } from "../ticket/followUp";
import { parentLink } from "../family/family";
import { type FollowUp } from "../family/ProposalCard";
import { askClosed, canReopen, closedHere } from "../family/family";
import { formKey } from "../../lib/drafts";
import { type Pending } from "../../lib/pendingBubbles";
import { type FormState, formStates, isAnswersMessage } from "../ticket/questionForms";
import { canStartFromProposal } from "../../app/keynav";
import { toast } from "../../components/toast";
import { laterCounts } from "./chatMemo";
import { freshDefault, proposalPatch } from "../family/freshChat";
import { applySteps, familyBack } from "./applySteps";
import { once } from "../ticket/startOnce";
import { cardOffersStart, foldsEarlier, keyActsOnNewest, offersRestore, proposalState, startKeepsText } from "../family/proposalState";

/**
 * What the chat's newest proposal card offers the ticket panel. apply: ⌘⇧Enter writes it (and starts when it can).
 * offersStart: the card shows its own Start work (the phone turn bar hides its copy). start: the panel's Start work
 * starts through the card when the card only moves the ticket, so it keeps the card's oneSession and fresh-chat choice.
 */
export interface CardActions {
  apply: ((start: boolean) => Promise<void>) | null;
  offersStart: boolean;
  start: (() => Promise<void>) | null;
}

/** Chat's forms and proposal cards: answered state, Apply, teammate cards and follow-up work (moved from Chat.tsx). */
export function useChatForms({
  entries, onError, onOpenTicket, onPendingProposal, pending, running, slug, ticket, tickets,
}: {
  entries: SessionEntry[];
  onError: (m: string) => void;
  onOpenTicket: (id: string) => void;
  onPendingProposal: ((card: CardActions | null) => void) | undefined;
  pending: Pending[];
  running: boolean;
  slug: string;
  ticket: Ticket;
  tickets: Ticket[];
}) {
  // A reply still on its way to the session file counts too, so the form doesn't offer "Send answers" again.
  const replying = pending.some((p) => !p.steer);
  // Board updates (kind "board") never answer: a form they interrupt stays open, or is asked again below.
  // "N later messages" and "answered after" for every message in one pass (a long chat has thousands loaded).
  const counts = useMemo(() => laterCounts(entries), [entries]);
  const answeredAfter = (index: number) => replying || counts.lastAnswer > index;
  // Forms the user closed without answering (Skip), by uuid; the newest open one also when the ticket only
  // knows a close came after its last run (it closed by itself when they answered in its task's chat).
  const closedIds = useMemo(() => new Set(closedHere(ticket)), [ticket.closedForms, ticket.sessionId]);
  const closeLatest = !running && askClosed(ticket);
  // A typed message on its way closes the form as "Replied in chat instead", not "Answered".
  const firstPending = pending.find((p) => !p.steer);
  const formReply = !firstPending ? false : isAnswersMessage(firstPending.text) ? true : "typed" as const;
  const forms = useMemo(() => formStates(entries, formReply, closedIds, closeLatest), [entries, formReply, closedIds, closeLatest]);
  /** The message that answered form index: in the chat, or still on its way. */
  const answerOf = (index: number): string | undefined => {
    const f = formState(index);
    if (f.state !== "answered") return undefined;
    return f.by !== undefined ? entries[f.by]?.text : pending.find((p) => !p.steer)?.text;
  };
  /** Why the AI took form uuid back (close_question); undefined for any other close. */
  const closedWhy = (uuid: string) => { const c = ticket.closedForms?.[uuid]; return c?.by === "ai" ? c.why : undefined; };
  const closeForm = (uuid: string) => api.closeForm(slug, ticket.id, uuid).catch((err: Error) => onError(err.message));
  /** The user skipped form uuid (not closed another way): its picks stay saved. */
  const skippedForm = (uuid: string) => ticket.closedForms?.[uuid]?.by === "user";
  /** Brings the skipped form back; undefined once anything has moved on since, also a message still on its way. */
  const reopenForm = (uuid: string) => !running && !replying && canReopen(ticket, uuid)
    ? () => api.reopenForm(slug, ticket.id, uuid).catch((err: Error) => onError(err.message)) : undefined;
  const formState = (index: number): FormState => forms.get(index) ?? { state: "answered" };
  const replacedBy = (index: number) => { const f = formState(index); return f.state === "replaced" ? f : undefined; };
  /** Where an open form saves its progress: shared with the earlier forms it asks again. */
  const openKey = (index: number) => { const f = formState(index); return f.state === "open" ? f.key : undefined; };
  /** The form he answered with a typed message, when an open form asks again after it: where its picks are, and its questions. */
  const earlierForm = (index: number) => {
    const f = formState(index);
    return f.state === "open" && f.from ? { key: formKey(slug, ticket.id, f.from.key), questions: entries[f.from.at].questions! } : undefined;
  };
  /** The ticket says what the card says (the title aside: appliedText). */
  const isAppliedText = (p: Proposal) =>
    (!p.description || p.description.trim() === ticket.body.trim()) &&
    (p.partOf === undefined || (parentLink(ticket)?.id ?? null) === p.partOf);
  const isApplied = (p: Proposal) => (!p.title || p.title === ticket.title) && isAppliedText(p);
  /** What Update ticket does to the ticket's family, for the card; undefined when the proposal leaves it as it is. */
  const familyNote = (p: Proposal) => {
    if (p.partOf === undefined || (parentLink(ticket)?.id ?? null) === p.partOf) return undefined;
    if (p.partOf === null) return "Update ticket also takes this ticket out of the work it is part of, so it is no longer one of its tasks.";
    const to = tickets.find((t) => t.id === p.partOf);
    return to ? `Update ticket also moves this ticket under “${to.title}”.` : undefined;
  };

  // A questions form still waits for answers: the message box offers a note instead of a second way to answer.
  const formWaiting = [...forms.values()].some((f) => f.state === "open");

  // Proposals started from their card here, so the card says the ticket moved on.
  const [startedProposals, setStartedProposals] = useState<ReadonlySet<string>>(new Set());
  // An already-planned main ticket's card offers Start work too: moving it to Ready is the go-ahead for its plan
  // (Update ticket never starts anything).
  const canStart = canStartFromProposal({ status: ticket.status, working: ticket.status === "in_progress" || running });
  // The planning chat's size decides whether the work starts in a fresh chat, as the server does without a choice
  // (freshChat.ts); the card no longer asks.
  const fresh = freshDefault(ticket);
  /**
   * Start work on a card (start: the card's uuid) or "Update ticket". Start moves the ticket to Ready; when the card
   * hadn't written the ticket yet it first writes it through the card route's "auto" write, which skips the text when the
   * user changed the description or title since the last card (so their text stays) and keeps what was there for Undo.
   * Update ticket writes through the card route too, whatever changed (the user's own choice).
   */
  const applyProposal = (p: Proposal, opts: { uuid: string; start?: boolean }) =>
    opts.start ? once(slug, ticket.id, "start", () => writeProposal(p, opts)) : writeProposal(p, opts);
  const writeProposal = async (p: Proposal, opts: { uuid: string; start?: boolean }) => {
    const limit = opts.start ? START_LIMIT_MS : undefined;
    try {
      // The family move first. Not now in the start box (a huddle on the ticket), or any error after it, changes nothing:
      // the text write is taken back and the family link from before goes back (familyBack).
      const moved = familyNote(p) ? { move: () => api.setPartOf(slug, ticket.id, p.partOf!, limit), moveBack: () => api.setPartOf(slug, ticket.id, familyBack(ticket), limit) } : {};
      const st = stateOf(opts.uuid, p);
      const keepText = startKeepsText(st);
      const proposal = { title: p.title, description: p.description };
      const done = await applySteps({
        ...(opts.start && keepText ? {} : moved),
        ...(opts.start && !keepText ? {
          write: async () => {
            const t = await api.proposalCard(slug, ticket.id, opts.uuid, { action: "auto", proposal }, limit);
            // Its own write only (`prev`): an earlier write by the card itself stays, also with a stale chat.
            return t.cardWrite?.uuid === opts.uuid && t.cardWrite.prev !== undefined;
          },
          unwrite: () => api.proposalCard(slug, ticket.id, opts.uuid, { action: "unwrite" }, limit),
        } : {}),
        update: () => opts.start
          ? api.updateTicket(slug, ticket.id, proposalPatch({ oneSession: p.oneSession }, { fresh: fresh.on, saw: ticket.status }), undefined, limit)
          : api.proposalCard(slug, ticket.id, opts.uuid, { action: "write", proposal }),
        isCancel: (e) => e instanceof NotStarted,
      });
      if (done === "cancelled") return;
      if (opts.start) setStartedProposals((s) => new Set(s).add(opts.uuid));
    } catch (err: any) {
      onError(err.message);
    }
  };
  /** Undo shows only while the ticket is still being shaped (the server refuses it later too). */
  const canUndo = ticket.status === "backlog" || ticket.status === "planning";
  /** Undo on the card that wrote the ticket: the title and description from before it, exactly (the server checks). */
  const undoProposal = (uuid: string) => api.proposalCard(slug, ticket.id, uuid, { action: "undo" }).then(() => {}, (err: Error) => onError(err.message));
  /** Restore original on the newest written card, or the card just undone: the text from before the first card. */
  const restoreOf = (uuid: string) => canUndo && offersRestore(uuid, ticket.cardWrite, ticket)
    ? () => api.proposalCard(slug, ticket.id, uuid, { action: "restore" }).then(() => {}, (err: Error) => onError(err.message))
    : undefined;
  const newestUuid = entries.findLast((e) => e.proposal)?.uuid;
  /** What a card shows (proposalState.ts). */
  const stateOf = (uuid: string, p: Proposal) =>
    proposalState({ uuid, applied: isApplied(p), appliedText: isAppliedText(p), started: startedProposals.has(uuid), family: !!familyNote(p), cardWrite: ticket.cardWrite,
      status: ticket.status, newest: uuid === newestUuid });

  /** The card of an earlier plan, with a newer one below: whether it shows as one line. */
  const foldedPlan = (uuid: string, p: Proposal) => foldsEarlier({ state: stateOf(uuid, p), newest: uuid === newestUuid,
    followUp: !!followUpOf(p), saysText: !!p.description && p.description.trim() === ticket.body.trim() });

  // Teammate cards: the board's teammates tell a new one from a change; reloaded after each save.
  const [presetsVersion, setPresetsVersion] = useState(0);
  const presets = usePresets(slug, presetsVersion);
  const saveTeammate = async (uuid: string, p: TeammateProposal, scope: Level) => {
    try {
      const { why: _w, ...fields } = p;
      const saved = await api.saveHuddlePreset(slug, fields, scope);
      await api.answerTeammateCard(slug, ticket.id, uuid, { state: "saved", name: saved.name, scope });
      setPresetsVersion((n) => n + 1);
    } catch (err: any) {
      onError(err.message);
    }
  };
  const dismissTeammate = (uuid: string) => api.answerTeammateCard(slug, ticket.id, uuid, { state: "dismissed" }).then(() => {}, (err) => onError(err.message));

  // A plain ticket that already ran: proposals are follow-up work (a step of its feature, or its first step as it becomes
  // a main ticket), so this one keeps its title and description and the user keeps talking here.
  const onState = followUpState(ticket);
  const place = onState === undefined ? null : followUpPlace(tickets, ticket.id);
  const startFollowUp = async (p: Proposal, start: boolean) => {
    try {
      const f = await api.followUpWork(slug, ticket.id, { title: p.title, body: p.description, start, ...(p.teammate ? { teammate: p.teammate } : {}) });
      const runner = place?.as === "step" ? tickets.find((t) => t.id === place.manager) : place?.as === "main" ? ticket : undefined;
      const where = runner?.plan?.state === "paused" ? "Step added; it waits until you press Resume on the Tasks tab"
        : place?.as === "step" ? "Step started; follow it on the feature's card"
        : place?.as === "main" ? "Step started; you keep talking here"
        : start ? "Follow-up ticket created and queued" : "Ticket created in Backlog";
      toast(where, { tone: "ok", ...(place?.as === "ticket" ? { action: { label: "Open", run: () => onOpenTicket(f.id) } } : {}) });
    } catch (err: any) {
      // Not now in the start box: a quiet cancel.
      if (!(err instanceof NotStarted)) onError(err.message);
    }
  };
  const followUpOf = (p: Proposal): FollowUp | undefined => {
    const created = followUpFor(tickets, ticket.id, p.title);
    // A card that already started its work keeps saying so, also after it made this ticket a main ticket (its Apply
    // would otherwise overwrite the new main ticket's title and description).
    const at = place ?? (created ? followUpPlace(tickets, ticket.id) : null);
    if (!at || (onState === undefined && !created)) return undefined;
    return { state: onState ?? null, place: at, created, onCreate: (start) => startFollowUp(p, start), onOpen: onOpenTicket };
  };

  // Start work shows on the newest card only (older ones keep Update ticket), and ⌘⇧Enter acts on the newest card only:
  // when it is unwritten, or written and the ticket can start (its start keeps the card's oneSession). An older card
  // never rewrites the ticket from the keyboard.
  const newest = entries.findLast((e) => e.proposal);
  const newestProposal = newest?.uuid;
  const newestState = newest?.proposal ? stateOf(newest.uuid, newest.proposal) : undefined;
  const pendingProposal = newest?.proposal && !followUpFor(tickets, ticket.id, newest.proposal.title)
    && keyActsOnNewest(newestState, canStart) ? newest : undefined;
  // The newest card shows its own Start work (Chat.tsx: onStart on the newest card, not once it started, not a follow-up card).
  const offersStart = !!newest?.proposal && cardOffersStart(newestState, canStart, !!followUpOf(newest.proposal));
  // Its Start only moves the ticket here (the text is in, or the user's text stays): the panel's Start does the same.
  const startKeeps = offersStart && startKeepsText(newestState!);
  const applyPendingRef = useRef((_start: boolean) => Promise.resolve());
  applyPendingRef.current = (start) => (!pendingProposal?.proposal ? Promise.resolve()
    // ⌘⇧Enter on a follow-up card: start that work.
    : place ? startFollowUp(pendingProposal.proposal, true)
    : applyProposal(pendingProposal.proposal, { uuid: pendingProposal.uuid, start: start && canStart }));
  const startNewestRef = useRef(() => Promise.resolve());
  startNewestRef.current = () => (newest?.proposal ? applyProposal(newest.proposal, { uuid: newest.uuid, start: true }) : Promise.resolve());
  useEffect(() => {
    onPendingProposal?.(pendingProposal || offersStart ? {
      apply: pendingProposal ? (start) => applyPendingRef.current(start) : null,
      offersStart,
      start: startKeeps ? () => startNewestRef.current() : null,
    } : null);
  }, [pendingProposal?.uuid, offersStart, startKeeps]);
  useEffect(() => () => onPendingProposal?.(null), []);
  return { answerOf, answeredAfter, applyProposal, canStart, closeForm, closedWhy, counts, dismissTeammate, earlierForm, familyNote, foldedPlan, followUpOf, formState, formWaiting, forms, isApplied, openKey, pendingProposal, newestProposal, presets, reopenForm, replacedBy, restoreOf, skippedForm, saveTeammate, setPresetsVersion, stateOf, undoProposal, canUndo };
}
