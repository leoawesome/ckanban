import { useContext, useMemo } from "react";
import { miniMarkdown } from "./miniMarkdown";
import { ticketIdsIn } from "../board/ticketLinks";
import { ticketChips } from "../chat/ticketChips";
import { useTicketHits } from "../../components/TicketText";
import { TicketLinkContext } from "../../lib/ticketLinkContext";

/**
 * Question-form text as safe, small markdown (see miniMarkdown.ts); `as` span keeps it inline in a line.
 * Ticket ids link to their ticket with its title, as in Markdown (ticketChips.ts). `links={false}` where the text sits
 * inside a button (an answer option), so no link nests in it.
 */
export function QuestionText({ text, className = "", as: Tag = "div", title, links = true }: { text: string; className?: string; as?: "div" | "span"; title?: string; links?: boolean }) {
  const tickets = useContext(TicketLinkContext);
  const base = useMemo(() => miniMarkdown(text), [text]);
  const ids = useMemo(() => (tickets && links ? ticketIdsIn(text) : []), [text, tickets, links]);
  const found = useTicketHits(ids);
  const board = tickets?.board ?? null;
  const html = useMemo(() => {
    if (!ids.length) return base;
    const doc = new DOMParser().parseFromString(base, "text/html");
    ticketChips(doc, found, board);
    return doc.body.innerHTML;
  }, [base, ids.length > 0, found, board]);
  return <Tag className={`qmd ${className}`.trim()} title={title} dangerouslySetInnerHTML={{ __html: html }}
    onClick={ids.length ? (e) => {
      const tk = (e.target as HTMLElement).closest<HTMLAnchorElement>("a.tk-link");
      if (!tk || !tickets) return;
      e.stopPropagation();
      // Cmd/Ctrl/Shift-click keeps the browser's own way (a new tab or window at the ticket's address).
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      tickets.open(tk.dataset.ticket!, tk.dataset.board!);
    } : undefined} />;
}
