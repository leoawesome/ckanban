// Why a run failed, as one line for the card, the Inbox row and the open ticket. The server answers the same for the
// Inbox (`failed_line` in rust/board/crates/base/src/provider/claude/hints.rs): change both, and their shared cases in
// test/fixtures/failed-line.json.

const MAX = 200;

/** The error's first line; a raw technical one as a plain sentence (the original stays under Details). "": no reason. */
export function failedLine(error: string | null | undefined): string {
  const first = ((error ?? "").trim().split("\n")[0] ?? "").replace(/\s+/g, " ").trim();
  const code = /API Error:? ?\(?(\d{3})\b/.exec(first)?.[1];
  if (first.includes("cannot be used with root/sudo privileges")) return "Claude refuses to work as root. Install ckanban under a normal user.";
  if (/prompt is too long/i.test(first)) return "This chat is too long for the AI.";
  if (code === "401" || code === "403") return "The AI's service didn't accept the sign-in. Sign in again first.";
  if (code === "429" || code?.startsWith("5") || /API Error.*overloaded/i.test(first)) return "The AI's service is busy or down. Try again in a few minutes.";
  if (code) return `The AI's service refused the request (error ${code}).`;
  if (/Can't reach the API|ECONNRE|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|Unable to connect to API($|[^:])|Connection lost before a response|went to sleep before a response/.test(first)) return "The AI's service couldn't be reached. Check the internet connection.";
  if (first.startsWith("API Error")) return "The AI's service answered with an error.";
  if (/^\w+ exited with code -?\d+$/.test(first)) return "The AI stopped without saying why.";
  if (/^([[{<]|[A-Za-z]+(Error|Exception):|Traceback |thread ')/.test(first)) return "The AI stopped with a technical error.";
  return [...first].slice(0, MAX).join("");
}
