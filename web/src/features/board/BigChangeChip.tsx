import { useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { ChipPopover } from "./ChipPopover";
import { BIG_CHANGE_TITLE, BIG_CHANGE_WHY, bigChangeChipText, bigChangeFacts, bigChangeOf, splitMessage } from "./bigChange";

/**
 * "N lines to review" on a card (and in the ticket panel): the ticket's change is past the board's review limit
 * (`ticket.bigChange`, measured by the board after each run). A click says why, with "Split the rest into tasks",
 * which asks the ticket's Claude to stop adding to this change and suggest the rest as tasks. `slug`: without it
 * (the drag preview) the chip shows but can't send.
 */
export function BigChangeChip({ slug, ticket, disabled, onError }: {
  slug?: string; ticket: Pick<Ticket, "id" | "status" | "bigChange">; disabled?: boolean; onError?: (msg: string) => void;
}) {
  const [sending, setSending] = useState(false);
  const b = bigChangeOf(ticket);
  const split = async (close: () => void) => {
    if (!slug || !b) return;
    setSending(true);
    try {
      await api.chat(slug, ticket.id, splitMessage(b), { typed: false });
      close();
    } catch (e: any) {
      onError?.(e.message);
    } finally {
      setSending(false);
    }
  };
  return (
    <ChipPopover chipClass="same-files big-change" chipTitle="This change is past the board's review limit. Click for more."
      chip={<><span className="same-files-mark" aria-hidden>!</span>{b ? bigChangeChipText(b) : ""}</>}
      label={BIG_CHANGE_TITLE} disabled={disabled} gone={!b} focus=".sf-row .btn.primary">
      {(close) => b && (
        <>
          <h3>{BIG_CHANGE_TITLE}</h3>
          <p className="sf-why">{bigChangeFacts(b)}</p>
          <p className="sf-why">{BIG_CHANGE_WHY}</p>
          <div className="sf-row">
            <button type="button" className="btn small" onClick={(e) => { e.stopPropagation(); close(); }}>Not now</button>
            {slug && (
              <button type="button" className="btn primary small" disabled={sending} onClick={(e) => { e.stopPropagation(); void split(close); }}>
                {sending ? "Sending…" : "Split the rest into tasks"}
              </button>
            )}
          </div>
        </>
      )}
    </ChipPopover>
  );
}
