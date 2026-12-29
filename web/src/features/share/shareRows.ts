// Where people's messages go in a ticket's chat. Pure, for both sides of a shared ticket.
import type { SessionEntry } from "../../lib/api/types/chat";
import type { ShareMessage, SharePerson } from "../../lib/api/types/share";
import { splitPhotos } from "../../lib/attachText";

export type ShareRow =
  | { kind: "message"; at: string; m: ShareMessage; /** The last of several that wait: its row has the button for all. */ all?: ShareMessage[] }
  | { kind: "joined"; at: string; id: string; name: string; let: boolean };

type Sent = Pick<SessionEntry, "share">;
/** The messages the conversation already holds: drawn at their entry, not at their own time. */
export const inEntries = (entries: readonly Sent[]): Set<string> => new Set(entries.flatMap((e) => e.share?.ids ?? []));

/** What goes between the conversation's entries, in order. ask: the owner lets people in, so a pill says that. */
export function shareRows(messages: readonly ShareMessage[], entries: readonly Sent[], people: readonly Pick<SharePerson, "id" | "name" | "since">[] = [], ask = false): ShareRow[] {
  const taken = inEntries(entries);
  const waiting = messages.filter((m) => m.state === "waiting" && !taken.has(m.id));
  const last = waiting.length > 1 ? waiting.at(-1)!.id : null;
  return [
    ...messages.filter((m) => !taken.has(m.id)).map((m): ShareRow => ({ kind: "message", at: m.at, m, ...(m.id === last ? { all: waiting } : {}) })),
    ...people.map((p): ShareRow => ({ kind: "joined", at: p.since, id: p.id, name: p.name, let: ask })),
  ].sort((a, b) => a.at.localeCompare(b.at));
}

/** An entry's messages, in the order the AI got them; null while one of them isn't loaded (the entry's own text shows). */
export function entryMessages(e: Sent, messages: readonly ShareMessage[]): ShareMessage[] | null {
  if (!e.share?.ids.length) return null;
  const found = e.share.ids.map((id) => messages.find((m) => m.id === id));
  return found.every((m) => !!m) ? found as ShareMessage[] : null;
}

/** Whether older messages are needed: one of the shown conversation isn't here yet, or it reaches further back than they do. */
export function needsOlder(messages: readonly ShareMessage[], entries: readonly (Sent & { at: string })[]): boolean {
  if (!entries.length) return false;
  const have = new Set(messages.map((m) => m.id));
  if ([...inEntries(entries)].some((id) => !have.has(id))) return true;
  return messages.length > 0 && messages[0].at > entries[0].at;
}

/** A person's text cut into plain words and web links. Nothing else in it means anything. */
export function linkParts(text: string): { text: string; href?: string }[] {
  const out: { text: string; href?: string }[] = [];
  let at = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    // Closing marks belong to the sentence, a bracket only when it isn't the link's own.
    let url = m[0].replace(/[.,;:!?…]+$/, "");
    while (url.endsWith(")") && url.split("(").length < url.split(")").length) url = url.slice(0, -1);
    let ok = false;
    try { ok = !!new URL(url).hostname; } catch { /* not an address */ }
    if (!ok) continue;
    if (m.index > at) out.push({ text: text.slice(at, m.index) });
    out.push({ text: url, href: url });
    at = m.index + url.length;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}

/** A form's answers cut at their pictures: words, then the pictures that follow them (a list), in order. */
export function withPictures(text: string): (string | string[])[] {
  const out: (string | string[])[] = [];
  for (const line of text.split("\n")) {
    const { text: words, photos } = splitPhotos(line);
    const last = out.at(-1);
    if (!photos.length || words) {
      const said = photos.length ? words : line;
      if (typeof last === "string") out[out.length - 1] = `${last}\n${said}`;
      else out.push(said);
    }
    if (photos.length) {
      const before = out.at(-1);
      if (Array.isArray(before)) before.push(...photos);
      else out.push(photos);
    }
  }
  return out;
}

const STORED = /^\/api\/attachments\/([A-Za-z0-9][A-Za-z0-9._-]*)(?:\?name=([^&#]*))?$/;
/** A message's file: only one this board keeps. Null for any other address. */
export function sharedFile(link: string): { href: string; name: string; picture: boolean } | null {
  const m = STORED.exec(link);
  if (!m) return null;
  let name = m[1];
  if (m[2]) try { name = decodeURIComponent(m[2]) || name; } catch { /* the stored name */ }
  const picture = /\.(png|jpe?g|gif|webp)$/i.test(m[1]);
  return { href: m[2] ? `/api/attachments/${m[1]}?name=${encodeURIComponent(name)}` : `/api/attachments/${m[1]}`, name: picture && !m[2] ? "Picture" : name, picture };
}
