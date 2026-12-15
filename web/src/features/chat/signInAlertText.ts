/** A sign-in alert's words when its buttons fail (plain code, no React: tests and the root type check load it). */

/** What a failed carry on shows: its words, and whether the task no longer waits (then Open task replaces the buttons). */
export function carryOnFailure(e: unknown): { text: string; gone: boolean } {
  const status = (e as { status?: number })?.status;
  if (status === 404) return { text: plainError(e), gone: true };
  const text = ((e as Error)?.message ?? "").replace(/^error:\s*/i, "").trim();
  // A bare status line ("500 Internal Server Error"): no words from the server.
  const bare = !text || /^\d{3}\b/.test(text);
  return { text: bare ? `The board couldn't do that${status ? ` (${status})` : ""}. Try again.` : text, gone: false };
}

/** The server's message; a bare status line ("409 Conflict", no words from the server) becomes plain words. */
export function plainError(e: unknown): string {
  const text = ((e as Error)?.message ?? "").replace(/^error:\s*/i, "").trim();
  return !text || /^\d{3}\b/.test(text) ? "This task isn't waiting for a sign-in any more." : text;
}
