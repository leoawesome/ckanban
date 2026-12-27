/**
 * Ticket ids in a rendered message (Markdown in Transcript.tsx): each id is wrapped so it looks the same before and
 * after the board answers; a found one becomes a link to its ticket followed by its title, and by its board's name when
 * it lives on another board. In code blocks and quoted drafts the title goes in the tooltip only, so Copy copies what
 * Claude wrote. Ids in links, buttons and diagrams are left alone.
 * On the Chat page (`names`) an id in brackets is hidden and the title before it is the link (nameLinks); without a
 * known ticket (deleted, or not looked up yet) only the brackets go.
 */
import { hashFor } from "../../app/hash";
import { linkableIdMatches, ticketIdMatches, titleNearby } from "../board/ticketLinks";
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

/** The link to a found ticket, still without words. */
function ticketLink(doc: Document, id: string, hit: TicketHit, board: string | null, className: string): HTMLAnchorElement {
  const a = doc.createElement("a");
  a.className = className;
  a.href = hashFor(hit.board, id);
  a.dataset.ticket = id;
  a.dataset.board = hit.board;
  a.title = ticketLinkLabel(hit, board);
  return a;
}

/** A found ticket's link, and its title to stand after it (none when the words around it already say it). */
export function foundTicket(doc: Document, id: string, hit: TicketHit, board: string | null, near: { before: string; after: string }): [HTMLAnchorElement, HTMLElement | null] {
  const a = ticketLink(doc, id, hit, board, "tk-id tk-link");
  a.textContent = id;
  return [a, titleNearby(near.before, near.after, hit.title) ? null : meta(doc, hit, board)];
}

/** The text pieces that may hold an id. */
function idTexts(doc: Document): Text[] {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) {
    const n = walker.currentNode as Text;
    if (n.nodeValue?.includes("t_") && !n.parentElement?.closest(SKIP)) nodes.push(n);
  }
  return nodes;
}

const LINE = "p, li, td, th, h1, h2, h3, h4, h5, h6, dt, dd, blockquote, div, body";
/** One letter of the text: where it stands, and how titles are compared (any case, one space, Markdown's signs out). */
type Letter = { node: Text; at: number; as: string };
function letters(text: string): { at: number; as: string }[] {
  const out: { at: number; as: string }[] = [];
  for (let at = 0; at < text.length; at++) {
    const c = text[at];
    if (/[*_`~]/.test(c)) continue;
    const as = /\s/.test(c) ? " " : c.toLowerCase()[0];
    if (as !== " " || out.at(-1)?.as !== " ") out.push({ at, as });
  }
  return out;
}

/** The last letters of the line before `end` in `node`, across bold and code, up to a line break or another link. */
function lineBefore(doc: Document, node: Text, end: number, need: number): Letter[] {
  const line = node.parentElement!.closest(LINE)!;
  let out: Letter[] = letters(node.data.slice(0, end)).map((l) => ({ ...l, node }));
  const walker = doc.createTreeWalker(line, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  walker.currentNode = node;
  while (out.length < need && walker.previousNode()) {
    const n = walker.currentNode;
    if (n.nodeName === "BR") break;
    if (n.nodeType !== 3) continue;
    if (n.parentElement!.closest(LINE) !== line || n.parentElement!.closest(SKIP)) break;
    out = [...letters((n as Text).data).map((l) => ({ ...l, node: n as Text })), ...out];
  }
  return out;
}

/** Where the ticket's title ends the words before "(id)", also in quotes; null when other words stand there. */
function titleBefore(before: Letter[], title: string): { from: Letter; to: Letter } | null {
  const want = letters(title.trim()).map((l) => l.as);
  let end = before.length;
  while (end && /[\s"'”’»」』]/.test(before[end - 1].as)) end--;
  const start = end - want.length;
  if (!want.length || start < 0 || want.some((c, i) => before[start + i].as !== c)) return null;
  // Not the end of a longer word: "Menu" in "submenu".
  if (/\w/.test(want[0]) && start && /\w/.test(before[start - 1].as)) return null;
  return { from: before[start], to: before[end - 1] };
}

/** The piece beside the other end's: the text itself, or the bold or code it fills up to that side. Null: it fills only a part. */
function wholePiece(l: Letter, parent: Node, side: "previousSibling" | "nextSibling"): Node | null {
  let n: Node = l.node;
  if (n.parentNode !== parent && l.at !== (side === "previousSibling" ? 0 : l.node.length - 1)) return null;
  while (n.parentNode !== parent) {
    if (n[side]) return null;
    n = n.parentNode!;
  }
  return n;
}

/** Puts the words between two letters into the link; false (nothing changed) when they cut through a bold or code piece. */
function linkWords(from: Letter, to: Letter, a: HTMLElement): boolean {
  let parent: Node = from.node.parentNode!;
  while (!parent.contains(to.node)) parent = parent.parentNode!;
  let first = wholePiece(from, parent, "previousSibling"), last = wholePiece(to, parent, "nextSibling");
  if (!first || !last) return false;
  if (last === to.node) to.node.splitText(to.at + 1);
  if (first === from.node && from.at) {
    first = from.node.splitText(from.at);
    if (last === from.node) last = first;
  }
  parent.insertBefore(a, first);
  while (a.lastChild !== last) a.append(a.nextSibling!);
  return true;
}

/**
 * "Cake menu (t_…)": the title becomes the link and the brackets go. After other words the brackets hold the title as
 * the link: "the cake one (Cake menu)". An id of no known ticket is left out with its brackets, but not in code. From the last id to the first, so the places of the ones before stay right.
 */
function nameLinks(doc: Document, found: ReadonlyMap<string, TicketHit>, board: string | null) {
  for (const node of idTexts(doc).reverse()) {
    if (node.parentElement?.closest("pre")) continue;
    for (const m of ticketIdMatches(node.data).reverse()) {
      const hit = found.get(m.id);
      const open = m.at - 1, close = m.at + m.id.length;
      if (node.data[open] !== "(" || node.data[close] !== ")") continue;
      if (!hit) {
        if (node.parentElement?.closest("code")) continue;
        const before = node.data.slice(0, open).trimEnd();
        node.data = before + node.data.slice(close + 1);
        continue;
      }
      if (!hit.title.trim()) continue;
      const a = ticketLink(doc, m.id, hit, board, "tk-link tk-name");
      const rest = node.splitText(close);
      const said = titleBefore(lineBefore(doc, node, open, hit.title.length + 8), hit.title);
      if (said && linkWords(said.from, said.to, a)) {
        // The brackets, with the space before them: they stand at the end of what is left before `rest`.
        const end = rest.previousSibling as Text;
        end.data = end.data.slice(0, -(m.id.length + 1)).trimEnd();
        rest.deleteData(0, 1);
      } else {
        node.deleteData(m.at, m.id.length);
        a.textContent = hit.title;
        node.after(a);
      }
    }
  }
}

export function ticketChips(doc: Document, found: ReadonlyMap<string, TicketHit>, board: string | null, names = false) {
  if (names) nameLinks(doc, found, board);
  const nodes = idTexts(doc);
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
