/** The parts of a done check (`DoneCheck` in lib/api) the text reads; kept local so this file stays free of the page's API client. */
type DoneCheck = { state: "running" | "passed" | "failed" | "gaveUp" | "stopped" | "skipped" | "retry" | "overridden"; try?: number };

/** Tries before the ticket comes back to the user (rust/board/crates/runloop/src/runloop/done_check.rs TRIES). */
export const CHECK_TRIES = 2;

/** The card's colour: ok (passed), err (failed), warn (running now), plain (notes: skipped, stopped, retry, override). */
export function checkTone(c: DoneCheck, live: boolean): "ok" | "err" | "warn" | "plain" {
  if (c.state === "passed") return "ok";
  if (c.state === "failed" || c.state === "gaveUp") return "err";
  if (c.state === "running" && live) return "warn";
  return "plain";
}

/** The card's one line, in the words of the design (mockup c). */
export function checkTitle(c: DoneCheck, live: boolean): string {
  const n = c.try ?? 1;
  switch (c.state) {
    case "running":
      return live ? "Checking the work:" : "The done check was cut off before it finished.";
    case "passed":
      return n > 1 ? `The check passed on try ${n}.` : "The check passed.";
    case "failed":
      return `The check failed (try ${n} of ${CHECK_TRIES}). Your teammate is fixing it.`;
    case "gaveUp":
      return "The check failed twice, so the ticket came back to you.";
    case "stopped":
      return "The done check was stopped.";
    case "skipped":
      return "Done check skipped for this ticket.";
    case "retry":
      return "You asked your teammate to try the done check again.";
    case "overridden":
      return "Marked done anyway: the done check was skipped this time.";
  }
}
