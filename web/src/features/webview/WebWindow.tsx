import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useBackEntry } from "../../app/backEntry";
import { ChatIcon, ChevronLeftIcon, CloseIcon, RefreshIcon, WindowIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { toast } from "../../components/toast";
import { usePhone } from "../../hooks/usePhone";
import { api, webSocketUrl, type WebPageRow } from "../../lib/api";
import { useLayer } from "../../lib/layers";
import { isTouch } from "../../lib/sheet";
import { CommentCards } from "../files/MockComments";
import { code, sendLabel } from "../files/mockParts";
import { useDeskName } from "../ticket/DeskName";
import { isPicked, isTyped, PickBox, TypingBox } from "./FieldBox";
import { PageView } from "./PageView";
import { QuestionBox } from "./QuestionBox";
import { useWebComments } from "./useWebComments";
import { WebSession, type WebState } from "./webSession";
import { shortUrl, type PictureHead, type ViewSize, type WebField } from "./webTalk";

/** The view's size goes out once it has been still this long (a window being pulled, a keyboard sliding in). */
const SIZE_MS = 150;
/** The page's `field` can come this long after the tap on it and still open its box. */
const TAP_MS = 5000;
/** A tap on a field that has the cursor already may bring no new `field`: its box opens after this. */
const SAME_FIELD_MS = 400;
/** A field closer than this to the end of the view counts as covered. */
const FIELD_ROOM = 60;

export interface WebWindowProps {
  slug: string;
  ticketId: string;
  /** The page to open first; null: the user types an address. */
  url: string | null;
  /** Where to open it, for a page the agent had open in another browser. */
  browser?: string;
  /** Pages to offer while none is open. */
  pages: WebPageRow[];
  onClose: () => void;
  /** Something went to the chat: it closes and the chat shows. */
  onChat: () => void;
}

/** A web page the user uses and comments on, in one of the board's browsers. */
export function WebWindow(props: WebWindowProps) {
  const { slug, ticketId, url: first, browser, pages, onClose, onChat } = props;
  const phone = usePhone();
  const boxed = phone || isTouch();
  const view = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const comment = useRef<HTMLButtonElement>(null);
  const { who } = useDeskName();

  /**
   * While commenting: how wide the page was before. It keeps that width, so nothing in it moves sideways, and gets as
   * much taller as the picture gets smaller beside the list, so the picture fills the view.
   */
  const pageWidth = useRef<number | null>(null);
  const size = (): ViewSize => {
    const el = view.current;
    const room = Math.max(1, el?.clientWidth ?? 0), w = pageWidth.current ?? room;
    return { w: Math.round(w), h: Math.max(1, Math.round((el?.clientHeight ?? 0) * w / room)), dpr: Math.min(3, window.devicePixelRatio || 1), phone };
  };
  const told = useRef<ViewSize | null>(null);
  /** How far down the page's view the field with the open box was tapped, in pixels. */
  const typingAt = useRef<number | null>(null);
  const sizeNow = useRef(size);
  sizeNow.current = size;
  const draw = useCallback(async (_: PictureHead, bytes: ArrayBuffer) => {
    const pic = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
    const c = canvas.current;
    if (!c) return;
    c.width = pic.width;
    c.height = pic.height;
    c.style.setProperty("--ratio", String(pic.width / pic.height));
    c.dataset.width = String(told.current?.w ?? pic.width);
    c.getContext("2d")?.drawImage(pic, 0, 0);
    pic.close?.();
  }, []);

  const c$ = useRef<ReturnType<typeof useWebComments> | null>(null);
  const made = useRef<WebSession | null>(null);
  made.current ??= new WebSession({
    socketUrl: webSocketUrl(slug, ticketId), size: () => (told.current = sizeNow.current()), draw,
    onSharp: (h, b, p) => c$.current?.onSharp(h, b, p), onPart: (m) => c$.current?.onPart(m), onParts: (m) => c$.current?.onParts(m),
    onNote: (text) => toast(text),
  });
  const session = made.current;
  const s = useSyncExternalStore(session.subscribe, session.get);
  const { page } = s;
  const c = useWebComments({ slug, chatId: ticketId, session: () => session, page, canvas, width: () => told.current?.w ?? size().w, onSent: onChat });
  c$.current = c;

  // Opened once the window stands, so the page gets the view's real size.
  const begun = useRef(false);
  const ending = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => {
    // React's development mode takes the window away and puts it back at once: the page stays open then.
    clearTimeout(ending.current);
    if (!begun.current) {
      begun.current = true;
      if (first) session.open(first, browser);
      else if (browser) session.prefer(browser);
    }
    const seen = () => session.show(document.visibilityState === "visible");
    seen();
    document.addEventListener("visibilitychange", seen);
    return () => {
      document.removeEventListener("visibilitychange", seen);
      ending.current = setTimeout(() => session.end());
    };
  }, []);

  const holding = c.on;
  useLayoutEffect(() => {
    pageWidth.current = holding ? told.current?.w ?? null : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const put = () => {
      const next = sizeNow.current(), was = told.current;
      if (!was || (was.w === next.w && was.h === next.h && was.dpr === next.dpr && was.phone === next.phone)) return;
      if (!session.send({ t: "size", ...next })) return;
      told.current = next;
      // The keyboard took the lower part of the page: the field being typed in comes back into view.
      const y = typingAt.current;
      if (y !== null && next.h < was.h && y > next.h - FIELD_ROOM) session.send({ t: "scroll", x: 0.5, y: 0.5, dx: 0, dy: Math.round(y - next.h / 2) });
    };
    // The new size first, so the sharp picture has it.
    put();
    session.hold(holding);
    // On a phone the first comment makes the bar under the page higher. The page stays as it is then: another size would
    // be another picture in the message.
    if (holding && phone) return;
    const ro = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(put, SIZE_MS); });
    ro.observe(view.current!);
    return () => { clearTimeout(timer); ro.disconnect(); };
  }, [holding, phone]);

  const go = (url: string) => {
    if (c.busy()) return;
    session.open(url);
  };
  /** Typed words in the open editor are added or cancelled first. */
  const close = () => { if (!c.busy()) onClose(); };
  const usable = s.link === "on" && !!s.drawn && !!page && !s.error && !s.questions.length;
  const setOn = (on: boolean) => { if (!c.busy() && (usable || !on)) c.setOn(on); };
  useLayer(() => setOn(false), { active: c.on && !c.editing });
  useBackEntry(phone && c.on, () => setOn(false));

  // ---- the field with the cursor
  const tapped = useRef<{ at: number; x: number; y: number } | null>(null);
  const taps = useRef(0);
  const [box, setBox] = useState<{ key: string; name: string; at: { x: number; y: number } | null } | null>(null);
  const { field } = s;
  const latest = useRef(s);
  latest.current = s;
  const nameIt = (f: WebField) => `${f.kind} ${f.label}`;
  const wants = (f: WebState["field"]) => !!f && (isPicked(f) || (boxed && isTyped(f)));
  const openBox = () => {
    const f = latest.current.field;
    setBox(f && wants(f) && tapped.current ? { key: `${taps.current} ${nameIt(f)}`, name: nameIt(f), at: tapped.current } : null);
  };
  /** Used up: what the page says next about its field (its new value) doesn't open the box again. */
  const closeBox = () => {
    tapped.current = null;
    setBox(null);
    // The keyboard's place stays on the page (on a phone this opens no keyboard).
    view.current?.querySelector<HTMLElement>(".wv-keys")?.focus({ preventScroll: true });
  };
  useEffect(() => {
    // A page that takes the cursor by itself opens nothing: only the user's own tap does. And when it moves the cursor on,
    // the box of the field before closes: the next words would land in the wrong field.
    if (field && (!tapped.current || Date.now() - tapped.current.at > TAP_MS)) {
      if (box && box.name !== nameIt(field)) closeBox();
      return;
    }
    openBox();
  }, [s.fieldAt, !!field]);
  const onTap = (at: { x: number; y: number }) => {
    tapped.current = { at: Date.now(), ...at };
    taps.current++;
    setBox(null);
    const before = latest.current.fieldAt;
    setTimeout(() => { if (latest.current.fieldAt === before) openBox(); }, SAME_FIELD_MS);
  };
  typingAt.current = box?.at ? box.at.y - (view.current?.getBoundingClientRect().top ?? 0) : null;
  const boxShown = box && field && wants(field) && !c.on && !s.questions.length;
  const boxProps = field && {
    field, onClose: closeBox, fill: (text: string) => { session.send({ t: "fill", text }); }, choose: (index: number) => { session.send({ t: "choose", index }); },
    enter: () => { session.send({ t: "key", key: "Enter" }); },
  };

  // ---- asking for a page that doesn't answer
  const [asking, setAsking] = useState(false);
  const askId = useRef<string | null>(null);
  const askStart = async () => {
    setAsking(true);
    try {
      askId.current ??= crypto.randomUUID();
      const at = s.error?.share;
      await api.chat(slug, ticketId, `Please start ${at ? `the page at ${code(at)}` : "the page"} again, so I can look at it. It doesn't answer on this Mac.`, { typed: false, requestId: askId.current });
      onChat();
    } catch (e) {
      toast(`Not sent: ${e instanceof Error ? e.message : e}`, { tone: "error" });
      setAsking(false);
    }
  };

  const idle = s.link === "off" && !s.closed;
  const line = s.link === "lost" ? { text: "The connection is gone. Connecting again…", tone: "" }
    : s.badAddress ? { text: s.badAddress, tone: "err" }
    : page?.signedIn && !page.local && !s.error ? { text: phone ? "Signed in. What you tap really happens." : "You are signed in here. What you click or type really happens.", tone: "warn" }
    : null;

  const commentButton = (
    <button ref={comment} type="button" className={`btn wv-com${c.on ? " primary" : ""}`} aria-pressed={c.on} disabled={c.locked || (!c.on && !usable)}
      title={c.on ? "Stop picking parts (Esc)" : "Point at parts of this page and say what to change"} onClick={() => setOn(!c.on)}>
      <ChatIcon size={16} />{c.on ? "Commenting" : "Comment"}
    </button>
  );
  const sendButton = (
    <button type="button" className="btn primary wv-send" disabled={!c.list.length || c.locked} onClick={() => { if (!c.busy()) void c.send(); }}>{c.locked ? "Sending…" : sendLabel(c.list.length)}</button>
  );
  const pagesWritten = new Set(c.list.map((x) => x.url)).size;
  const urls = new Map(c.list.map((x) => [x.id, x.url]));
  // With one page its name says nothing new.
  const cards = c.list.length > 0 && <CommentCards c={c} round where={(x) => (pagesWritten > 1 ? ` · ${shortUrl(urls.get(x.id) ?? "")}` : "")} />;
  const tip = boxed ? "Tap a part of the page to comment on it." : "Click a part of the page to comment on it.";

  // Keys and taps here must not reach the ticket panel this was opened from.
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return createPortal(
    <div onClick={stop} onKeyDown={stop} onPointerDown={stop} onTouchStart={stop}>
      <Modal title="Browser" bare focusDialog={!!first} onClose={close} className="auto-modal wv">
        <header className="wv-top">
          <button type="button" className="icon-btn" aria-label="Back" title="Back" disabled={!page?.back || s.link !== "on"} onClick={() => { if (!c.busy()) session.back(); }}><ChevronLeftIcon size={16} /></button>
          <button type="button" className="icon-btn" aria-label="Reload" title="Reload" disabled={!page || s.link !== "on"} onClick={() => { if (!c.busy()) session.reload(); }}>
            {page?.loading ? <span className="spinner" aria-hidden /> : <RefreshIcon size={16} />}
          </button>
          <Address url={page?.url ?? (idle ? "" : session.asked)} autoFocus={!first} bad={s.badAddress ? "wv-line" : undefined} onGo={go} />
          {!phone && commentButton}
          <button type="button" className="icon-btn" aria-label="Close the browser" title="Close the browser" onClick={close}><CloseIcon size={16} /></button>
        </header>
        <div id="wv-line" className={`wv-line ${line?.tone ?? ""}`} role={line?.tone === "err" ? "alert" : "status"} hidden={!line}>{line?.text}</div>
        <span className="sr-only" role="status">{page?.loading ? "Loading the page" : page?.title ? `${page.title} is open` : ""}</span>
        <div className="wv-mid">
          <div ref={view} className="wv-view">
            <PageView session={session} state={s} canvas={canvas} c={c} boxed={boxed} onTap={onTap} leave={() => (comment.current?.disabled === false ? comment.current : view.current?.closest(".wv")?.querySelector<HTMLElement>(".wv-top input"))?.focus()} />
            <Cover s={s} who={who} asking={asking} pages={idle ? pages : []} idle={idle} onOpen={go} onAgain={() => session.again()} onAsk={() => void askStart()} />
            {s.questions[0] && <QuestionBox key={s.questions[0].id} q={s.questions[0]} onAnswer={(ok, text) => session.answer(s.questions[0], ok, text)} />}
          </div>
          {!phone && (c.on || c.list.length > 0) && (
            <aside className="wv-rail" aria-label="Your comments">
              <h4>Your comments</h4>
              <p className="muted small">{c.on ? tip : "Press Comment to add more."}</p>
              {cards || <span className="wv-fill" />}
              {sendButton}
            </aside>
          )}
        </div>
        {boxShown && boxProps && (isPicked(field) ? <PickBox key={box.key} {...boxProps} phone={phone} at={box.at} /> : <TypingBox key={box.key} {...boxProps} />)}
        {phone && !(boxShown && !(field.kind === "select")) && (
          <footer className="wv-low">
            {cards}
            {c.on && !c.list.length && <p className="muted small">{tip}</p>}
            <div>{commentButton}{c.list.length > 0 && sendButton}</div>
          </footer>
        )}
        {c.editor}
      </Modal>
    </div>,
    document.body,
  );
}

function Address({ url, autoFocus, bad, onGo }: { url: string; autoFocus: boolean; bad?: string; onGo: (url: string) => void }) {
  const [text, setText] = useState<string | null>(null);
  const box = useRef<HTMLInputElement>(null);
  const leave = () => { setText(null); box.current?.blur(); };
  // Escape puts the address back before it closes anything.
  useLayer(leave, { active: text !== null && text !== url });
  return (
    <form className="wv-address" onSubmit={(e) => {
      e.preventDefault();
      const to = (text ?? url).trim();
      leave();
      if (to) onGo(to);
    }}>
      <input ref={box} aria-label="Web address" placeholder="Type a web address" inputMode="url" autoCapitalize="off" autoComplete="off" autoCorrect="off" spellCheck={false} enterKeyHint="go" autoFocus={autoFocus}
        aria-invalid={!!bad} aria-describedby={bad} data-saved={shortUrl(url)} value={text ?? shortUrl(url)} title={url || undefined}
        onFocus={(e) => { const el = e.currentTarget; setText(url); requestAnimationFrame(() => { if (document.activeElement === el) el.select(); }); }}
        onBlur={() => setText(null)} onChange={(e) => setText(e.target.value)} />
    </form>
  );
}

const GOES_BY_ITSELF = "It opens here by itself when it is free.";

/** What stands in the page's place while there is none: pages to open, who has the browser, or what went wrong. */
function Cover({ s, who, asking, idle, pages, onOpen, onAgain, onAsk }: {
  s: WebState; who: string; asking: boolean; idle: boolean; pages: WebPageRow[]; onOpen: (url: string) => void; onAgain: () => void; onAsk: () => void;
}) {
  if (idle) {
    return (
      <div className="wv-cover start">
        {pages.length ? <h4>Opened before</h4> : <p className="muted">Type a web address above to open a page.</p>}
        {pages.map((p) => (
          <button key={p.url} type="button" onClick={() => onOpen(p.url)}><WindowIcon size={16} /><span>{p.name || shortUrl(p.url)}</span></button>
        ))}
      </div>
    );
  }
  const say = (title: string, text: string, action?: React.ReactNode, busy = false) => (
    <div className="wv-cover" role="status">{busy && <span className="spinner" aria-hidden />}<b>{title}</b>{text && <p className="muted">{text}</p>}{action}</div>
  );
  const again = (label: string) => <button type="button" className="btn primary" onClick={onAgain}>{label}</button>;
  if (s.closed) return say("The page was closed", s.closed.text || { idle: "Nobody used it for 30 minutes.", browser: "The browser was closed.", ended: "" }[s.closed.why], again("Open it again"));
  if (s.wait) {
    const { by, place } = s.wait;
    return say(by ? `Used now by "${by.title}"${by.board ? ` (${by.board})` : ""}` : "The browser is busy", `One task at a time can use this browser. ${place > 1 ? `You are number ${place} in line. ` : ""}${GOES_BY_ITSELF}`, undefined, true);
  }
  if (s.error) {
    const { code: why, text } = s.error;
    if (why === "silent") {
      return say("This page doesn't answer", text || "It isn't running on this Mac right now.", (
        <div className="wv-acts">
          <button type="button" className="btn primary" disabled={asking} onClick={onAsk}>{asking ? "Asking…" : `Ask ${who} to start it`}</button>
          <button type="button" className="btn" disabled={asking} onClick={onAgain}>Try again</button>
        </div>
      ));
    }
    return say({ failed: "This page didn't open", browser: "The browser didn't start", busy: "The browser is busy" }[why], text, again("Try again"));
  }
  if (!s.drawn) return say("Opening the page…", "", undefined, true);
  return null;
}
