/**
 * Long addresses in a rendered message (Markdown in Transcript.tsx). A link whose text is its own address shows the whole
 * site and the last part ("cornerbakery.slack.com/…/p1796608272794259"); what is left out stays in the text unseen
 * (.path-dir), so copied words, the Copy buttons and Ask still give the whole address. The tooltip shows it.
 * An address of a ticket on this board becomes that ticket's id link (ticketChips.ts), once the board says it exists.
 */
import { hashFor } from "../../app/hash";
import type { TicketHit } from "../../lib/ticketLinkContext";
import { inCommand } from "./filePaths";
import { foundTicket } from "./ticketChips";

/** An address up to this long shows whole. */
const WHOLE = 40;
/** A last part longer than this (a title in an address, a code) shows its first LAST_KEPT characters. */
const LAST_MAX = 40;
const LAST_KEPT = 28;

/** Scheme, name before an "@", site, the rest: as written, so the pieces always add up to the text. */
const PARTS = /^(https?:\/\/)?([^/?#\\]*@)?([^/?#\\@]+)(.*)$/is;
const TICKET_HASH = /^#\/([^/?]+)\/(t_\d{8}_[a-z0-9]+)(\?.*)?$/;

function parse(address: string | null): URL | null {
  try {
    const url = new URL(address ?? "");
    return /^https?:$/.test(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

/** One spelling for the same address: the browser and the Markdown reader don't encode the same letters. */
function same(a: URL, b: URL): boolean {
  const plain = (u: URL) => {
    try {
      return decodeURI(u.href);
    } catch {
      return u.href;
    }
  };
  return a.href === b.href || plain(a) === plain(b);
}

/** Where a link goes, when its text is that same address ("www.…" without its "https://" too). */
function ownAddress(a: Element): URL | null {
  const text = a.textContent ?? "";
  const url = parse(a.getAttribute("href"));
  if (!url || a.childNodes.length !== 1 || a.firstChild!.nodeType !== 3) return null;
  const written = parse(/^https?:\/\//i.test(text) ? text : `${url.protocol}//${text}`);
  return written && same(written, url) ? url : null;
}

/** The ticket an address of this board opens: at this page's address, or at this Mac's own. */
function ticketAt(url: URL | null): { board: string; id: string; query: string } | null {
  if (!url || url.pathname !== "/" || (url.origin !== location.origin && !/^(?:127\.0\.0\.1|localhost)$/.test(url.hostname))) return null;
  const m = TICKET_HASH.exec(url.hash);
  return m && { board: m[1], id: m[2], query: m[3] ?? "" };
}

/** The tickets whose address stands in a rendered message, to look up. */
export function ticketsInAddresses(html: string): string[] {
  return [...html.matchAll(/ href="(https?:[^"]*#\/[^"]*\/t_[^"]*)"/g)].flatMap((m) => ticketAt(parse(m[1].replace(/&amp;/g, "&")))?.id ?? []);
}

/** A message's links that may change: not in code, a typed-out command or a draft to copy (`drafts`). */
function links(doc: Document, drafts: boolean): HTMLAnchorElement[] {
  return [...doc.querySelectorAll<HTMLAnchorElement>("a[href]")].filter((a) => {
    if (a.closest(drafts ? "pre, code, blockquote" : "pre, code")) return false;
    let before = "";
    for (let n = a.previousSibling; n && n.nodeName !== "BR"; n = n.previousSibling) before = (n.textContent ?? "") + before;
    return !inCommand(before);
  });
}

/** A part of the address that stays in the text unseen. */
function unseen(doc: Document, text: string): HTMLElement {
  const span = doc.createElement("span");
  span.className = "path-dir";
  span.textContent = text;
  return span;
}

/** The same with a "…" in its place (drawn by the page's styles, so it is never copied). */
function cut(doc: Document, text: string): HTMLElement {
  const span = doc.createElement("span");
  span.className = "url-cut";
  span.append(unseen(doc, text));
  return span;
}

/** The short form of `text`, whose link opens `url`; null: it stays as it is. */
function shorten(doc: Document, text: string, url: URL): Node[] | null {
  if (text.length <= WHOLE) return null;
  const [, scheme = "", user = "", site, rest] = PARTS.exec(text) ?? [];
  // Only a site written exactly as the one it opens may stand alone: letters that look alike would hide behind it.
  if (!site || site.toLowerCase() !== url.host) return null;
  // The path ends at the query, or at a "#" that names a place on the page ("#/…" is a page's own path).
  const path = /^(?:[^?#]|#(?=\/))*/.exec(rest)![0];
  const parts = [...path.matchAll(/[^/#]+/g)];
  const first = parts[Math.max(0, parts.length - (url.host === "github.com" ? 3 : 1))];
  const last = parts.at(-1);
  const from = first ? first.index - 1 : 0;
  let to = last ? last.index + last[0].length : 0;
  if (last && to - from - 1 > LAST_MAX) {
    to = from + 1 + LAST_KEPT;
    if (/[\ud800-\udbff]/.test(rest[to - 1])) to--; // not half an emoji
  }
  const out: Node[] = [];
  const add = (s: string) => { if (s) out.push(doc.createTextNode(s)); };
  if (scheme || user) out.push(unseen(doc, scheme + user));
  if (from > 0) {
    add(site + rest[0]);
    if (from > 1) out.push(cut(doc, rest.slice(1, from)));
    add(rest.slice(from, to));
  } else add(site + rest.slice(0, to));
  const tail = rest.slice(to);
  if (tail === "/") add(tail);
  else if (tail) {
    if (!to && tail[0] === "/") add("/");
    out.push(cut(doc, !to && tail[0] === "/" ? tail.slice(1) : tail));
  }
  return out;
}

export function shortAddresses(doc: Document, { drafts, whole, tickets }: {
  drafts: boolean;
  /** A saved document or instructions: long addresses stay as written. */
  whole: boolean;
  tickets?: { found: ReadonlyMap<string, TicketHit>; board: string | null };
}) {
  for (const a of links(doc, drafts)) {
    const url = ownAddress(a);
    if (!url) continue;
    const text = a.textContent!;
    const at = tickets && ticketAt(url);
    const hit = at && tickets.found.get(at.id);
    const start = hit ? text.lastIndexOf(at.id, text.includes("?") ? text.indexOf("?") : undefined) : -1;
    if (hit && start >= 0) {
      const [chip, title] = foundTicket(doc, at.id, hit, tickets.board, { before: a.previousSibling?.textContent ?? "", after: a.nextSibling?.textContent ?? "" });
      // The address may name a place in the ticket (a tab, a file): Markdown keeps it when it opens the ticket.
      chip.href = hashFor(hit.board, at.id) + at.query;
      chip.replaceChildren(unseen(doc, text.slice(0, start)), at.id, ...(at.query ? [unseen(doc, text.slice(start + at.id.length))] : []));
      a.replaceWith(chip, ...(title ? [title] : []));
      continue;
    }
    const short = whole ? null : shorten(doc, text, url);
    if (!short) continue;
    a.title = text;
    a.replaceChildren(...short);
  }
}
