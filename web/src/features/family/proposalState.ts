/**
 * What a proposal card on a ticket shows (kept DOM-free for tests). In Backlog and Planning the server writes the
 * card's text into the ticket when it arrives (rust/board/crates/data/src/tickets/proposal_write.rs) and keeps what it wrote in
 * `cardWrite`; this reads that back for the card.
 */

/** The parts of `Ticket.cardWrite` this needs (structural, so the test doesn't load the API client). */
export interface CardWrite {
  uuid?: string; before?: unknown; original?: { title?: string; body?: string }; keptTitle?: boolean; undone?: string; restored?: boolean;
  skipped?: { uuid: string; why: string }; same?: string;
}

/** queued: waits for a slot (also right after the click); working: In Progress; review / done: the run ended. */
export type StartedStage = "queued" | "working" | "review" | "done";

export type ProposalState =
  /** Started: moved to Ready from this card in this session, or the newest card whose text the ticket ran with (it left
   *  Planning). stage: where the work is now, for the card's words. */
  | { kind: "started"; stage: StartedStage }
  /** This card wrote the ticket and it still says so: "Ticket updated", with Undo. keptTitle: all but the title,
   *  which the user renamed. */
  | { kind: "written"; keptTitle?: true }
  /** The ticket already says this (an older card, or written before this board kept track). */
  | { kind: "applied" }
  /** Not written: "Update ticket". why: the ticket was edited by hand before it arrived, or after it found the ticket
   *  already saying it (edited), or after it wrote (changed), the card moves the ticket in its family, the user undid it
   *  or brought back the original text (restored). */
  | { kind: "pending"; why: "edited" | "changed" | "family" | "undone" | "restored" | null };

/**
 * applied: the ticket says what the card says. appliedText: the same, the title aside (a card that kept the user's own
 * title still counts as written).
 */
export function proposalState(c: {
  uuid: string; applied: boolean; appliedText?: boolean; started: boolean; family: boolean; cardWrite?: CardWrite | null;
  /** The ticket's status and whether this is the chat's newest card: a ticket past Planning ran with the newest card's
   *  text when that card's Start would only have moved it, so the card keeps saying it started after a reload or the run. */
  status?: string; newest?: boolean;
}): ProposalState {
  const stage = stageOf(c.status);
  if (c.started) return { kind: "started", stage };
  const s = shapingState(c);
  if (c.newest && c.status !== undefined && c.status !== "backlog" && c.status !== "planning" && startKeepsText(s)) return { kind: "started", stage };
  return s;
}
function stageOf(status: string | undefined): StartedStage {
  return status === "in_progress" ? "working" : status === "review" ? "review" : status === "done" ? "done" : "queued";
}
function shapingState(c: { uuid: string; applied: boolean; appliedText?: boolean; family: boolean; cardWrite?: CardWrite | null }): ProposalState {
  const w = c.cardWrite;
  const wrote = w?.uuid === c.uuid && !!w.before;
  if (c.applied) return wrote ? { kind: "written" } : { kind: "applied" };
  if (wrote && w?.keptTitle && c.appliedText) return { kind: "written", keptTitle: true };
  // A hand edit wins over a family move: Start work must never put the card's text over it.
  const why = w?.undone === c.uuid ? (w.restored ? "restored" : "undone")
    : wrote ? "changed"
    : w?.skipped?.uuid === c.uuid || w?.same === c.uuid ? "edited"
    : c.family ? "family" : null;
  return { kind: "pending", why };
}

/**
 * Restore original (the text from before the first card) shows on the newest written card when its Undo wouldn't bring
 * that back (an older card wrote over it), and on the card the user just undid when the ticket doesn't say it now.
 */
export function offersRestore(uuid: string, w: CardWrite | null | undefined, now: { title: string; body: string }): boolean {
  if (!w || !isText(w.original)) return false;
  const differs = (a: { title?: string; body?: string }) =>
    a.title !== w.original!.title || a.body !== w.original!.body;
  if (w.uuid === uuid && isText(w.before)) return differs(w.before);
  return w.undone === uuid && !w.restored && differs(now);
}
function isText(v: unknown): v is { title?: string; body?: string } {
  return !!v && typeof v === "object";
}

/** The started card's badge, by where the work is now. */
export function startedTag(stage: StartedStage): string {
  return stage === "review" ? "Moved to Need me" : stage === "done" ? "Done" : "Moved to In Progress";
}

/** The muted line next to the buttons, in plain words. */
export function proposalNote(s: ProposalState, canStart: boolean): string {
  switch (s.kind) {
    case "started":
      return s.stage === "working" ? "Your teammate is working on it."
        : s.stage === "review" ? "Your teammate finished. Check the result, then mark it done."
        : s.stage === "done" ? "The work is done."
        : "Your teammate starts when a slot is free.";
    case "written": {
      const kept = s.keptTitle ? "Kept your own title. " : "";
      return kept + (canStart ? "Keep talking to change it, or start when ready." : "Keep talking to change it.");
    }
    case "applied": return "You can still edit it in the details.";
    case "pending":
      if (s.why === "edited") return "Not written yet because you changed the ticket yourself. Start work keeps your text.";
      if (s.why === "changed") return "The ticket changed after this card wrote it. Start work keeps the ticket as it is now.";
      if (s.why === "family") return "Not written yet because it also moves this ticket.";
      if (s.why === "undone") return "You undid this change. Start work keeps the text as it is now.";
      if (s.why === "restored") return "You brought back the original text. Start work keeps it.";
      return "Update ticket replaces the title and description.";
  }
}

/**
 * Start work only moves the ticket (keeps its text) when the card already wrote it, or the user edited, undid or
 * restored it since. Otherwise it writes the card first, through the server's check (never over a hand edit).
 */
export function startKeepsText(s: ProposalState): boolean {
  return s.kind === "written" || s.kind === "applied" || (s.kind === "pending" && (s.why === "edited" || s.why === "changed" || s.why === "undone" || s.why === "restored"));
}

/**
 * An earlier plan shows as one line once a newer card stands below it. Not when the ticket still says its description
 * (saysText: the newer card changed only the title or the family, so this text is still the plan), and not a follow-up card.
 */
export function foldsEarlier(c: { state: ProposalState; newest: boolean; followUp: boolean; saysText: boolean }): boolean {
  return c.state.kind === "pending" && !c.newest && !c.followUp && !c.saysText;
}

/** ⌘⇧Enter acts on the newest card only: when it is unwritten, or written and the ticket can start. */
export function keyActsOnNewest(s: ProposalState | undefined, canStart: boolean): boolean {
  return s?.kind === "pending" || (s?.kind === "written" && canStart);
}

/**
 * The newest card shows its own Start work (Chat.tsx sets onStart on the newest card when the ticket can start): not once
 * it started, and not on a follow-up card (a ticket that already ran offers Start follow-up instead).
 */
export function cardOffersStart(s: ProposalState | undefined, canStart: boolean, followUp: boolean): boolean {
  return !!s && canStart && s.kind !== "started" && !(s.kind === "pending" && followUp);
}
