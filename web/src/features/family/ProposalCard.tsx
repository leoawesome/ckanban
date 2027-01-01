import { useDeskName } from "../ticket/DeskName";
import { useLayoutEffect, useRef, useState } from "react";
import type { Proposal } from "../../lib/api";
import { KeyHint } from "../../components/KeyHint";
import { MOD } from "../../app/Shortcuts";
import { Markdown } from "../chat/Transcript";
import type { FollowUpPlace } from "../ticket/followUp";
import { proposalNote, startedTag, type ProposalState } from "./proposalState";

/**
 * A proposal on a plain ticket that already ran (Done, In review, or ran before): follow-up work, so the ticket keeps its
 * title and description (web/src/features/ticket/followUp.ts). state: how the note names the ticket ("Done", "In review", null: it ran).
 * place: where the work goes. created: what this card already made (a step opens in its main ticket).
 */
export interface FollowUp {
  state: string | null;
  place: FollowUpPlace;
  created?: { id: string; title: string };
  onCreate: (start: boolean) => Promise<void>;
  onOpen: (id: string) => void;
}

type Busy = "apply" | "start" | "undo" | "restore" | null;

/** The proposed description, clamped to 3 lines with "more", so the buttons stay on screen. */
function ProposalBody({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !open) setLong(el.scrollHeight > el.clientHeight + 1);
  });
  return (
    <>
      <div ref={ref} className={`proposal-body${open ? " open" : ""}`}><Markdown text={text} /></div>
      {(long || open) && <button className="link-btn proposal-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "less" : "more"}</button>}
    </>
  );
}

/**
 * Claude's proposed title/description. In Backlog and Planning the server already wrote it into the ticket ("Ticket
 * updated", with Undo here); otherwise, or when it was skipped (a hand edit, a family move), "Update ticket" writes it.
 * Start work moves the ticket to Ready (writing the text first when it isn't yet), shown in the In Progress column.
 * A plan that a newer one replaced folds to one line; once opened it stays open while the chat is.
 */
export function ProposalCard({ proposal, state, earlier, folded, onUpdate, onStart, starting, onUndo, onRestore, keyHint, followUp, family }: {
  proposal: Proposal;
  state: ProposalState;
  /** A newer card stands below: "Update ticket" is a plain button here. */
  earlier?: boolean;
  /** Shows as one line until "Show this one" (foldsEarlier in proposalState.ts). */
  folded?: boolean;
  /** "Update ticket": writes the card's text into the ticket. */
  onUpdate: () => Promise<void>;
  /** Set on the newest card when the ticket can start from here (Backlog/Planning, Claude idle). */
  onStart?: () => Promise<void>;
  /** Undo on the card that wrote the ticket. */
  onUndo?: () => Promise<void>;
  /** The ticket's start is on its way, also from another button. */
  starting?: boolean;
  /** Restore original on the newest card that wrote the ticket (or the one just undone), when an older card already
   *  wrote over the first text (only while Undo shows). */
  onRestore?: () => Promise<void>;
  /** The newest unwritten proposal: ⌘⇧Enter in the panel writes it (and starts work when it can). */
  keyHint?: boolean;
  /** Set on a plain ticket that already ran: the card offers follow-up work first (see FollowUp). */
  followUp?: FollowUp;
  /** What Update ticket does to the ticket's family (proposal.partOf), e.g. Moves it under “Outbound calls”. */
  family?: string;
}) {
  const [pressed, setBusy] = useState<Busy>(null);
  const busy = pressed ?? (starting ? "start" : null);
  const [shown, setShown] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  // The line and its button are gone: the keyboard goes along to the card.
  useLayoutEffect(() => { if (shown) card.current?.focus({ preventScroll: true }); }, [shown]);
  const line = !!folded && !shown;
  // Folding (or opening again) above what the user reads: Safari doesn't hold the place by itself, the other browsers do.
  const wasLine = useRef(line);
  const heightBefore = wasLine.current !== line ? card.current?.offsetHeight ?? 0 : 0;
  useLayoutEffect(() => {
    if (wasLine.current === line) return;
    wasLine.current = line;
    const el = card.current, log = el?.closest<HTMLElement>(".chat-log");
    if (!el || !log || !heightBefore || CSS.supports("overflow-anchor", "auto")) return;
    if (el.getBoundingClientRect().top < log.getBoundingClientRect().top) log.scrollTop += el.offsetHeight - heightBefore;
  });
  const run = (kind: NonNullable<Busy>, fn: () => Promise<void>) => async () => {
    setBusy(kind);
    try { await fn(); } finally { setBusy(null); }
  };
  const hint = keyHint ? `${MOD}⇧Enter` : null;
  const pending = state.kind === "pending";
  if (followUp && pending) return <FollowUpCard {...{ proposal, followUp, busy, run, onApply: onUpdate, keyHint, hint }} />;
  if (line) {
    return (
      <div ref={card} className="earlier-plan">
        <span className="earlier-plan-tag">Earlier plan.</span> A newer plan is below. <button className="link-btn" onClick={() => setShown(true)}>Show this one</button>
      </div>
    );
  }
  const done = state.kind !== "pending";
  const tag = state.kind === "started" ? startedTag(state.stage) : done ? "Ticket updated" : "Proposed ticket";
  return (
    <div ref={card} tabIndex={shown ? -1 : undefined} className={`proposal ticket-proposal ${done ? "applied" : ""}`}>
      <div className="proposal-head">
        <span className={done ? "badge ok" : "proposal-tag"}>{tag}</span>
      </div>
      {proposal.title && <div className="proposal-title">{proposal.title}</div>}
      {proposal.description && <ProposalBody text={proposal.description} />}
      {pending && family && <div className="proposal-family muted small">{family}</div>}
      <div className="proposal-actions">
        {state.kind !== "started" && onStart && (
          <button className="btn primary small" disabled={!!busy} title={hint ? `Start work (${hint})` : undefined} onClick={run("start", onStart)}>
            {busy === "start" ? "Starting…" : "Start work"}{keyHint && <KeyHint keys="⌘⇧↵" />}
          </button>
        )}
        {pending && (
          <button className={`btn small ${onStart || earlier ? "" : "primary"}`} disabled={!!busy} title={!onStart && hint ? `Update ticket (${hint})` : undefined}
            onClick={run("apply", onUpdate)}>
            {busy === "apply" ? "Updating…" : "Update ticket"}{!onStart && keyHint && <KeyHint keys="⌘⇧↵" />}
          </button>
        )}
        {state.kind === "written" && onUndo && (
          <button className="link-btn proposal-undo" disabled={!!busy} title="Puts back the title and description from before this card" onClick={run("undo", onUndo)}>
            {busy === "undo" ? "Undoing…" : "Undo"}
          </button>
        )}
        {(state.kind === "written" || (state.kind === "pending" && state.why === "undone")) && onRestore && (
          <button className="link-btn proposal-undo" disabled={!!busy} title="Puts back the title and description from before the first card" onClick={run("restore", onRestore)}>
            {busy === "restore" ? "Restoring…" : "Restore original"}
          </button>
        )}
        <span className="muted small">{proposalNote(state, !!onStart)}</span>
      </div>
    </div>
  );
}

/** A ticket proposed in a teammate's own chat, where there is no ticket yet: it says on which board it would be made. */
export function NewTicketCard({ proposal, teammate, boardName, made, onCreate, onOpen }: {
  proposal: Pick<Proposal, "title" | "description">;
  /** Who will do it, as "@pip"; none: the board's own choice. */
  teammate?: string;
  boardName: string;
  /** The ticket it became, and whether it was started. */
  made?: { title: string; started: boolean };
  onCreate: (start: boolean) => Promise<void>;
  onOpen: () => void;
}) {
  const [busy, setBusy] = useState<Busy>(null);
  const run = (start: boolean) => async () => {
    setBusy(start ? "start" : "apply");
    try { await onCreate(start); } finally { setBusy(null); }
  };
  return (
    <div className={`proposal ticket-proposal${made ? " applied" : ""}`}>
      <div className="proposal-head">{made ? <span className="badge ok">{made.started ? "Ticket created and started" : "Ticket in Backlog"}</span> : <span className="proposal-tag">Proposed ticket</span>}</div>
      <div className="proposal-title">{made?.title ?? proposal.title}</div>
      {proposal.description && <ProposalBody text={proposal.description} />}
      <div className="proposal-family muted small">Board: {boardName}{teammate && `. ${teammate} does it.`}</div>
      <div className="proposal-actions">
        {made ? <button type="button" className="btn small" onClick={onOpen}>Open ticket</button>
          : <>
            <button type="button" className="btn primary small" disabled={!!busy} onClick={run(true)}>{busy === "start" ? "Creating…" : "Create and start"}</button>
            <button type="button" className="btn small" disabled={!!busy} onClick={run(false)}>{busy === "apply" ? "Creating…" : "Put in Backlog"}</button>
          </>}
      </div>
    </div>
  );
}

/** What the card says follow-up work does, by where it goes. */
function followUpWords(f: FollowUp): { tag: string; note: string; start: string; done: string } {
  const was = f.state ? `This ticket is ${f.state}.` : "This ticket already ran.";
  const p = f.place;
  if (p.as === "step") {
    return {
      tag: "Proposed follow-up step", start: "Start follow-up", done: "Follow-up started",
      note: `${was} It keeps its title and description; the work runs as a step of “${p.main.title}” and reports there, so you follow it on that card.`,
    };
  }
  if (p.as === "main") {
    return {
      tag: "Proposed follow-up step", start: "Start follow-up", done: "Follow-up started",
      note: `${was} You keep talking here: the work runs as its first step, and from then on steps do the work while your teammate talks with you here.`,
    };
  }
  return { tag: "Proposed follow-up ticket", start: "Start follow-up", done: "Follow-up started", note: `${was} A new ticket next to this one keeps this one's title and description as they are.` };
}

function FollowUpCard({ proposal, followUp, busy, run, onApply, keyHint, hint }: {
  proposal: Proposal; followUp: FollowUp;
  busy: Busy; run: (kind: NonNullable<Busy>, fn: () => Promise<void>) => () => Promise<void>;
  onApply: () => Promise<void>; keyHint?: boolean; hint: string | null;
}) {
  const { who, Who } = useDeskName();
  const { created } = followUp;
  const w = followUpWords(followUp);
  const step = followUp.place.as !== "ticket";
  return (
    <div className={`proposal ticket-proposal ${created ? "applied" : ""}`}>
      <div className="proposal-head">
        <span className="proposal-tag">{w.tag}</span>
      </div>
      {proposal.title && <div className="proposal-title">{proposal.title}</div>}
      {proposal.description && <ProposalBody text={proposal.description} />}
      {created ? (
        <div className="proposal-actions">
          <span className="badge ok">{w.done}</span>
          <button className="link-btn ticket-link" onClick={() => followUp.onOpen(created.id)}>Open “{created.title}” →</button>
        </div>
      ) : (
        <>
          <div className="proposal-note">{w.note}{step && proposal.teammate && ` @${proposal.teammate} does it.`}</div>
          <div className="proposal-actions">
            <button className="btn primary small" disabled={!!busy}
              title={`${step ? `${Who} works on it on its own` : `Creates a new ticket next to this one and moves it to In Progress; ${who} works on its own`}${hint ? ` (${hint})` : ""}`}
              onClick={run("start", () => followUp.onCreate(true))}>
              {busy === "start" ? "Starting…" : w.start}{keyHint && <KeyHint keys="⌘⇧↵" />}
            </button>
            {!step && (
              <button className="btn small" disabled={!!busy} onClick={run("apply", () => followUp.onCreate(false))}>
                {busy === "apply" ? "Creating…" : "Create ticket"}
              </button>
            )}
            <button className="btn ghost small" disabled={!!busy} title="Replaces this ticket's title and description; you can undo right after"
              onClick={run("apply", onApply)}>
              Replace this ticket instead
            </button>
          </div>
        </>
      )}
    </div>
  );
}
