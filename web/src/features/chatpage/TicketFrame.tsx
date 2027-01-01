import { useCallback, useEffect, useRef, useState } from "react";
import { FRAME_ATTR, FRAME_GO, FRAME_SEARCH, heardFromFrame, sayToFrame, type Around, type FrameOver, type ToFrame } from "../../app/ticketFrame";
import { hashFor } from "../../app/hash";
import { LoadState } from "../../components/formParts";
import { frameToasts, type ToastHost } from "../../components/toast";
import type { ChatPlace } from "./place";
import { keyOf } from "./useAllTickets";

type Ticket = NonNullable<ChatPlace["ticket"]>;
const same = (a: ChatPlace["ticket"], b: ChatPlace["ticket"]) => a?.board === b?.board && a?.id === b?.id;
/** The page in the frame has said nothing for this long: it didn't load. */
const LOST_MS = 15_000;

/** What the frame holds, for the buttons around it. */
export interface FrameHandle {
  /** Unsaved edits in the ticket: closing it goes through the frame, which asks first. */
  dirty: boolean;
  close: () => void;
  /** Closes what lies over the ticket. */
  esc: () => void;
}

/**
 * The board's own page in a frame, in the mode that shows one ticket (app/ticketFrame.ts). It stays loaded while the list
 * shows, so the next ticket opens in it at once. `ticket` is what the page wants to see; the frame says what it shows.
 */
export function TicketFrame({ ticket, answer, around, handle, onShows, onClosed, onHead, onBack, onFull, onSmall, onOver }: {
  ticket: Ticket | null;
  /** The ticket opened with Answer, as "<board>/<id>". */
  answer: string | null;
  /** For the buttons in the ticket's header. */
  around: Around;
  handle: { current: FrameHandle | null };
  onShows: (t: Ticket) => void;
  onClosed: () => void;
  /** The ticket's header is there and has ‹ and full screen. */
  onHead: (on: boolean) => void;
  onBack: () => void;
  onFull: () => void;
  /** Beside the chat again. `going`: the ticket leads to another page. */
  onSmall: (going?: boolean) => void;
  /** What lies over the ticket now. */
  onOver: (what: FrameOver | null) => void;
}) {
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [src] = useState(() => `${location.pathname}${hashFor(ticket!.board, ticket!.id)}`);
  const [title, setTitle] = useState<string | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "lost">("loading");
  /** Counts the loads: a new frame after one that never came. */
  const [load, setLoad] = useState(0);
  /** What the frame shows, and the number of the last wish sent: an answer to an older one says nothing about now. */
  const shown = useRef<ChatPlace["ticket"]>(ticket);
  const sent = useRef(0);
  /** The wish the frame hasn't answered yet: it isn't sent twice. */
  const waits = useRef("");
  const dirty = useRef(false);
  const now = useRef({ ticket, answer, around, onShows, onClosed, onHead, onBack, onFull, onSmall, onOver });
  now.current = { ticket, answer, around, onShows, onClosed, onHead, onBack, onFull, onSmall, onOver };

  const send = (say: { do: "open"; board: string; id: string; answer?: boolean } | { do: "close" }) => {
    if (frame.current) sayToFrame(frame.current, { ...say, n: ++sent.current } as ToFrame);
  };
  const sync = () => {
    const { ticket, answer } = now.current;
    const wanted = !!ticket && answer === keyOf(ticket);
    if (same(ticket, shown.current) && !wanted) return;
    const wish = `${ticket ? keyOf(ticket) : ""} ${wanted}`;
    if (waits.current === wish) return;
    waits.current = wish;
    if (ticket) send({ do: "open", board: ticket.board, id: ticket.id, ...(wanted ? { answer: true } : {}) });
    else send({ do: "close" });
  };
  useEffect(() => { if (state === "ready") sync(); }, [state, ticket?.board, ticket?.id, answer]);
  const tellAround = () => { if (frame.current) sayToFrame(frame.current, { do: "around", ...now.current.around }); };
  useEffect(() => { if (state === "ready") tellAround(); }, [around.back, around.full, around.only, around.bar]);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const say = heardFromFrame(e, frame.current);
      if (!say) return;
      if (say.do === "head") return now.current.onHead(say.on);
      if (say.do === "back") return now.current.onBack();
      if (say.do === "full") return now.current.onFull();
      if (say.do === "small") return now.current.onSmall();
      if (say.do === "over") return now.current.onOver(say.what);
      if (say.do === "search") return void window.dispatchEvent(new Event(FRAME_SEARCH));
      if (say.do === "go") now.current.onSmall(true);
      if (say.do === "go") return void window.dispatchEvent(new CustomEvent(FRAME_GO, { detail: say.go }));
      if (say.do === "dirty") { dirty.current = say.dirty; return; }
      if (say.first) sent.current = 0;
      else if (say.n < sent.current) return;
      if (say.do === "stays") return;
      waits.current = "";
      const was = shown.current;
      shown.current = say.do === "shows" ? { board: say.board, id: say.id } : null;
      if (say.do === "shows") setTitle(say.title);
      // Loaded, by itself or again: the page's wish counts, not what the frame happens to start with.
      if (say.first) {
        setState("ready");
        now.current.onHead(false);
        tellAround();
        return sync();
      }
      if (say.do === "closed") { if (now.current.ticket) now.current.onClosed(); }
      else if (!same(shown.current, was) || !same(shown.current, now.current.ticket)) now.current.onShows({ board: say.board, id: say.id });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  useEffect(() => {
    if (state !== "loading") return;
    const timer = setTimeout(() => setState("lost"), LOST_MS);
    return () => clearTimeout(timer);
  }, [state, load]);
  useEffect(() => {
    handle.current = { get dirty() { return dirty.current; }, close: () => send({ do: "close" }), esc: () => { if (frame.current) sayToFrame(frame.current, { do: "esc" }); } };
    return () => { handle.current = null; };
  }, [handle]);

  // The ticket's messages show on this page: after Mark done the frame hides, and its Undo must not hide with it.
  const [messages] = useState(frameToasts);
  useEffect(() => messages.drop, [messages, load]);
  const hold = useCallback((el: (HTMLIFrameElement & { toasts?: ToastHost }) | null) => {
    frame.current = el;
    if (el) el.toasts = messages.host;
  }, [messages]);

  return (
    <div className="chatp-frame" aria-busy={state === "loading" || undefined}>
      <iframe key={load} ref={hold} src={src} title={title ? `Ticket: ${title}` : "Ticket"} {...{ [FRAME_ATTR]: "" }} allow="fullscreen" allowFullScreen />
      {state !== "ready" && (
        <div className="chatp-frame-wait">
          <LoadState error={state === "lost" ? "the ticket’s page didn’t load." : null} rows={4} onRetry={() => { onHead(false); setLoad((n) => n + 1); setState("loading"); }} />
        </div>
      )}
    </div>
  );
}
