// What the strip over the message box says about a question that a usage limit or a sign-out stopped: what to do, now.
import { useEffect, useState } from "react";
import { api, onReconnect, subscribe } from "../../lib/api";
import type { Unsent } from "../quickchat/accountBlock";

/** So long after the end the server still sends the message by itself (`GOES_ON_MS` in quickchat/service/page.rs). */
const GOES_ON_MS = 120_000;
/** The longest a browser's timer can wait. */
const MAX_WAIT = 2 ** 31 - 1;

/** Whether Claude's sign-in is back while a chat that runs on it shows that it was signed out. */
function useSignedIn(watch: boolean): boolean {
  const [back, setBack] = useState(false);
  useEffect(() => {
    if (!watch) return;
    const take = (s: { status: { checked: boolean; loggedIn: boolean | null } }) => setBack(s.status.checked && s.status.loggedIn === true);
    const load = () => { api.claudeSignIn().then(take).catch(() => {}); };
    load();
    const offReconnect = onReconnect(load);
    const off = subscribe((e) => { if (e.type === "claude-signin.updated") take(e.state); });
    return () => {
      setBack(false);
      off();
      offReconnect();
    };
  }, [watch]);
  return back;
}

/** The server's sentence, while it still holds, with what the user has to do. `goesOn`: the message is sent by itself, so there is nothing to do. */
export function useHeldWords(kept: Unsent | null, claude: boolean, waiting: number): { text: string; goesOn: boolean } {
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
  const signedIn = useSignedIn(claude && code === "account-signed-out");
  if (signedIn) return { text: "Claude is signed in again. Press Try again.", goesOn: false };
  if (Number.isNaN(ends)) return { text: error, goesOn: promised };
  if (Date.now() >= ends) return { text: "The limit should be over. Press Try again.", goesOn: false };
  if (!promised) return { text: `${error} Then press Try again.`, goesOn: false };
  return { text: `${error} ${waiting ? "Your messages go on by themselves then." : "Your message goes on by itself then."}`, goesOn: true };
}
