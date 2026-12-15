// The board area drawn by a look (contracts/looks.md). The look runs in the locked-down frames of frame.ts; this
// component loads its page, feeds it the kit's messages (kit.ts) and does what it asks (open a ticket, its chat, the
// Inbox, the New ticket window; a built-in look may also move a Backlog ticket, lookMove.ts, and page through Done). A look that doesn't say "ready" in time or fails before that gives the plain board back, with a short note
// over it; so does a look that needs a newer kit, and one that hung the page the last time it started (lookChoice's
// starting mark), until the user taps Try again. A look that tries to leave its page is switched off (switchOffLook):
// in Chrome it may already have sent something out, so it only starts again when the user picks it in Looks.
// A look that isn't built in runs only after the user allowed its exact page on this device (lookTrust.ts): until
// then the plain board shows with a note, Use it and Not now, and no frame is made.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { onShip } from "../ship/shipEvents";
import { useClaudeName } from "../avatar/AvatarFace";
import type { InboxItem, Status, Ticket } from "../../lib/api";
import { BUILTIN_LOOKS } from "./builtin";
import { hostDocument, LOOK_ALLOW, LOOK_SANDBOX } from "./frame";
import { planLookMove } from "./lookMove";
import { buildSnapshot, diffEvents, isMoveAsk, isPageAsk, KIT_VERSION, LIMITS, movedAnswer, PAGED_IDS, pageOf, pageOffset, pagedAnswer, pagedRefused, readRequest, shipEvent, THEME_TOKENS, type EventMemory, type KitEvent, type KitTheme } from "./kit";
import { BOARD, dismissSwitchedOff, hungLastTime, markFellBack, markStarted, markStarting, parseKey, pickLook, switchOffLook, useSwitchedOff, type LookKey } from "./lookChoice";
import { readLook } from "./looksApi";
import { allowedState, allowLook, hashPage } from "./lookTrust";
import { useNewestDone } from "./useNewestDone";
import { useLookPictures } from "./useLookPictures";

/** How long a look has to say "ready" before the plain board comes back. */
export const READY_MS = 5000;
/** At most one open request a second (a look can't flood the board with windows). */
const OPEN_GAP_MS = 1000;
/** At most one move this often (a drag ends in one move; a look can't fire a burst of them). */
const MOVE_GAP_MS = 300;
/** The shape of a ticket id (kit.ts readRequest checks the same). */
const ID_LIKE = /^[A-Za-z0-9_-]{1,64}$/;
/** Board messages are sent at most this often (a burst of live updates becomes one). */
const SEND_GAP_MS = 250;

type Loaded = { name: string; kit: number; html: string };
type State =
  | { kind: "loading" }
  | { kind: "running"; look: Loaded; ready: boolean }
  /** A look that isn't built in, not allowed on this device for this page yet: no frame until Use it. */
  | { kind: "ask"; look: Loaded; hash: string; changed: boolean }
  | { kind: "failed"; name: string; why: string; hung?: boolean }
  | { kind: "newer"; name: string; kit: number };

/** The board's colours as a look gets them; changes when the user switches light or dark. */
function useBoardTheme(): KitTheme {
  const read = (): KitTheme => {
    const css = getComputedStyle(document.documentElement);
    const colors: Record<string, string> = {};
    for (const t of THEME_TOKENS) colors[t] = css.getPropertyValue(`--${t}`).trim();
    return { mode: document.documentElement.dataset.theme === "dark" ? "dark" : "light", colors, font: getComputedStyle(document.body).fontFamily };
  };
  const [theme, setTheme] = useState(read);
  useEffect(() => {
    const mo = new MutationObserver(() => setTheme((was) => {
      const now = read();
      return JSON.stringify(now) === JSON.stringify(was) ? was : now;
    }));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style", "class"] });
    return () => mo.disconnect();
  }, []);
  return theme;
}

async function loadLook(key: LookKey): Promise<Loaded & { found: boolean }> {
  const k = parseKey(key);
  if (k.source === "builtin") {
    const b = BUILTIN_LOOKS.find((l) => l.id === k.id);
    if (!b) return { found: false, name: k.id, kit: KIT_VERSION, html: "" };
    return { found: true, name: b.name, kit: b.kit, html: await b.load() };
  }
  if (k.source === "user") {
    const p = await readLook(k.id);
    return { found: true, name: p.name, kit: p.kit, html: p.html };
  }
  return { found: false, name: "Board", kit: KIT_VERSION, html: "" };
}

export interface LookViewProps {
  lookKey: LookKey;
  board: string;
  boardName: string;
  /** The board's loaded tickets (the page's list; only Done's first page is asked for on top: useNewestDone.ts). */
  tickets: Ticket[];
  doneUnloaded: number;
  inbox: InboxItem[];
  onOpenTicket: (id: string) => void;
  onOpenInbox: () => void;
  /** Kit 3: the board's New ticket window. */
  onNewTicket?: () => void;
  /** Kit 3, built-in looks only: the board's own move (useCardMoves.tsx), with its undo and confirm. */
  onMove?: (id: string, status: Status, order: number) => void;
  /** A page of this board's Done column from the server: the first one for every look's newest shipped
   *  (useNewestDone.ts), and kit 5's `page`, built-in looks only (one request per page asked). */
  donePage?: (offset: number, limit: number) => Promise<{ tickets: Ticket[]; doneTotal: number }>;
  /** A board window (a ticket, New ticket) is open over the look. When one the look opened closes, a look that isn't
   *  built in may open again on its next tap. */
  windowOpen?: boolean;
  onOpenLooks: () => void;
  /** The plain board, shown when the look can't run. */
  fallback: ReactNode;
}

export function LookView(p: LookViewProps) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<State>({ kind: "loading" });
  const frame = useRef<HTMLIFrameElement>(null);
  const theme = useBoardTheme();
  const claudeName = useClaudeName();
  const running = state.kind === "running";
  const ready = running && state.ready;
  const pictures = useLookPictures(running, theme.colors);

  // Load the look's page.
  useEffect(() => {
    let live = true;
    setState({ kind: "loading" });
    const key = p.lookKey;
    loadLook(key).then(async (l) => {
      if (!live) return;
      if (attempt === 0 && hungLastTime(key)) {
        setState({ kind: "failed", name: l.name, why: "It stopped answering the last time the board opened, so it wasn't started again.", hung: true });
      } else if (!l.found) setState({ kind: "failed", name: l.name, why: "This look isn't here any more." });
      else if (l.kit > KIT_VERSION) setState({ kind: "newer", name: l.name, kit: l.kit });
      else if (parseKey(key).source !== "builtin") {
        // Not built in: it runs only if this device allowed this exact page (the hash is of the html the frame gets).
        const hash = await hashPage(l.html);
        if (!live) return;
        const allowed = allowedState(key, hash);
        if (allowed === "yes") setState({ kind: "running", look: l, ready: false });
        else setState({ kind: "ask", look: l, hash, changed: allowed === "changed" });
      } else setState({ kind: "running", look: l, ready: false });
    }).catch((e: Error) => {
      if (live) setState({ kind: "failed", name: parseKey(p.lookKey).source === "user" ? (parseKey(p.lookKey) as { id: string }).id : "This look", why: e.message });
    });
    return () => { live = false; };
  }, [p.lookKey, attempt]);

  // The frame's page is made once per load (a new string would reload the frame).
  const srcDoc = useMemo(() => (state.kind === "running" ? hostDocument(state.look.html) : ""), [state.kind === "running" ? state.look : null]);

  // While the look starts, the starting mark is set (lookChoice): if the look hangs the page, the next load sees it.
  // Ready, a fallback, switching the look off or closing the page normally clear it.
  useEffect(() => {
    const k = p.lookKey;
    if (state.kind === "running" && !state.ready) {
      markStarting(k);
      const closed = () => markStarted(k);
      window.addEventListener("pagehide", closed);
      return () => { window.removeEventListener("pagehide", closed); markStarted(k); };
    }
    if (state.kind === "running" || state.kind === "newer" || (state.kind === "failed" && !state.hung)) markStarted(k);
  }, [state, p.lookKey]);

  // The plain board showing in its place: the header shows the board's own search again (App.tsx).
  const fell = state.kind === "failed" || state.kind === "newer" || state.kind === "ask";
  useEffect(() => {
    markFellBack(p.lookKey, fell);
    return () => markFellBack(p.lookKey, false);
  }, [fell, p.lookKey]);

  // Not ready in time: back to the board.
  useEffect(() => {
    if (state.kind !== "running" || state.ready) return;
    const name = state.look.name;
    const t = setTimeout(() => setState({ kind: "failed", name, why: `It didn't say it was ready within ${READY_MS / 1000} seconds.` }), READY_MS);
    return () => clearTimeout(t);
  }, [state]);

  // What the page holds now, for the look. Ids it may open: tickets the page holds, this board's Inbox items, the
  // snapshot's newest shipped (the page may not hold them), and (kit 5) the ids of the last Done pages the board sent
  // this look (at most PAGED_IDS). A move takes held tickets only.
  const pagedIds = useRef<string[]>([]);
  const held = useRef<(id: string) => boolean>(() => false);
  held.current = (id) => p.tickets.some((t) => t.id === id) || p.inbox.some((x) => x.profile === p.board && x.id === id);
  const recentIds = useRef<string[]>([]);
  const known = (id: string) => held.current(id) || recentIds.current.includes(id) || pagedIds.current.includes(id);
  /** A Done page is on its way: a look asks for one page at a time. */
  const paging = useRef<object | null>(null);
  const open = useRef(p);
  open.current = p;
  const lastOpen = useRef(0);
  const lastMove = useRef(0);
  /** The look opened a window that is still open (or about to): its close lets the look open again (frame.ts). */
  const lookOpened = useRef(false);
  const post = (m: unknown) => frame.current?.contentWindow?.postMessage(m, "*");
  const builtin = parseKey(p.lookKey).source === "builtin";

  // Messages from the frame: the look's requests (checked by readRequest), and the host's notes about the look.
  useEffect(() => {
    if (state.kind !== "running") return;
    const name = state.look.name;
    let live = true;
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const d = e.data as { from?: string; kind?: string; message?: string; data?: unknown; tap?: boolean; fresh?: boolean } | null;
      if (!d || typeof d !== "object") return;
      if (d.from === "host") {
        // Switched off for good (until picked again): this unmounts the look, and LookArea shows the note.
        if (d.kind === "reloaded") switchOffLook(open.current.lookKey, name);
        else if (d.kind === "error") setState((s) => (s.kind === "running" && !s.ready ? { kind: "failed", name, why: `It stopped with an error: ${String(d.message ?? "").slice(0, 160)}` } : s));
        return;
      }
      if (d.from !== "look") return;
      const now = Date.now();
      if (isMoveAsk(d.data)) {
        // Kit 4: every move gets an answer, so a look says what the board did (and puts a refused note back). The
        // answer echoes the look's own id and says the same for a ticket the board doesn't hold as for one it can't
        // move, so a look learns nothing new about the board from it.
        const ask = d.data as { id?: unknown; to?: unknown };
        const answer = (why: string | null) => post(movedAnswer(typeof ask.id === "string" && ID_LIKE.test(ask.id) ? ask.id : null, ask.to, why));
        // Built-in looks only (they come with the app): the board does what a drag on the board does, for a Backlog
        // ticket the page holds, into Backlog, Planning or Queued (lookMove.ts). It needs the tap or drag mark too.
        if (!builtin || !open.current.onMove) return answer("Only the looks that come with the app can move tickets.");
        if (d.tap !== true) return answer("Drag the note again: the board moves it only right after a tap or drag.");
        if (now - lastMove.current < MOVE_GAP_MS) return answer("That was too soon after the last move. Try again.");
        const r = readRequest(d.data, held.current);
        const m = r?.type === "move" ? planLookMove(r, open.current.tickets) : null;
        if (!m) return answer("The board can't move it there now.");
        lastMove.current = now;
        open.current.onMove(m.id, m.status, m.order);
        return answer(null);
      }
      if (isPageAsk(d.data)) {
        // Kit 5: every page ask gets an answer. Built-in looks only (an outside look sees no more of Done than the
        // snapshot's recent ones), one page at a time; each page is one server request, never the whole column.
        const page = pageOf(d.data);
        const get = open.current.donePage;
        if (!builtin || !get) return post(pagedRefused(page, "Only the looks that come with the app can page through Done."));
        const r = readRequest(d.data, held.current);
        if (r?.type !== "page") return post(pagedRefused(page, "That isn't a page of Done: ask for page 1 or later."));
        if (paging.current) return post(pagedRefused(r.page, "Still getting the last page. Ask again when it comes."));
        const mine = {};
        paging.current = mine;
        get(pageOffset(r.page), LIMITS.page).then((res) => {
          if (!live) return;
          const tickets = res.tickets.filter((t) => ID_LIKE.test(t.id) && t.status === "done").slice(0, LIMITS.page);
          // Their ids open like the snapshot's: newest page's last, the oldest dropped past PAGED_IDS.
          const ids = tickets.map((t) => t.id);
          pagedIds.current = [...pagedIds.current.filter((id) => !ids.includes(id)), ...ids].slice(-PAGED_IDS);
          post(pagedAnswer(r.page, tickets, res.doneTotal));
        }).catch(() => {
          if (live) post(pagedRefused(r.page, "The board couldn't get that page. Try again."));
        }).finally(() => { if (paging.current === mine) paging.current = null; });
        return;
      }
      const r = readRequest(d.data, known);
      if (!r) return;
      if (r.type === "ready") {
        setState((s) => (s.kind === "running" && !s.ready ? { ...s, ready: true } : s));
        return;
      }
      if (r.type === "move" || r.type === "page") return;
      // Every other request that acts needs the user's tap in the look just now (the host frame's mark).
      if (d.tap !== true) return;
      // A look that isn't built in: only once per tap, the first request since the tap began or since the window it
      // opened was closed (fresh). Focusing itself again can't make more opens out of the same tap, so it can't open
      // windows on its own or mark several tickets seen. A built-in look opens on every tap (it comes with the app).
      if (!builtin && d.fresh !== true) return;
      if (now - lastOpen.current < OPEN_GAP_MS) return;
      if (r.type === "new" && !open.current.onNewTicket) return;
      lastOpen.current = now;
      // Only a ticket or New ticket window closing re-arms the look (windowOpen); the Inbox isn't one of them.
      lookOpened.current = r.type === "new" || r.what !== "inbox";
      // Take focus off the look first: a window that opens remembers what had focus and gives it back on close.
      if (document.activeElement === frame.current) frame.current?.blur();
      if (r.type === "new") open.current.onNewTicket?.();
      else if (r.what === "inbox") open.current.onOpenInbox();
      else open.current.onOpenTicket(r.id);
    };
    window.addEventListener("message", onMessage);
    return () => { live = false; window.removeEventListener("message", onMessage); };
  }, [state.kind === "running" ? state.look : null]);

  // A window the look opened was closed: the host frame may pass the look's next tapped open as fresh (frame.ts).
  useEffect(() => {
    if (p.windowOpen || !lookOpened.current) return;
    lookOpened.current = false;
    if (running) post({ type: "ck-host-rearm" });
  }, [p.windowOpen, running]);

  // The snapshot, sent after "ready" and whenever it changes (at most every SEND_GAP_MS).
  const newestDone = useNewestDone(running, p.tickets, p.doneUnloaded, p.donePage);
  const snapshot = useMemo(() => buildSnapshot({
    boardName: p.boardName, tickets: p.tickets, doneUnloaded: p.doneUnloaded, newestDone, inbox: p.inbox, board: p.board, theme, claudeName,
  }), [p.boardName, p.tickets, p.doneUnloaded, newestDone, p.inbox, p.board, theme, claudeName]);
  recentIds.current = snapshot.done.recent.map((t) => t.id);
  const sent = useRef<string>("");
  const sentAt = useRef(0);
  useEffect(() => {
    if (!ready) { sent.current = ""; sentAt.current = 0; return; }
    // Counted from the last send, so updates that keep coming can't hold the snapshot back.
    const wait = Math.max(0, sentAt.current + SEND_GAP_MS - Date.now());
    const t = setTimeout(() => {
      const { sentAt: _at, ...rest } = snapshot;
      const key = JSON.stringify(rest);
      if (key === sent.current) return;
      sent.current = key;
      sentAt.current = Date.now();
      post(snapshot);
    }, wait);
    return () => clearTimeout(t);
  }, [ready, snapshot]);

  // Pictures after "ready", and again as the 3D loops arrive.
  useEffect(() => {
    if (!ready || !pictures) return;
    const t = setTimeout(() => post(pictures), 300);
    return () => clearTimeout(t);
  }, [ready, pictures]);

  // Events: runs starting and ending, new questions; shipped and landed from the shipping moment.
  const memory = useRef<EventMemory | null>(null);
  useEffect(() => { memory.current = null; }, [p.board, ready]);
  useEffect(() => {
    const { events, memory: next } = diffEvents(memory.current, p.tickets, p.inbox, p.board);
    memory.current = next;
    if (ready) for (const e of events) post(e);
  }, [p.tickets, p.inbox, p.board, ready]);
  useEffect(() => {
    if (!ready) return;
    return onShip((e) => {
      if (e.board !== open.current.board) return;
      const title = (id: string) => open.current.tickets.find((t) => t.id === id)?.title ?? "";
      const landed = new Set(e.landed);
      const out: KitEvent[] = [];
      for (const id of e.shipped) {
        out.push(shipEvent("shipped", id, title(id)));
        if (landed.has(id)) out.push(shipEvent("landed", id, title(id)));
      }
      for (const m of out.slice(0, 20)) post(m);
    });
  }, [ready]);

  if (state.kind === "ask") {
    const { look, hash } = state;
    const useIt = () => {
      allowLook(p.lookKey, hash);
      setState({ kind: "running", look, ready: false });
    };
    return (
      <>
        <div className="banner warn look-note" role="status">
          <span>
            <b>{look.name}</b> {state.changed ? "changed since you last used it." : "isn't built in."} A look can't change
            your board, but in Chrome it could send what it shows, like ticket titles, to the internet. Use it only if you
            or your Claude made it, or you have read it.
          </span>
          <button className="btn small primary" onClick={useIt}>Use it</button>
          {/* Not now: Board shows and stays the choice; the switch keeps this look on its other side, so picking it
              there asks again. */}
          <button className="btn small ghost" onClick={() => pickLook(BOARD)}>Not now</button>
        </div>
        {p.fallback}
      </>
    );
  }
  if (state.kind === "failed" || state.kind === "newer") {
    return (
      <>
        <div className="banner info look-note" role="status">
          <span>
            {state.kind === "newer"
              ? <><b>{state.name}</b> needs a newer board (look kit {state.kit}; this board has kit {KIT_VERSION}), so the plain board is showing. Update ckanban to use it.</>
              : <><b>{state.name}</b> didn't start, so the plain board is showing. {state.why}</>}
          </span>
          {state.kind === "failed" && <button className="btn small" onClick={() => setAttempt((n) => n + 1)}>Try again</button>}
          <button className="btn small ghost" onClick={p.onOpenLooks}>Looks</button>
        </div>
        {p.fallback}
      </>
    );
  }
  return (
    <main className="look-area" aria-label={state.kind === "running" ? `${state.look.name} look` : "Look"}>
      {state.kind === "running" && (
        <iframe ref={frame} key={attempt} className="look-frame" sandbox={LOOK_SANDBOX} allow={LOOK_ALLOW} srcDoc={srcDoc}
          title={`${state.look.name}: a look of this board`} />
      )}
      {!ready && <div className="look-wait muted" aria-hidden><span className="spinner" /></div>}
    </main>
  );
}

/** The board area: the plain board, or the look in use (a fresh view per look, so nothing carries over). */
export function LookArea(p: LookViewProps) {
  const off = useSwitchedOff();
  if (p.lookKey !== BOARD) return <LookView key={`${p.lookKey} ${p.board}`} {...p} />;
  if (!off) return <>{p.fallback}</>;
  return (
    <>
      <div className="banner warn look-note" role="status">
        <span>
          <b>{off.name}</b> was switched off because it tried to leave its page. In Chrome that can send what it shows
          to the internet. Use it again only if you or your Claude made it, or you have read it.
        </span>
        <button className="btn small ghost" onClick={p.onOpenLooks}>Looks</button>
        <button className="btn small ghost" onClick={dismissSwitchedOff}>OK</button>
      </div>
      {p.fallback}
    </>
  );
}
