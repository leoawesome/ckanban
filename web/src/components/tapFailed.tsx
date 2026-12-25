import { NO_ANSWER } from "../lib/boardDown";
import { toast } from "./toast";

const why = (e: unknown) => {
  const said = e instanceof Error ? e.message : String(e);
  return said === NO_ANSWER ? "the board isn't answering." : said;
};

/**
 * Something the user tapped didn't happen: "Couldn't mark **Refund** done: the board isn't answering." It stays until
 * closed, and a new version of the page waits until it is read (`always`): the page showed the tap's result at once, so
 * nothing else tells. Only for the user's own taps, not for loading in the background (`quiet` in toast.tsx).
 */
export function tapFailed(e: unknown, before: string, title?: string | null, after = "") {
  toast(<>Couldn't {before}{title && <> <b>{title}</b></>}{after}: {why(e)}</>, { tone: "error", always: true, same: `${before} ${title ?? ""}${after}` });
}
