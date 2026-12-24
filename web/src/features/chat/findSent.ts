import type { SessionEntry } from "../../lib/api/types/chat";
import { norm } from "../../lib/pendingBubbles";

/** What became of a message the board says went in before: still there, taken out since (Discard, Rewind), maybe on its
 *  way into the chat right now, or not to be found out. */
export type Found = "in" | "removed" | "later" | "unknown";
type Page = { entries: SessionEntry[]; start: number };

/** The saved chat's times and the board's own differ by moments (Grok's have whole minutes). */
const SLACK_MS = 60_000;
/** Older pages of a long chat it looks through, at the most. */
const PAGES = 10;

/** Looks for `text`, which went in at `sentAt` (the board's clock), page by page from the chat's end back to that time.
 *  "removed" only when everything since then was seen. */
export async function findSent(text: string, sentAt: string, load: (before?: number) => Promise<Page>): Promise<Found> {
  const from = Date.parse(sentAt) - SLACK_MS;
  const since = (e: SessionEntry) => !(Date.parse(e.at) < from);
  let folded = false;
  let before: number | undefined;
  for (let i = 0; i < PAGES; i++) {
    const { entries, start } = await load(before);
    const recent = entries.filter(since);
    if (recent.some((e) => e.role === "user" && norm(e.text).includes(norm(text)))) return "in";
    // A chat left behind by a hand-over or an Undo is one line here: the message may be inside.
    folded ||= recent.some((e) => e.handoff || e.undone);
    if (!start || recent.length < entries.length) return folded ? "unknown" : "removed";
    before = start;
  }
  return "unknown";
}
