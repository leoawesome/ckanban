// "Continue on Codex" buttons: hand a ticket paused at its usage limit to another AI, in a new chat that starts with a
// summary (POST /handoff). Used by the drawer's limit banner and the feature's Paused row. A ticket that used Claude in
// Chrome or Connections first gets a confirm saying the new AI can't use them.
import { useEffect, useState } from "react";
import { api, NotStarted, type HandoffInfo } from "../../lib/api";
import type { ProviderId } from "../../lib/models";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { toast } from "../../components/toast";
import { handoffChoices, lostTools, toolsWarning, type HandoffChoice } from "./handoffText";

/** GET /handoff for one ticket, loaded again when `key` changes (its limit, status or AI). null until it answers or when off. */
export function useHandoffInfo(slug: string, ticketId: string, on: boolean, key: string): HandoffInfo | null {
  const [info, setInfo] = useState<HandoffInfo | null>(null);
  useEffect(() => {
    if (!on) {
      setInfo(null);
      return;
    }
    let live = true;
    api.handoffInfo(slug, ticketId).then((i) => live && setInfo(i), () => live && setInfo(null));
    return () => {
      live = false;
    };
  }, [slug, ticketId, on, key]);
  return info;
}

/** Hand the ticket to `to` now; a toast says it started. Throws the server's plain words on a refusal. */
export async function handOff(slug: string, ticketId: string, to: ProviderId, name: string): Promise<void> {
  await api.handoff(slug, ticketId, to);
  toast(`Handed off to ${name}. It starts now with a summary of the work so far.`);
}

/**
 * The buttons, one per AI that is set up (handoffChoices). primary: the first one that can be tapped is the filled
 * button (the banner); off in the Paused row. small: .btn.small.
 */
export function HandoffButtons({ slug, ticketId, info, short = false, primary = false, small = false, onError, onDone }: {
  slug: string; ticketId: string; info: HandoffInfo | null; short?: boolean; primary?: boolean; small?: boolean;
  onError: (msg: string) => void;
  /** After a hand-off started (the Paused row reloads the feature status). */
  onDone?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<HandoffChoice | null>(null);
  const choices = handoffChoices(info, Date.now(), short);
  if (!choices.length) return null;
  const firstOn = primary ? choices.find((c) => !c.disabled)?.id : undefined;
  const go = async (c: HandoffChoice) => {
    setBusy(true);
    try {
      await handOff(slug, ticketId, c.id, c.name);
      onDone?.();
    } catch (e) {
      if (!(e instanceof NotStarted)) onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const lost = info ? lostTools(info) : null;
  const warn = ask && lost ? toolsWarning(ask.name, lost) : null;
  return (
    <>
      {choices.map((c) => (
        <button key={c.id} type="button" className={`btn${c.id === firstOn ? " primary" : ""}${small ? " small" : ""} handoff-btn`}
          disabled={busy || c.disabled} aria-disabled={c.disabled || undefined} title={c.title}
          onClick={(e) => {
            e.stopPropagation();
            if (lost) setAsk(c);
            else void go(c);
          }}>
          {c.label}
        </button>
      ))}
      {ask && warn && (
        <ConfirmDialog title={warn.title} confirmLabel={warn.confirm} busyLabel="Handing off…" tone="primary"
          onCancel={() => setAsk(null)}
          onConfirm={async () => {
            await handOff(slug, ticketId, ask.id, ask.name);
            setAsk(null);
            onDone?.();
          }}>
          <p>{warn.body}</p>
        </ConfirmDialog>
      )}
    </>
  );
}
