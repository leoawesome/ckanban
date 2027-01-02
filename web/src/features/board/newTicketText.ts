import { draftPhotos } from "../../lib/attachText";

export function ticketBody(details: string, attachments: string) {
  const separator = details && attachments && !details.endsWith("\n") ? "\n" : "";
  return details + separator + attachments;
}

const SITES: [string, string][] = [
  ["slack.com", "Slack"], ["github.com", "GitHub"], ["linear.app", "Linear"], ["notion.so", "Notion"], ["figma.com", "Figma"],
  ["docs.google.com", "Google Docs"], ["mail.google.com", "Gmail"],
];

/** The title field holds only a web link: the link, and the ticket's name until the teammate has read it. */
export function linkOnly(text: string): { url: string; name: string } | null {
  const url = text.trim();
  if (!/^https?:\/\/\S+$/i.test(url) || !URL.canParse(url)) return null;
  const host = new URL(url).hostname.replace(/^www\./, "");
  if (!host) return null;
  const site = SITES.find(([domain]) => host === domain || host.endsWith("." + domain));
  return { url, name: `${site?.[1] ?? host} link` };
}

/** A link ticket's description: the link, then what the user typed. */
export const linkBody = (url: string, body: string) => (body.trim() ? `${url}\n\n${body}` : url);

const ATTACHED = /!?\[[^\]\n]*\]\((?:[^()\n]*\/attachments\/[0-9a-f]{32}\.[a-z0-9]+[^()\n]*|#upload-\d+)?\)/g;

/** The first line of the quote that holds words shared from another app. Every line after it starts with "> ". */
const SHARED_FROM = "Shared from another app:";
/** That quote. Empty lines inside it don't end it. */
const SHARED = new RegExp(`^[ \\t]*${SHARED_FROM}[ \\t\\r]*(?:(?:\\n[ \\t\\r]*)+>[^\\n]*)*`, "gm");

/** What the user wrote: without what is attached and what another app shared. */
const ownText = (body: string) => body.replace(SHARED, "").replace(ATTACHED, "").trim();

/** The user's own words beside the link, what is attached and what another app shared: the teammate then does what they
 *  say instead of waiting for a pick. The server decides it the same way (`says_more` in tickets/from_link.rs). */
export const ownWords = (body: string, url = "") => !!ownText(body).replaceAll(url || "\0", "").trim();

/** No title, but a picture in the description (also while it uploads): how many, 0 for any other ticket. */
export const picturesOnly = (title: string, body: string) => (title.trim() ? 0 : draftPhotos(body).length);

/** A link ticket: the title is only a link, or there is none and the user wrote only a link in the description. */
export function linkTicket(title: string, body: string): { url: string; name: string; body: string } | null {
  const typed = linkOnly(title);
  if (typed) return { ...typed, body: linkBody(typed.url, body) };
  const link = !title.trim() && !picturesOnly(title, body) && linkOnly(ownText(body));
  return link ? { ...link, body } : null;
}

/** Longest title made from a description, in letters as a reader counts them. */
const FIRST_WORDS = 60;
const LETTER = /[\p{L}\p{N}]/u;
const LINK = /https?:\/\/[!-~]+/gi;

/** A line of the description as plain words: no Markdown signs, a link by its name. */
const plainLine = (line: string) => line
  .replace(/^\s*(?:(?:[-*+#]+|\d{1,2}[.)]|\[[ x]\])(?:\s+|$)|>\s*)+/i, "")
  .replace(/!?\[([^\]]*)\]\([^()]*\)/g, "$1")
  .replace(LINK, (found) => {
    const url = found.replace(/[)\]>.,;:!?'"*`]+$/, "");
    return (linkOnly(url)?.name ?? url) + found.slice(url.length);
  })
  .replace(/(\*{1,3})(?=\S)(.*?\S)\1/g, "$2").replaceAll("`", "").replace(/\s+/g, " ").trim();

/** At most FIRST_WORDS letters, cut between words. Chinese has no spaces: there the browser says where a word ends. */
function cutAtWord(text: string): string {
  const letters = Array.from(new Intl.Segmenter().segment(text), (s) => s.segment);
  if (letters.length <= FIRST_WORDS) return text;
  const room = letters.slice(0, FIRST_WORDS).join("");
  const space = text[room.length] === " " ? room.length : room.lastIndexOf(" ");
  if (space > room.length / 2) return room.slice(0, space);
  let end = 0;
  for (const word of new Intl.Segmenter(undefined, { granularity: "word" }).segment(text)) {
    if (word.index > room.length) break;
    end = word.index;
  }
  return room.slice(0, end || room.length);
}

/** The title of a ticket the user gave none: the first line of their own words, "" when there are none. */
export function firstWords(body: string): string {
  const lines = ownText(body).split("\n").filter((line) => !/^\s*(?:```|~~~)/.test(line));
  const line = lines.find((l) => LETTER.test(l.replace(LINK, ""))) ?? lines.find((l) => LETTER.test(l)) ?? "";
  // A very long line: only its start matters.
  return cutAtWord(plainLine(line.slice(0, 5000))).replace(/[\s,;:，；：、(（]+$/, "");
}

export interface TicketFields { title: string; body: string }

/** Letters that don't show, which could hide words from the person checking the form. Joiners that emoji and some
 *  languages need stay. */
const UNSEEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u200b\u202a-\u202e\u2060-\u206f\u2800\u3164\ufeff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

/** Words from another app or website, as they may stand in the form: all of them visible, near each other, and none
 *  taken for a picture or file attached here. */
export const outsideText = (text: string) => text.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(UNSEEN, "")
  .replace(/[^\S\n]{20,}/g, " ").replace(/\n(?:[^\S\n]*\n){2,}/g, "\n\n")
  .replace(/\]\((?=[^()\n]*\/attachments\/|#upload-|\))/g, "] (").trim();

/** The words of a share, as the marked quote that is never the user's own (`ownWords`). The empty line after it is where
 *  the cursor lands, so what the user types there is outside. */
const quoted = (parts: string[]) => {
  const text = parts.filter(Boolean).join("\n\n");
  return text && `${SHARED_FROM}\n${text.replace(/^/gm, "> ")}\n\n`;
};

type Share = { title: string; text: string; url: string; pictures: readonly unknown[] };

/** A share's link, if it has one, and its other words. The app's own name for it (a page's title, a picture's file name)
 *  only comes along with plain text: beside a link or picture it says nothing new. */
function shareParts(s: Share): { link: string; words: string[] } {
  const text = outsideText(s.text);
  const link = (linkOnly(text) ?? linkOnly(outsideText(s.url)))?.url ?? "";
  if (link) return { link, words: [text.endsWith(link) ? text.slice(0, -link.length).trim() : text] };
  const name = outsideText(s.title).replace(/\s+/g, " ").slice(0, 200);
  return { link, words: [s.pictures.length || name === text ? "" : name, text] };
}

/**
 * Where a share goes in New ticket. A link goes in the title, so the teammate reads it first (Android often sends the
 * link as the text); all other words in the description, as a quote. The title is otherwise the user's to type.
 */
export function sharedFields(s: Share): TicketFields {
  const { link, words } = shareParts(s);
  return { title: link, body: quoted(words) };
}

/** A share added to a ticket the user was writing: nothing of theirs is replaced. */
export function sharedInto(own: TicketFields, s: Share): TicketFields {
  const { link, words } = shareParts(s);
  const title = own.title.trim() ? own.title : link;
  return { title, body: [own.body, quoted([title.trim() === link ? "" : link, ...words])].filter((t) => t.trim()).join("\n\n") };
}

/** In chat even a link belongs inside the outside quote. */
export function sharedMessage(s: Share) {
  const { link, words } = shareParts(s);
  return quoted([link, ...words]);
}
