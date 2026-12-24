import { useEffect, useRef, useState } from "react";
import { toast } from "../../components/toast";
import { isStandalone } from "../helper/push";
import { sharedFields, sharedInto } from "./newTicketText";
import type { TicketMode } from "../../lib/api";
import { dropDraft, dropShare, readDraft, stored, sweepDrafts, sweepShares, takeShare, type Draft, type Lost, type Shared, type SharedFiles } from "./shareIn";

const WAITING = "ckanban.share";
const session = stored(() => sessionStorage);
/** The user's unsaved ticket as it was. */
const own = (d: Draft): SharedForm => ({ ...d, shared: d.outside ? { pictures: [], left: [] } : undefined });

/**
 * The id in the address, once: it moves to the tab's own storage, so signing in or making a first board doesn't lose it.
 * Only in the installed app, the one place Android's Share opens: in a normal tab any website can send a share here and
 * have the user's next clicks land on the form, so there it is deleted unread. (The worker drops most of those before.)
 */
function arrived(): string | null {
  const q = new URLSearchParams(location.search);
  const id = q.get("share");
  const app = isStandalone();
  if (id !== null) {
    if (app) session.set(WAITING, id);
    else {
      void dropShare(id).catch(() => {});
      toast("Share works from the installed app", { tone: "error" });
    }
    q.delete("share");
    history.replaceState(history.state, "", location.pathname + (q.size ? `?${q}` : "") + location.hash);
  }
  if (!app) session.set(WAITING, null);
  return session.get(WAITING);
}

export type SharedForm = { title: string; body: string; files?: string; mode?: TicketMode; shared?: SharedFiles; lost?: Lost };

/**
 * A share waiting for this page: `open` shows New ticket (on `board`, when an unsaved ticket was being written there)
 * with `form` filled in, once `ready` (a board is shown and no New ticket is open). `ask`: an unsaved ticket was cut off
 * by the share, so the user picks what to do with both. `carry`: the form as it is now, for the one another board opens
 * in its place (its Board field); with `shared` in it that one says where it came from and waits its second anew.
 * `done`: the form closed.
 */
export function useShareIn(ready: boolean, open: (board?: string) => void) {
  const [form, setForm] = useState<SharedForm | null>(null);
  const [asking, setAsking] = useState<{ draft: Draft; shared: Shared } | null>(null);
  const show = useRef(open);
  show.current = open;
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    const waiting = arrived();
    setId(waiting);
    if (!waiting) setSettled(true);
    // What a New ticket was cut off with waits for the next one there (NewTicketDialog).
    sweepDrafts();
    void sweepShares().catch(() => {});
  }, []);
  // Looked at the address, and anything shared was taken: until then no other form opens by itself.
  const [settled, setSettled] = useState(false);
  const taking = useRef(false);
  useEffect(() => {
    if (!id || !ready || taking.current) return;
    taking.current = true;
    session.set(WAITING, null);
    const draft = readDraft();
    void takeShare(id).catch(() => null).then((shared) => {
      setSettled(true);
      if (!shared) toast("What you shared didn't arrive. Share it again.", { tone: "error" });
      if (draft && shared) return setAsking({ draft, shared });
      if (!draft && !shared) return;
      if (draft) dropDraft(draft);
      setForm(draft ? own(draft) : { ...sharedFields(shared!), shared: shared! });
      show.current(draft?.profile);
    });
  }, [id, ready]);
  const answer = (add: boolean) => {
    const { draft, shared } = asking!;
    // Only now: leaving the app without an answer must keep the words (the next New ticket offers them).
    dropDraft(draft);
    setAsking(null);
    setForm(add ? { ...draft, ...sharedInto(draft, shared), shared } : own(draft));
    show.current(draft.profile);
  };
  return {
    form, settled: settled && !asking,
    ask: asking && { title: asking.draft.title.trim(), add: () => answer(true), keep: () => answer(false) },
    carry: (now: SharedForm & { shared: SharedFiles }) => setForm(now),
    done: () => setForm(null),
  };
}

/** How long a shared form must have been in front before its buttons work. */
const SETTLE_MS = 1000;

/**
 * Whether the form's buttons may work. For a shared form only after it has been in front for a second: a website that
 * sent the form could otherwise swap its own page for the board under a click the user had already begun.
 */
export function useSettled(shared: boolean): boolean {
  const [settled, setSettled] = useState(!shared);
  useEffect(() => {
    if (!shared) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const away = () => { clearTimeout(timer); timer = undefined; setSettled(false); };
    const front = () => { away(); timer = setTimeout(() => setSettled(true), SETTLE_MS); };
    // A window that never said it came to the front: the first touch starts the second.
    const touch = () => { if (!timer) front(); };
    if (document.hasFocus()) front();
    window.addEventListener("focus", front);
    window.addEventListener("blur", away);
    window.addEventListener("pointerdown", touch, true);
    window.addEventListener("keydown", touch, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", front);
      window.removeEventListener("blur", away);
      window.removeEventListener("pointerdown", touch, true);
      window.removeEventListener("keydown", touch, true);
    };
  }, [shared]);
  // Emptied (Start empty): nothing shared is left in it.
  return settled || !shared;
}
