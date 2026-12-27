// What the strip over the message box says about a question that a usage limit or a sign-out stopped: what to do, now.
import { useEffect, useState } from "react";
import { api, onReconnect, subscribe, type ClaudeSignInState, type RunsOn } from "../../lib/api";
import type { Unsent } from "../quickchat/accountBlock";
import { clockTime } from "../usage/limitText";

/** So long after the end the server still sends the message by itself (`GOES_ON_MS` in quickchat/service/page.rs). */
const GOES_ON_MS = 120_000;
/** The longest a browser's timer can wait. */
const MAX_WAIT = 2 ** 31 - 1;

/** Whether Claude's sign-in is back while a chat that runs on it shows that it was signed out, at `since` when known: a check from before says nothing. */
function useSignedIn(watch: boolean, since?: string): boolean {
  const [back, setBack] = useState(false);
  useEffect(() => {
    if (!watch) return;
    const take = ({ status: s }: Pick<ClaudeSignInState, "status">) => setBack(s.checked && s.loggedIn === true && (!since || Date.parse(s.checkedAt ?? "") > Date.parse(since)));
    const load = () => { api.claudeSignIn().then(take).catch(() => {}); };
    load();
    const offReconnect = onReconnect(load);
    const off = subscribe((e) => { if (e.type === "claude-signin.updated") take(e.state); });
    return () => {
      setBack(false);
      off();
      offReconnect();
    };
  }, [watch, since]);
  return back;
}

/** The strip's sentence. `goesOn`: the message is sent by itself, so there is nothing to do; `when`: what the messages behind it wait for. */
export interface HeldWords { text: string; goesOn: boolean; when: string }

const PRESS = "goes after Try again";

/** The server's sentence, while it still holds, with what the user has to do. `on`: what the teammate runs on now. */
export function useHeldWords(kept: Unsent | null, on: Pick<RunsOn, "ai" | "aiName"> | undefined, waiting: number): HeldWords {
  const { code, until, error = "" } = kept?.info ?? {};
  const promised = !!kept?.info.goesOn && !!until;
  const ends = code === "account-out" && until ? Date.parse(until) + (promised ? GOES_ON_MS : 0) : NaN;
  const [, look] = useState(0);
  useEffect(() => {
    const left = ends - Date.now();
    if (!(left > 0)) return;
    const timer = setTimeout(() => look((n) => n + 1), Math.min(left + 50, MAX_WAIT));
    return () => clearTimeout(timer);
  }, [ends]);
  // What stopped the message was another AI's.
  const moved = !!kept?.info.provider && !!on && kept.info.provider !== on.ai;
  const signedIn = useSignedIn(!moved && on?.ai === "claude" && code === "account-signed-out", kept?.info.at);
  const press = (text: string): HeldWords => ({ text, goesOn: false, when: PRESS });
  if (moved && promised) return { text: `Now on ${on.aiName}. ${waiting ? "Your messages go" : "Your message goes"} on in a moment.`, goesOn: true, when: "goes on in a moment" };
  if (moved) return press(`Now on ${on.aiName}. Press Try again.`);
  if (signedIn) return press("Claude is signed in again. Press Try again.");
  if (Number.isNaN(ends)) return press(error);
  if (Date.now() >= ends) return press("The limit should be over. Press Try again.");
  if (!promised) return press(`${error} Then press Try again.`);
  return { text: `${error} ${waiting ? "Your messages go on by themselves then." : "Your message goes on by itself then."}`, goesOn: true, when: `goes on at ${clockTime(until)}` };
}

/** A refused message (`block`) over the box. `gone`: Claude is signed in again since. `held`: the message held before it
 *  keeps the strip with its Try again, since both wait for the same sign-in; `more`: what the strip says then of the new one. */
export function useRefusal(block: (Unsent & { inBox?: boolean }) | null, kept: Unsent | null, on: Pick<RunsOn, "ai"> | undefined, draft: string): { gone: boolean; held: boolean; more: string } {
  const out = block?.info.code === "account-signed-out";
  const held = out && kept?.info.code === "account-signed-out" && (!kept.info.provider || !on || kept.info.provider === on.ai);
  const gone = useSignedIn(out && !held && on?.ai === "claude", block?.info.at);
  return { gone, held, more: held && block.inBox && draft.trim() ? " Your new message is still in the box." : "" };
}
