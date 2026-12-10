import { useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { toast } from "../../components/toast";
import { failingChecksOf, failingChipText, failingLine } from "./prText";

/**
 * "Fix it": sends the PR's failing checks and the end of their logs to the ticket's Claude (`pr/send-failures`), which
 * starts a run. Used on the board card, the ticket's red bar and the PR box. `stop`: on a card, so the tap doesn't
 * open the ticket or start a drag.
 */
export function FixItButton({ slug, ticketId, onError, small, stop }: {
  slug: string; ticketId: string; onError: (msg: string) => void; small?: boolean; stop?: boolean;
}) {
  const [sending, setSending] = useState(false);
  const send = async (e: React.MouseEvent) => {
    if (stop) e.stopPropagation();
    setSending(true);
    try {
      await api.prSendFailures(slug, ticketId);
      toast("Sent the failed checks to Claude.");
    } catch (err: any) {
      onError(err.message);
    } finally {
      setSending(false);
    }
  };
  return (
    <button type="button" className={`btn primary${small ? " small" : ""} fix-it`} onClick={send} disabled={sending}
      onPointerDown={stop ? (e) => e.stopPropagation() : undefined} onKeyDown={stop ? (e) => e.stopPropagation() : undefined}
      title="Send the failed checks and their logs to Claude to fix">
      {sending ? "Sending…" : "Fix it"}
    </button>
  );
}

/** The board card's row: "✗ 2 checks failed" and Fix it, for a Review ticket whose PR has failed checks. */
export function FixChecksRow({ slug, ticket, onError, disabled }: {
  slug?: string; ticket: Ticket; onError?: (msg: string) => void; disabled?: boolean;
}) {
  const f = failingChecksOf(ticket);
  if (!f) return null;
  return (
    <div className="fix-checks-row">
      <span className="badge failed" title={failingLine(f)}><span aria-hidden>✗</span> {failingChipText(f)}</span>
      {slug && onError && !disabled && <FixItButton slug={slug} ticketId={ticket.id} onError={onError} small stop />}
    </div>
  );
}

/** The open ticket's red bar above the chat: which checks failed on which PR, and Fix it. */
export function FixChecksBanner({ slug, ticket, onError }: { slug: string; ticket: Ticket; onError: (msg: string) => void }) {
  const f = failingChecksOf(ticket);
  if (!f) return null;
  return (
    <div className="banner fail inline fix-checks-banner" role="status">
      <span className="fix-checks-line"><span aria-hidden>✗ </span>{failingLine(f)}</span>
      <FixItButton slug={slug} ticketId={ticket.id} onError={onError} small />
    </div>
  );
}
