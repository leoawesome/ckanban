import type { McpServer } from "../../lib/api/types/connections";
import { canLogin } from "./claudeSignIn";

/** What the connect box (ConnectBox.tsx) shows. */
export type ConnectBoxState =
  | "connected" // answered: connected, Claude carries on
  | "skipped" // answered: the user skipped it
  | "carried" // closed: the user wrote in the chat while it waited, so Claude wasn't told
  | "old" // unanswered, a newer connect box replaced it
  | "external"
  | "loading" // Claude's tools aren't listed yet
  | "missing" // the tool isn't in Connections (any more)
  | "cant" // it can't be fixed by signing in (a program on this Mac, or waiting for an approval)
  | "ready" // connected already, but this box hasn't told Claude yet: Carry on
  | "signing" // a sign-in is under way
  | "failed" // the last sign-in didn't finish
  | "asking";

/**
 * The box's state from its answer, the live tool list and what this box started. `signing`: the user clicked Connect
 * in this box (and hasn't cancelled). Only that sign-in tells Claude by itself once the tool is connected: a box seen
 * later (a done ticket's old chat) never starts a run on its own.
 */
export function connectBoxState(o: {
  answered?: { state: "connected" | "skipped" | "carried" } | null;
  old?: boolean;
  servers: McpServer[] | null;
  service: string;
  signing: boolean;
}): ConnectBoxState {
  if (o.answered) return o.answered.state;
  if (o.old) return "old";
  if (/^claude\.ai\s/i.test(o.service)) return "external";
  if (!o.servers) return "loading";
  const s = o.servers.find((x) => x.name === o.service);
  if (s?.scope === "claude.ai") return "external";
  if (!s) return "missing";
  if (s.status === "connected") return "ready";
  if (s.login?.state === "waiting" || o.signing) return "signing";
  if (!canLogin(s) || s.status === "pending") return "cant";
  if (s.login?.state === "failed") return "failed";
  return "asking";
}

export function reasonSentence(reason: string): string {
  const r = reason.trim();
  if (!r) return "";
  const s = r.charAt(0).toUpperCase() + r.slice(1);
  return /[.!?…][)"'”’]*$/.test(s) ? s : `${s}.`;
}
