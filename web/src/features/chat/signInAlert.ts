import { useEffect, useState } from "react";
import { api, type SignInInfo } from "../../lib/api";
import { helperApi } from "../helper/helper";
import { toast } from "../../components/toast";

/**
 * A sign-in alert's buttons (the alert card and its Details page): Open window brings the board browser's window up,
 * Signed in, carry on tells the waiting task to go on (the server then moves the alert to Handled). Both go through the
 * sign-in pause routes the task's own banner uses. When carry on fails (the pause is already over), `gone` holds the
 * server's words and the page offers Open task instead.
 */
export function useSignInActions(signIn: SignInInfo | null, board: string | null, ticketId: string | null, onCarriedOn: () => void) {
  const [busy, setBusy] = useState<"window" | "carry" | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  const ready = !!signIn && !!board && !!ticketId;
  const openWindow = async () => {
    if (!ready || busy) return;
    setBusy("window");
    try {
      const r = await api.signInPauseOpen(signIn!.browserId, board!, ticketId!);
      toast(r.message, { tone: "ok" });
    } catch (e) {
      toast(plainError(e), { tone: "error" });
    } finally {
      setBusy(null);
    }
  };
  const carryOn = async () => {
    if (!ready || busy) return;
    setBusy("carry");
    try {
      await api.signInPauseDone(signIn!.browserId, board!, ticketId!);
      toast("Carrying on: the task picks up where it stopped.", { tone: "ok" });
      onCarriedOn();
    } catch (e) {
      setGone(plainError(e));
    } finally {
      setBusy(null);
    }
  };
  return { busy, gone, openWindow, carryOn };
}

/** The server's message; a bare status line ("409 Conflict", no words from the server) becomes plain words. */
export function plainError(e: unknown): string {
  const text = ((e as Error)?.message ?? "").replace(/^error:\s*/i, "").trim();
  return !text || /^\d{3}\b/.test(text) ? "This task isn't waiting for a sign-in any more." : text;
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
