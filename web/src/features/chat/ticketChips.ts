/**
 * Ticket ids in a rendered message (Markdown in Transcript.tsx): each id is wrapped so it looks the same before and
 * after the board answers; a found one becomes a link to its ticket followed by its title, and by its board's name when
 * it lives on another board. In code blocks and quoted drafts the title goes in the tooltip only, so Copy copies what
 * Claude wrote. Ids in links, buttons and diagrams are left alone.
 */
import { hashFor } from "../../app/hash";
import { linkableIdMatches, titleNearby } from "../board/ticketLinks";
import type { TicketHit } from "../../lib/ticketLinkContext";

const SKIP = "a, button, svg, .diagram, code.language-mermaid, .cmd-chip, .tk-id";
/** Where the title would change what a Copy button copies. */
const NO_TITLE = "pre, .draft-card blockquote";

/** The text a link's tooltip and screen readers give: "Open “Fix login” on Posting". */
export function ticketLinkLabel(hit: TicketHit, board: string | null): string {
  return `Open “${hit.title}”${hit.board !== board ? ` on ${hit.boardName}` : ""}`;
}

/** " posting (Fix login)": the muted part after a found id. */
function meta(doc: Document, hit: TicketHit, board: string | null): HTMLElement {
  const span = doc.createElement("span");
  span.className = "tk-meta";
  span.append(" ");
  if (hit.board !== board) {
    const b = doc.createElement("span");
    b.className = "tk-board";
    b.textContent = hit.boardName;
    span.append(b, " ");
  }
  span.append(`(${hit.title})`);
  return span;
}

/** A found ticket's link, and its title to stand after it (none when the words around it already say it). */
export function foundTicket(doc: Document, id: string, hit: TicketHit, board: string | null, near: { before: string; after: string }): [HTMLAnchorElement, HTMLElement | null] {
  const a = doc.createElement("a");
  a.className = "tk-id tk-link";
  a.href = hashFor(hit.board, id);
  a.dataset.ticket = id;
  a.dataset.board = hit.board;
  a.title = ticketLinkLabel(hit, board);
  a.textContent = id;
  return [a, titleNearby(near.before, near.after, hit.title) ? null : meta(doc, hit, board)];
}

export function ticketChips(doc: Document, found: ReadonlyMap<string, TicketHit>, board: string | null) {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) {
    const n = walker.currentNode as Text;
    if (n.nodeValue?.includes("t_") && !n.parentElement?.closest(SKIP)) nodes.push(n);
  }
  // Only the message's first MAX_LINKED_IDS (ticketLinkContext.ts) distinct ids are wrapped (and were looked up); later ones stay plain text.
  const seen = new Set<string>();
  for (const node of nodes) {
    const text = node.nodeValue ?? "";
    const hits = linkableIdMatches(text, seen);
    if (!hits.length) continue;
    const parent = node.parentElement;
    const noTitle = !!parent?.closest(NO_TITLE);
    // In inline code the title follows the code, outside it.
    const code = parent?.closest("code") ?? null;
    const after: Node[] = [];
    const frag = doc.createDocumentFragment();
    let last = 0;
    for (const m of hits) {
      frag.append(text.slice(last, m.at));
      last = m.at + m.id.length;
      const hit = found.get(m.id);
      if (!hit) {
        const span = doc.createElement("span");
        span.className = "tk-id";
        span.textContent = m.id;
        frag.append(span);
        continue;
      }
      const [a, title] = foundTicket(doc, m.id, hit, board, { before: text.slice(0, m.at), after: text.slice(last) });
      frag.append(a);
      if (noTitle || !title) continue;
      if (code) after.push(title);
      else frag.append(title);
    }
    frag.append(text.slice(last));
    node.replaceWith(frag);
    if (code && after.length) code.after(...after);
  }
}
