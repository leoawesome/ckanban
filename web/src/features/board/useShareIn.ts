import { append, boxAt, boxKey, holders, moveBox, MOVE_SHARE, placeShare, RETRY_SHARE, sharedLabel, splitBox, writeBox } from "./sharedDraft";
import { withBoxes, deliver, pickPath, pin, type Picked } from "./shareDelivery";
import { useEffect, useRef, useState } from "react";
import { toast } from "../../components/toast";
import { isStandalone } from "../helper/push";
import { outsideText, sharedFields, sharedInto } from "./newTicketText";
import type { ChatPageState, TicketMode } from "../../lib/api";
import { dropDraft, dropShare, readDraft, stored, KEEP_MS, sweepDrafts, waitingShares, expired, shareCache, takeShare, type Draft, type Lost, type Shared, type SharedFiles } from "./shareIn";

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

type Options = { page: ChatPageState | null; board?: string; down: boolean; chat: (bot: string) => void };
type Arrival = { id: string; shared: Shared; reselect?: boolean };
type Move = { key: string; bot: string; id: string; text: string };
const failure = (e: unknown) => toast(e instanceof Error ? e.message : "Couldn't keep the share. Try again.", { tone: "error" });
export const ticketSnapshot = (id: string) => "ckanban.picked." + id;

export function useShareIn(ready: boolean, open: (board?: string) => void, options: Options) {
  const [form, setForm] = useState<SharedForm | null>(null);
  const [asking, setAsking] = useState<{ draft: Draft } | null>(null);
  const [item, setItem] = useState<Arrival | null>(null);
  const [move, setMove] = useState<Move | null>(null);
  const [queue, setQueue] = useState<string[] | null>(null);
  const [after, setAfter] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string[]>([]);
  const [paused, setPaused] = useState<string>();
  const release = useRef<(() => void) | null>(null);
  const page = options.page;
  const latestPage = useRef(page);
  latestPage.current = page;
  const board = options.board;
  const chats = page?.on ? page.chats : [];
  const hasBoard = board !== undefined;
  const id = queue?.[0];
  const online = ready && !options.down && !!page;
  const active = useRef(false);
  const next = () => {
    active.current = false;
    session.set(WAITING, null);
    setItem(null);
    setAsking(null);
    setQueue(q => q?.slice(1) ?? []);
    release.current?.();
    release.current = null;
  };

  const defer = (id: string, e: unknown) => {
    failure(e);
    setFailed(ids => [...new Set([...ids, id])]);
    next();
  };

  useEffect(() => {
    const waiting = arrived();
    sweepDrafts();
    if (!isStandalone()) { setQueue([]); return; }
    let live = true;
    void waitingShares().catch(e => { failure(e); return []; }).then(ids => {
      if (live) {
        setAfter(ids.length === 16 ? ids.at(-1) : undefined);
        setQueue([...new Set(waiting ? [waiting, ...ids] : ids)]);
      }
    });
    return () => { live = false; release.current?.(); };
  }, []);

  useEffect(() => {
    if (!after || id) return;
    void waitingShares(after).then(ids => {
      setAfter(ids.length === 16 ? ids.at(-1) : undefined);
      setQueue(ids);
    }).catch(failure);
  }, [after, id]);

  useEffect(() => {
    const change = (e: Event) => setMove((e as CustomEvent<Move>).detail);
    const retry = (e: Event) => {
      if (!isStandalone()) return;
      const retryId = (e as CustomEvent<string>).detail;
      setQueue(q => [...new Set([...q ?? [], retryId])]);
    };
    window.addEventListener(MOVE_SHARE, change);
    window.addEventListener(RETRY_SHARE, retry);
    return () => {
      window.removeEventListener(MOVE_SHARE, change);
      window.removeEventListener(RETRY_SHARE, retry);
    };
  }, []);

  useEffect(() => {
    if (!item || item.reselect || busy) return;
    const remaining = parseInt(item.id, 10) + KEEP_MS - Date.now();
    const timer = setTimeout(() => {
      void dropShare(item.id).then(next, e => defer(item.id, e));
      toast("The share expired. Share it again.", { tone: "error" });
    }, Math.max(0, remaining));
    return () => clearTimeout(timer);
  }, [item, busy]);

  const finishChat = async (id: string, shared: Shared, pick: { key: string; bot: string; placed?: boolean }) => {
    const available = () => {
      const current = latestPage.current;
      return current?.on && current.home && boxKey(current.home, pick.bot) === pick.key && current.chats.some(c => c.bot === pick.bot);
    };
    if (!pick.placed) {
      const placed = await withBoxes(() => {
        // The window may have died between writing the box and recording placed.
        if (boxAt(pick.key).marks?.some(m => m.id === id)) return true;
        if (!available()) return false;
        placeShare(pick.key, id, shared);
        return true;
      });
      if (!placed) {
        // Forget the destination, but retain protection from one-hour expiry.
        await pin(id, { reselect: true });
        setItem({ id, shared, reselect: true });
        return;
      }
      await pin(id, { ...pick, placed: true });
    }
    if (!available()) throw new Error("That chat is unavailable. Your share is still in its message box. Try again when the chat is back.");
    const box = boxAt(pick.key);
    const mark = box.marks?.find(m => m.id === id);
    if (mark?.failed) { mark.failed = false; writeBox(pick.key, box); }
    setItem(null);
    if (mark) options.chat(pick.bot);
    else if (shared.left.length) toast("Left out: " + shared.left.join("; "), { tone: "error" });
    try {
      await deliver(id, pick.key, shared);
    } catch (e) {
      const box = boxAt(pick.key);
      const m = box.marks?.find(m => m.id === id);
      if (!m) return defer(id, e);
      m.failed = true;
      writeBox(pick.key, box);
      failure(e);
    }
    next();
  };

  const showTicket = (id: string, pick: Extract<Picked, { profile: string }>, shared: Shared) => {
    const saved = JSON.parse(localStorage.getItem(ticketSnapshot(id)) || "null") as SharedForm | null;
    setForm({ ...pick.form, ...saved, shared: { pictures: [], left: shared.left, delivery: { id, files: shared.pictures, parts: pick.parts, done: next } } });
    setItem(null);
    setAsking(null);
    open(pick.profile || undefined);
  };

  // A Web Lock lasts through the choice and the last durable write. Chrome releases it on page death.
  useEffect(() => {
    if (!id || !online || form || move || active.current) return;
    active.current = true;
    const claim = async (lock: unknown) => {
      if (!lock) { next(); return; }
      let unlock!: () => void;
      const held = new Promise<void>(resolve => { unlock = resolve; });
      release.current = unlock;
      const shared = await takeShare(id);
      if (!shared) {
        if (session.get(WAITING) === id) toast("What you shared didn't arrive. Share it again.", { tone: "error" });
        await dropShare(id);
        next();
        return;
      }
      const saved = await (await shareCache()).match(pickPath(id));
      const pick: Picked | null = saved ? await saved.json() : null;
      if (pick && "key" in pick) await finishChat(id, shared, pick);
      else if (pick && "profile" in pick) showTicket(id, pick, shared);
      else setItem({ id, shared, reselect: !!pick });
      await held;
    };
    const run = navigator.locks?.request ? navigator.locks.request("share:" + id, { ifAvailable: true }, claim) : claim(true);
    void run.catch(e => defer(id, e));
  }, [id, online, form, move]);

  const choose = async (bot?: string, add?: boolean) => {
    if (busy || !online) return;
    if (bot && (!page?.home || !chats.some(c => c.bot === bot))) return;
    if (!bot && !hasBoard) return;
    setBusy(true);
    try {
      if (move) {
        const src = boxAt(move.key);
        if (src.v !== move.text || src.marks?.at(-1)?.id !== move.id) throw new Error("The message changed. Open Change again.");
        if (bot && page?.home) {
          const to = boxKey(page.home, bot);
          await withBoxes(() => {
            if (boxAt(move.key).v !== move.text) throw new Error("The message changed. Open Change again.");
            moveBox(move.key, to);
          });
          options.chat(bot);
        } else {
          const draft = asking?.draft ?? readDraft();
          if (draft && add === undefined) { setAsking({ draft }); return; }
          if (draft && !add) setForm(own(draft));
          else {
            const { stay, text } = splitBox(src);
            const initial = { ...draft, title: draft?.title ?? "", body: append(draft?.body ?? "", text), shared: { pictures: [], left: [] } };
            setForm(initial);
            writeBox(move.key, stay);
          }
          if (draft) dropDraft(draft);
          open(draft?.profile);
        }
        setAsking(null);
        setMove(null);
        return;
      }
      if (!item) return;
      const { id, shared } = item;
      if (!item.reselect && expired(id)) { await dropShare(id); next(); failure(new Error("The share expired. Share it again.")); return; }
      if (bot && page?.home) {
        const pick = { bot, key: boxKey(page.home, bot) };
        await pin(id, pick);
        await finishChat(id, shared, pick);
        return;
      }
      const draft = asking?.draft ?? readDraft();
      if (draft && add === undefined) { setAsking({ draft }); return; }
      if (draft && !add) {
        await dropShare(id);
        dropDraft(draft);
        setForm(own(draft));
        open(draft.profile);
        next();
        return;
      }
      const fields = draft ? sharedInto(draft, shared) : sharedFields(shared);
      const parts = holders(shared.pictures);
      const initial = { ...fields, files: draft?.files ?? "", lost: draft?.lost };
      for (const p of parts) {
        if (p.token.startsWith("!")) initial.body = append(initial.body, p.token);
        else initial.files = append(initial.files, p.token);
      }
      const pick = { profile: draft?.profile ?? board ?? "", form: initial, parts };
      await pin(id, pick);
      if (draft) dropDraft(draft);
      showTicket(id, pick, shared);
    } catch (e) {
      if (move) { failure(e); setMove(null); setAsking(null); }
      else if (item) defer(item.id, e);
    } finally { setBusy(false); }
  };
  useEffect(() => {
    if (item && page?.on === false && hasBoard && online && !asking && !move) {
      if (item.reselect) toast("That chat is unavailable. Your share is here in New ticket.");
      void choose();
    }
  }, [item, page?.on, hasBoard, online, asking, move]);

  const mark = move && boxAt(move.key).marks?.at(-1);
  const shared = item?.shared;
  const words = shared ? [...new Set([shared.text, shared.url, shared.title].map(outsideText).filter(Boolean))] : [];
  const names = shared?.pictures.map(f => f.name) ?? [];
  const message = id && options.down ? "What you shared waits on this phone for up to an hour. The picker opens when the board answers."
    : item && online && !chats.length && !hasBoard ? "Add a teammate or a board first. What you shared waits on this phone for up to an hour." : "";
  return {
    form, message, settled: !!queue && !id && !after && !asking,
    retry: failed.length ? () => {
      setQueue(q => [...new Set([...q ?? [], ...failed])]);
      setFailed([]);
    } : undefined,
    resume: paused && !form && !asking && !item && !id ? () => {
      setQueue([paused]);
      setPaused(undefined);
    } : undefined,
    putAway: () => {
      const delivery = form?.shared?.delivery;
      if (delivery && release.current) {
        setPaused(delivery.id);
        next();
      }
      setForm(null);
    },
    picker: !asking && online && !message && (move || (item && page?.on)) ? {
      chats, hasBoard, busy, reselect: item?.reselect, current: move?.bot, names: mark ? [sharedLabel(mark)] : [...names, ...words],
      file: mark?.parts[0]?.name ?? names[0], left: shared?.left ?? [], choose, close: () => setMove(null),
      discard: async () => { if (item) { await dropShare(item.id); next(); } },
    } : null,
    ask: asking && {
      busy, title: asking.draft.title.trim(),
      add: () => choose(undefined, true), keep: () => choose(undefined, false),
      dismiss: () => {
        if (busy) return;
        setAsking(null);
        if (!move && !page?.on) next();
      },
    },
    carry: (now: SharedForm & { shared: SharedFiles }) => setForm(now),
    done: () => {
      const delivery = form?.shared?.delivery;
      if (delivery && release.current) {
        localStorage.removeItem(ticketSnapshot(delivery.id));
        void dropShare(delivery.id).then(next, e => defer(delivery.id, e));
      }
      setForm(null);
    },
  };
}

/** How long a shared form must have been in front before its buttons work. */
const SETTLE_MS = 1000;

/**
 * Whether the form's buttons may work. For a shared form only after it has been in front for a second: a website that
 * sent the form could otherwise swap its own page for the board under a click the user had already begun.
 */
export function useSettled(shared: boolean, id?: string): boolean {
  const [settled, setSettled] = useState<string | null>(null);
  useEffect(() => {
    if (!shared) { setSettled(null); return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const away = () => { clearTimeout(timer); timer = undefined; setSettled(null); };
    const front = () => { away(); timer = setTimeout(() => setSettled(id ?? ""), SETTLE_MS); };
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
  }, [shared, id]);
  // Emptied (Start empty): nothing shared is left in it.
  return !shared || settled === (id ?? "");
}
