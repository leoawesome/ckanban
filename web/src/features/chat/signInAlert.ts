import { useEffect, useState } from "react";
import { api, subscribe, type SignInInfo, type SignInPause } from "../../lib/api";
import { helperApi } from "../helper/helper";
import { heldFor } from "../helper/Needs";
import { toast } from "../../components/toast";
import { machine } from "../../lib/host";
import { pauseOf, signInInApp } from "../webview/AppBrowser";
import { signInWords, type SignInWords } from "../browsers/signInWords";
import { carryOnFailure } from "./signInAlertText";

/** No wait to be found: the board says so, as before. */
const NO_PAUSE = { inApp: false, browser: "", url: null, site: null, siteName: "" };

/** The waiting task's sign-in as it stands now (its window queued, open or closing), kept up to date by the board. */
function useTaskPause(board: string | null, ticketId: string | null, browserId: string | null): SignInPause | null {
  const [pause, setPause] = useState<SignInPause | null>(null);
  useEffect(() => {
    if (!board || !ticketId || !browserId) return;
    let live = true;
    const take = (p: SignInPause | null | undefined) => live && setPause(p?.browser === browserId ? p : null);
    api.ticket(board, ticketId).then((t) => take(t.signInPause), () => {});
    const off = subscribe((e) => { if (e.type === "ticket.updated" && e.profile === board && e.ticket.id === ticketId) take(e.ticket.signInPause); });
    return () => { live = false; off(); };
  }, [board, ticketId, browserId]);
  return pause;
}

/**
 * A sign-in alert's one button (the alert card and its Details page), the same as on the task's own banner: Sign in,
 * then I'm signed in while the window is open, or Cancel while it waits for a working task; `words` says so once the
 * window was asked for. When the task no longer waits (404), `gone` holds the server's words and the page offers Open
 * task instead; any other failure puts its words in `failed` and keeps the button, so the user can try again.
 */
export function useSignInActions(signIn: SignInInfo | null, board: string | null, ticketId: string | null, onCarriedOn: () => void) {
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const pause = useTaskPause(board, ticketId, signIn?.browserId ?? null);
  const all: SignInWords | null = pause && signInWords(pause, machine(), heldFor(pause.since));
  const stage = all?.stage ?? "need";
  const act = async () => {
    if (!signIn || !board || !ticketId || busy) return;
    setBusy(true);
    setFailed(null);
    try {
      if (stage === "queued") await api.cancelBoardBrowserWindow(signIn.browserId);
      else if (stage === "open") {
        await api.signInPauseDone(signIn.browserId, board, ticketId);
        toast("Carrying on: the task picks up where it stopped.", { tone: "ok" });
        onCarriedOn();
      } else if (!signInInApp(pause ?? await pauseOf(board, ticketId, signIn.browserId) ?? NO_PAUSE)) await api.signInPauseOpen(signIn.browserId, board, ticketId);
    } catch (e) {
      const f = carryOnFailure(e);
      (f.gone ? setGone : setFailed)(f.text);
    } finally {
      setBusy(false);
    }
  };
  const label = stage === "queued" ? "Cancel" : stage === "closing" ? "Carrying on…" : stage === "open" ? "I'm signed in" : busy ? "Opening…" : stage === "again" ? "Try again" : "Sign in";
  return { busy, gone, failed, act, label, primary: stage !== "queued", off: busy || stage === "closing", words: stage === "need" ? null : all };
}

/**
 * The sign-in details of an alert card: the card's own `signIn`, or, from a server that leaves it off the card, the
 * alert's message (its newest one, else its first). null until known, or when neither carries it.
 */
export function useCardSignIn(card: { id: string; firstId: string; signIn?: SignInInfo | null }, wanted: boolean): SignInInfo | null {
  const [fetched, setFetched] = useState<SignInInfo | null>(null);
  const own = card.signIn ?? null;
  useEffect(() => {
    if (!wanted || own) return;
    let live = true;
    (async () => {
      for (const id of [...new Set([card.id, card.firstId])]) {
        const m = await helperApi.message(id).catch(() => null);
        if (m?.signIn) {
          if (live) setFetched(m.signIn);
          return;
        }
      }
    })();
    return () => { live = false; };
  }, [wanted, own, card.id, card.firstId]);
  return own ?? fetched;
}
