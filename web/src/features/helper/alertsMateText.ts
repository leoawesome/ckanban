// The words for who watches the alerts, and for the board's line about it (no browser APIs here, so tests can load it).
import type { ByTeammate } from "../../lib/api/types/helper";

export interface AlertsMateWords {
  /** Its name without the @; null while nobody is known. */
  name: string | null;
  /** "@scout", or "your teammate". */
  who: string;
  /** The same at the start of a sentence. */
  Who: string;
}

export function alertsMateWords(by: ByTeammate | null | undefined): AlertsMateWords {
  const name = by?.name || null;
  const handle = name && /^[0-9a-f]{32}$/.test(name) ? by?.label : name;
  return { name, who: handle ? `@${handle}` : "your teammate", Who: handle ? `@${handle}` : "Your teammate" };
}

/** The server's line while all is well: "@scout is watching, checked 2:41, 3 wait on you" (rust helper/runner.rs `status`). */
const ON_LINE = /^((?:@\S+|Your teammate) is watching, [^,]+), (?:\d+ waits? on you|nothing waits on you)$/;

/**
 * That line with the Inbox's count in place of the server's own (the one the tab badges and board picker use):
 * "@scout is watching, checked 21:07 · 7 need you on all boards". Other lines (off, failed) stay as they are.
 */
export function watchLineWithTotal(line: string, total: number): string {
  const m = ON_LINE.exec(line);
  if (!m) return line;
  return `${m[1]} · ${total ? `${total} need${total === 1 ? "s" : ""} you on all boards` : "nothing needs you"}`;
}

/** That line without any count: "@scout is watching, checked 21:07". */
export const watchLineBare = (line: string): string => ON_LINE.exec(line)?.[1] ?? line;
