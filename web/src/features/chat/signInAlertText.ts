/** A sign-in alert's words when its buttons fail (plain code, no React: tests and the root type check load it). */

/** What a failed Sign in or I'm signed in shows: its words, and whether the task no longer waits (then Open task replaces the buttons). */
export function carryOnFailure(e: unknown): { text: string; gone: boolean } {
  return { text: plainError(e), gone: (e as { status?: number })?.status === 404 };
}

/**
 * The server's message. A bare status line ("409 Conflict", no words from the server) becomes plain words: "this task
 * isn't waiting any more" only for a 404 (the pause is over), a general "couldn't do that" for anything else.
 */
export function plainError(e: unknown): string {
  const status = (e as { status?: number })?.status;
  const text = ((e as Error)?.message ?? "").replace(/^error:\s*/i, "").trim();
  if (text && !/^\d{3}\b/.test(text)) return text;
  if (status === 404) return "This task isn't waiting for a sign-in any more.";
  return `The board couldn't do that${status ? ` (${status})` : ""}. Try again.`;
}
