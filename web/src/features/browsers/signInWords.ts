// The words of a task's sign-in in each of its states (mockup a-task-sign-in), shared by the ticket's banner, its chat
// card and the alerts. No React, so tests can import it; the shape it needs from lib/api is written out for the same
// reason (the type check of tests runs without the browser's globals lib/api uses).
interface Pause {
  browserName: string;
  siteName: string;
  again?: boolean;
  window?: "queued" | "open" | "closing" | null;
  windowSite?: string | null;
  busyWith?: string[];
  /** Sign in opens inside the app; `windowInApp`: the open sign-in is there. */
  inApp?: boolean;
  windowInApp?: boolean;
}

export type SignInStage = "need" | "again" | "queued" | "open" | "closing" | "done";
export interface SignInWords { stage: SignInStage; tone: "warn" | "info" | "ok"; title: string; text: string; meta: string }

/** Where a pause stands. */
export const signInStage = (p: Pause): SignInStage => p.window ?? (p.again ? "again" : "need");

/** "“Update AWS cost report”", "“A” and “B”", "“A”, “B” and “C”". */
export function quoted(titles: string[]): string {
  const q = titles.map((t) => `“${t}”`);
  return q.length < 2 ? q.join("") : `${q.slice(0, -1).join(", ")} and ${q[q.length - 1]}`;
}

/** The line of a window that waits for the tasks using its browser. `mac`: what to call the board's computer.
 * `now`: Open it now is beside it (every window but Look around's, which tasks work beside). */
export function queuedLine(busyWith: string[], mac: string, now = true): string {
  const who = busyWith.length ? quoted(busyWith) : "the task using it";
  return `The window opens on your ${mac} when ${who} ${busyWith.length > 1 ? "are" : "is"} done with this browser.${now ? " Or open it now: that work then waits until you close the window." : ""}`;
}

/** `waited`: how long the task has waited, as text ("2 min"). `done`: the wait just ended (the pause is its last look). */
export function signInWords(p: Pause, mac: string, waited: string, done = false): SignInWords {
  const stage = done ? "done" : signInStage(p);
  const waiting = `Waiting ${waited}. The task stops by itself after 30 min.`;
  const site = p.siteName;
  switch (stage) {
    case "done":
      return { stage, tone: "ok", title: "The task is carrying on", text: `Your ${site} login is saved in the ${p.browserName} browser.`, meta: "" };
    case "queued":
      return { stage, tone: "warn", title: `Sign in to ${site}`, text: queuedLine(p.busyWith ?? [], mac), meta: "You don't need to stay here." };
    case "open":
    case "closing": {
      const other = p.windowSite && p.windowSite !== site;
      const meta = "Other tasks using this browser wait until then, 30 minutes at most.";
      if (p.windowInApp) {
        return {
          stage, tone: "info", title: `Sign in to ${site}`, meta,
          text: `The sign-in is open inside the app${other ? ` at ${p.windowSite}. Sign in to ${site} there too` : ""}. Closing it sends the task on its way.`,
        };
      }
      return {
        stage, tone: "info", title: "Sign in, then close the window",
        text: other
          ? `The window is open on your ${mac} at ${p.windowSite}. Sign in to ${site} there too. Closing the window sends the task on its way.`
          : `${p.windowSite ? site : "The window"} is open on your ${mac}. Closing ${p.windowSite ? "its window" : "it"} sends the task on its way.`,
        meta,
      };
    }
    case "again":
      return { stage, tone: "warn", title: `${site} is still signed out`, text: `The ${p.inApp ? "sign-in" : "window"} closed, but the task still sees the sign-in page.`, meta: waiting };
    default:
      return { stage, tone: "warn", title: `Sign in to ${site}`, text: `The task needs your login in the ${p.browserName} browser. It carries on when you ${p.inApp ? "are signed in" : "close the window"}.`, meta: waiting };
  }
}
