import { useDeskName } from "./DeskName";
import { useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { toast } from "../../components/toast";
import { checksQuietLine, checksStateOf, failingChipText, failingLine, triedOutNote, type ChecksState } from "./prText";

/**
 * "Fix it" (the PR box) or "Try again" (card and red bar, after the board's own tries): sends the PR's failing checks and the end of their logs to the ticket's Claude (`pr/send-failures`), which
 * starts a run. Used on the board card, the ticket's red bar and the PR box. `stop`: on a card, so the tap doesn't
 * open the ticket or start a drag.
 */
export function FixItButton({ slug, ticketId, onError, small, stop, label = "Fix it" }: {
  slug: string; ticketId: string; onError: (msg: string) => void; small?: boolean; stop?: boolean; label?: string;
}) {
  const { who } = useDeskName();
  const [sending, setSending] = useState(false);
  const send = async (e: React.MouseEvent) => {
    if (stop) e.stopPropagation();
    setSending(true);
    try {
      await api.prSendFailures(slug, ticketId);
      toast(`Sent the failed checks to ${who}.`);
    } catch (err: any) {
      onError(err.message);
    } finally {
      setSending(false);
    }
  };
  return (
    <button type="button" className={`btn primary${small ? " small" : ""} fix-it`} onClick={send} disabled={sending}
      onPointerDown={stop ? (e) => e.stopPropagation() : undefined} onKeyDown={stop ? (e) => e.stopPropagation() : undefined}
      title={`Send the failed checks and their logs to ${who} to fix`}>
      {sending ? "Sending…" : label}
    </button>
  );
}

/** "1 check failed. Claude is fixing it (try 1 of 2).": a muted line with a pulsing dot, no button. */
function QuietLine({ state, className }: { state: ChecksState; className: string }) {
  return (
    <div className={`checks-quiet ${className}`} role="status" title={failingLine(state.f)}>
      <span className="live-dot" aria-hidden />
      <span>{checksQuietLine(state)}</span>
    </div>
  );
}

/**
 * The board card's row for a PR with failed checks: the quiet line while Claude works on them, and the red chip with
 * Try again only once the board's own tries are used up (see checksStateOf).
 */
export function FixChecksRow({ slug, ticket, onError, disabled }: {
  slug?: string; ticket: Ticket; onError?: (msg: string) => void; disabled?: boolean;
}) {
  const state = checksStateOf(ticket);
  if (!state) return null;
  if (state.kind !== "retry") return <QuietLine state={state} className="fix-checks-row" />;
  return (
    <div className="fix-checks-row">
      <span className="badge failed" title={failingLine(state.f)}><span aria-hidden>✗</span> {failingChipText(state.f)}</span>
      {slug && onError && !disabled && <FixItButton slug={slug} ticketId={ticket.id} onError={onError} small stop label="Try again" />}
      {state.triedOut && <span className="fix-checks-note">{triedOutNote(state.f)}</span>}
    </div>
  );
}

/** The open ticket's bar above the chat: the quiet line while Claude works, else which checks failed and Try again. */
export function FixChecksBanner({ slug, ticket, onError }: { slug: string; ticket: Ticket; onError: (msg: string) => void }) {
  const state = checksStateOf(ticket);
  if (!state) return null;
  if (state.kind !== "retry") return <QuietLine state={state} className="banner inline fix-checks-banner" />;
  return (
    <div className="banner fail inline fix-checks-banner" role="status">
      <span className="fix-checks-line"><span aria-hidden>✗ </span>{failingLine(state.f)}</span>
      <FixItButton slug={slug} ticketId={ticket.id} onError={onError} small label="Try again" />
      {state.triedOut && <span className="fix-checks-note">{triedOutNote(state.f)}</span>}
    </div>
  );
}
