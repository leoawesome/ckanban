import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useBackEntry } from "../../app/backEntry";
import { ChatIcon, ChevronLeftIcon, CloseIcon, ExternalIcon, MaximizeIcon, RefreshIcon, RestoreIcon, WindowIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { toast } from "../../components/toast";
import { useEdgeFade } from "../../hooks/useEdgeFade";
import { usePhone } from "../../hooks/usePhone";
import { api, ownWebSocketUrl, webSocketUrl, type VisitedPage, type WebPageRow } from "../../lib/api";
import { machine } from "../../lib/host";
import { useLayer } from "../../lib/layers";
import { isTouch } from "../../lib/sheet";
import { CommentCards } from "../files/MockComments";
import { code, sendLabel } from "../files/mockParts";
import { useDeskName } from "../ticket/DeskName";
import { enterPick, isAddress, searchUrl } from "./addressWords";
import { isPicked, isTyped, PickBox, TypingBox } from "./FieldBox";
import { PageView } from "./PageView";
import { LoginList, SaveBox } from "./SavedLogins";
import { QuestionBox } from "./QuestionBox";
import { ChromeCover, GoogleCover } from "./ChromeCover";
import { FoundPages, LastPages, useVisited } from "./VisitedPages";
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

export interface BrowserChoice { all: { id: string; name: string }[]; picked: string | null; onPick: (id: string) => void }

export interface WebWindowProps {
  /** The ticket it belongs to: its page can be commented on. Without one it is the user's own page in `browser`. */
  ticket?: { slug: string; id: string };
  /** The board browser: for a ticket, where a page the agent had open was; without one, the browser itself. */
  browser?: string;
  /** The page to open first; null: the user types an address. */
  url: string | null;
  /** The user signs in to this site (its name, "" when they choose one): tasks wait until it closes. */
  sign?: string;
  /** Pages to offer while none is open. */
  pages: Pick<WebPageRow, "url" | "name">[];
  /** What stands under those pages, or in the page's place while there is no browser yet. */
  note?: ReactNode;
  /** Beside the chat (features/chatpage): a part of the page, with a button for the whole window. Else a window. */
  pane?: { full: boolean; onFull: (on: boolean) => void };
  onClose: () => void;
  /** Something went to the chat: it closes and the chat shows. */
  onChat?: () => void;
  /** The pages the user visited are offered, those of every browser: opens one in the browser it is from. */
  onOther?: (browser: string, url: string) => void;
  /** The browsers a new address can open in, offered while no page is open. `picked`: null until the user picks one. */
  choice?: BrowserChoice;
  /** The browser's name, when it isn't the one pages usually open in. */
  named?: string;
}

/** A web page the user uses, and on a ticket comments on, in one of the board's browsers. */
export function WebWindow(props: WebWindowProps) {
  const { ticket, url: first, browser, sign, pages, note, pane, onClose, onOther, named, choice } = props;
  const { slug, id: ticketId } = ticket ?? { slug: "", id: "" };
  const onChat = props.onChat ?? onClose;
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
    socketUrl: ticket ? webSocketUrl(slug, ticketId) : ownWebSocketUrl(browser ?? ""), sign: sign !== undefined, size: () => (told.current = sizeNow.current()), draw,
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

  const heard = useRef({ onClose, close: onClose });
  heard.current.onClose = onClose;
  // "I'm signed in" on the task, or its 30 minutes were over: nothing is left to do here.
  const over = s.closed?.why === "done" ? s.closed : null;
  useEffect(() => {
    if (!over) return;
    toast(over.text || "This sign-in is closed.");
    heard.current.onClose();
  }, [over]);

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
  const openIn = (id: string | undefined, url: string) => (onOther && id && id !== browser ? onOther(id, url) : go(url));
  const pick = onOther && ((p: VisitedPage) => openIn(p.browser, p.url));
  /** Typed words in the open editor are added or cancelled first. */
  const close = () => { if (!c.busy()) onClose(); };
  // Beside the chat no window around it hears Escape. Anywhere but in the page (PageView.tsx) one closes the browser, and
  // while the user is in the chat it is the chat's. An open menu or full screen takes it first (lib/layers.ts).
  const beside = !!pane && !phone;
  heard.current.close = close;
  useEffect(() => {
    if (!beside) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.repeat) return;
      const at = e.target as HTMLElement | null;
      if (at === document.body || at?.closest?.(".wv")) heard.current.close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [beside]);
  const usable = s.link === "on" && !!s.drawn && !!page && !page.needs && !s.error && !s.questions.length;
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
  const boxShown = box && field && wants(field) && !c.on && !page?.needs && !s.questions.length;
  const boxProps = field && {
    field, onClose: closeBox, fill: (text: string) => { session.send({ t: "fill", text }); }, choose: (index: number) => { session.send({ t: "choose", index }); },
    enter: () => { session.send({ t: "key", key: "Enter" }); },
  };

  // ---- saved logins
  const offered = s.link === "on" && !c.on && !page?.needs && !s.questions.length && !s.error ? s.logins : null;
  /** Picked: the page's own field gets it, so the box under the page has nothing left to do. */
  const pickLogin = (id: string) => { session.pickLogin(id); if (box) closeBox(); };
  const logins = offered && <LoginList key={offered.n} logins={offered} under={!boxed} onPick={pickLogin} onClose={() => session.closeLogins()} />;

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

  const idle = s.link === "off" && !s.closed && !s.chrome;
  // Once a page is open, a new address goes to that page's browser.
  const offer = idle ? choice : undefined;
  const signing = sign !== undefined && !!page && !s.chrome && !s.error;
  const toChrome = () => { if (!c.busy()) session.toChrome(); };
  const chromeOff = s.link !== "on" || !page || page.needs === "google" || !!s.questions.length || c.locked;
  const line = s.link === "lost" ? { text: "The connection is gone. Connecting again…", tone: "" }
    : s.badAddress ? { text: s.badAddress, tone: "err" }
    : signing ? { text: `Sign in${sign ? ` to ${sign}` : ""}, then press I'm signed in. Tasks wait until then.`, tone: "" }
    : page?.signedIn && !page.local && !s.error ? { text: phone ? "Signed in. What you tap really happens." : "You are signed in here. What you click or type really happens.", tone: "warn" }
    : null;

  const commentButton = (
    <button ref={comment} type="button" className={`btn wv-com${c.on ? " primary" : ""}`} aria-pressed={c.on} disabled={c.locked || (!c.on && !usable)}
      title={c.on ? "Stop picking parts (Esc)" : "Point at parts of this page and say what to change"} onClick={() => setOn(!c.on)}>
      <ChatIcon size={16} />{c.on ? "Commenting" : "Comment"}
    </button>
  );
  const chromeButton = (
    <button type="button" className="btn wv-com" disabled={chromeOff} title={`Open this page in a Chrome window on this ${machine()}`} onClick={toChrome}>
      <ExternalIcon size={16} />{phone ? `Open on your ${machine()}` : "Chrome window"}
    </button>
  );
  const signedButton = signing && !page.needs && <button type="button" className="btn primary wv-com" onClick={close}>I'm signed in</button>;
  const sendButton = (
    <button type="button" className="btn primary wv-send" disabled={!c.list.length || c.locked} onClick={() => { if (!c.busy()) void c.send(); }}>{c.locked ? "Sending…" : sendLabel(c.list.length)}</button>
  );
  const pagesWritten = new Set(c.list.map((x) => x.url)).size;
  const urls = new Map(c.list.map((x) => [x.id, x.url]));
  // With one page its name says nothing new.
  const cards = c.list.length > 0 && <CommentCards c={c} round where={(x) => (pagesWritten > 1 ? ` · ${shortUrl(urls.get(x.id) ?? "")}` : "")} />;
  const tip = boxed ? "Tap a part of the page to comment on it." : "Click a part of the page to comment on it.";

  const full = !!pane?.full;
  const [chips, setChips] = useState<HTMLElement | null>(null);
  const inside = (
    <>
      <header className="wv-top">
        <button type="button" className="icon-btn" aria-label="Back" title="Back" disabled={!page?.back || s.link !== "on"} onClick={() => { if (!c.busy()) session.back(); }}><ChevronLeftIcon size={16} /></button>
        <button type="button" className="icon-btn" aria-label="Reload" title="Reload" disabled={!page || !!page.needs || s.link !== "on"} onClick={() => { if (!c.busy()) session.reload(); }}>
          {page?.loading ? <span className="spinner" aria-hidden /> : <RefreshIcon size={16} />}
        </button>
        <Address url={page?.url ?? (idle ? "" : session.asked)} autoFocus={!first} bad={s.badAddress ? "wv-line" : undefined} onGo={(to) => openIn(offer?.picked ?? undefined, to)} here={browser ?? ""} named={offer ? undefined : named} onPick={pick} idle={idle} under={view} choice={offer} chips={chips} />
        {!phone && ticket && commentButton}
        {!phone && chromeButton}
        {!phone && signedButton}
        {pane && !phone && (
          <button type="button" className="icon-btn" aria-label={full ? "Back beside the chat" : "Full screen"} title={full ? "Back beside the chat" : "Full screen"} onClick={() => pane.onFull(!full)}>
            {full ? <RestoreIcon size={16} /> : <MaximizeIcon size={16} />}
          </button>
        )}
        <button type="button" className="icon-btn" aria-label="Close the browser" title="Close the browser" onClick={close}><CloseIcon size={16} /></button>
      </header>
      {offer && <div ref={setChips} className="wv-chips-at" />}
      <div id="wv-line" className={`wv-line ${line?.tone ?? ""}`} role={line?.tone === "err" ? "alert" : "status"} hidden={!line}>{line?.text}</div>
      <span className="sr-only" role="status">{page?.loading ? "Loading the page" : page?.title && !page.needs ? `${page.title} is open` : ""}</span>
      <div className="wv-mid">
        <div ref={view} className="wv-view">
          <PageView session={session} state={s} canvas={canvas} c={c} boxed={boxed} onTap={onTap} leave={() => (comment.current?.disabled === false ? comment.current : view.current?.closest(".wv")?.querySelector<HTMLElement>(".wv-top input"))?.focus()}
            out={beside && pane.full ? { does: "leave full screen", go: () => pane.onFull(false) } : { does: "close the browser", go: close }} />
          {s.chrome ? <ChromeCover chrome={s.chrome} browser={s.browser?.id ?? browser ?? ""} onBack={() => session.again()} />
            : page?.needs && s.link === "on" ? <GoogleCover phone={phone} onOpen={toChrome} />
            : <Cover s={s} who={who} asking={asking} pages={idle ? pages : []} note={note} last={pick && <LastPages here={offer?.picked ?? browser ?? ""} onPick={pick} />} idle={idle} sign={sign} ticket={!!ticket} onOpen={go} onAgain={() => session.again()} onAsk={() => void askStart()} />}
          {!boxed && logins}
          {s.save && s.link === "on" && !c.on && <SaveBox key={s.save.id} save={s.save} browser={s.browser?.name || "Board browser"} onAnswer={(what) => session.answerSave(what)} />}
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
      {boxShown && boxProps && (isPicked(field) ? <PickBox key={box.key} {...boxProps} phone={phone} at={box.at} /> : <TypingBox key={box.key} {...boxProps} above={logins} />)}
      {phone && !(boxShown && !(field.kind === "select")) && (ticket || (page && !page.needs)) && (
        <footer className="wv-low">
          {cards}
          {c.on && !c.list.length && <p className="muted small">{tip}</p>}
          <div>{!c.on && !c.list.length && chromeButton}{signedButton}{ticket && commentButton}{c.list.length > 0 && sendButton}</div>
        </footer>
      )}
      {c.editor}
    </>
  );
  // Beside the chat it is a part of the page. On a phone it always has the whole screen.
  if (pane && !phone) return <aside className="wv chatp-web" aria-label="Browser" data-full={full || undefined}>{inside}</aside>;
  // Keys and taps here must not reach the ticket panel this was opened from.
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return createPortal(
    <div onClick={stop} onKeyDown={stop} onPointerDown={stop} onTouchStart={stop}>
      <Modal title="Browser" bare focusDialog={!!first} onClose={close} className="auto-modal wv">{inside}</Modal>
    </div>,
    document.body,
  );
}

/** How long Enter waits for the pages of the last letters typed. */
const ENTER_MS = 700;

/**
 * With `onPick` it offers the pages the user visited while they type, and words that aren't an address go to Google.
 * `choice` stands in `chips`, under the bar: what is typed stays while the cursor goes there and back.
 */
function Address({ url, autoFocus, bad, onGo, here: shown, named, onPick, idle, under, choice, chips }: {
  url: string; autoFocus: boolean; bad?: string; onGo: (url: string) => void;
  here: string; named?: string; onPick?: (p: VisitedPage) => void; idle: boolean; under: React.RefObject<HTMLElement>; choice?: BrowserChoice; chips: HTMLElement | null;
}) {
  const [text, setText] = useState<string | null>(null);
  const box = useRef<HTMLInputElement>(null);
  const id = useId();
  const picked = choice?.picked ?? null;
  const here = picked ?? shown;
  const typed = text ?? "";
  // With nothing typed the last pages stand in the page's place already.
  const looking = !!onPick && text !== null && text !== url && (!!typed.trim() || !idle);
  const { got, ask } = useVisited(looking ? typed.trim() : null);
  const search = !!typed.trim() && !isAddress(typed);
  const pages = got?.pages ?? [];
  const open = looking && !!got && (pages.length > 0 || search);
  /** The row the arrow keys went to, by what it opens: a new list may have it elsewhere. Null: the one Enter opens by itself. */
  const [moved, setMoved] = useState<string | null>(null);
  const rows = [...pages.map((p) => `${p.browser} ${p.url}`), ...(search ? ["search"] : [])];
  const went = moved === null ? -1 : rows.indexOf(moved);
  const at = went >= 0 ? went : enterPick(typed, pages, picked);
  // Raised by whatever the user does next: an Enter that still waits for the pages is off then.
  const turn = useRef(0);
  useEffect(() => () => { turn.current++; }, []);
  const choose = (to: string) => {
    turn.current++;
    setMoved(null);
    choice?.onPick(to);
    box.current?.focus();
  };
  const typing = (to: string | null) => { turn.current++; setText(to); setMoved(null); };
  const leave = () => { typing(null); box.current?.blur(); };
  // Escape puts the address back before it closes anything.
  useLayer(leave, { active: text !== null && text !== url });
  const pick = (p: VisitedPage) => { leave(); onPick?.(p); };
  const look = () => { const to = searchUrl(typed); leave(); onGo(to); };
  const enter = async () => {
    const to = (text ?? url).trim();
    if (!to) return leave();
    if (!onPick || text === null || text === url) { leave(); return onGo(to); }
    if (went >= 0) return went < pages.length ? pick(pages[went]) : look();
    const mine = ++turn.current;
    // Typed fast: the pages on the screen are still those of fewer letters.
    const now = isAddress(to) ? [] : got?.q === to ? pages : await Promise.race([ask(to), new Promise<VisitedPage[]>((r) => setTimeout(() => r([]), ENTER_MS))]);
    if (mine !== turn.current) return;
    leave();
    const found = now[enterPick(to, now, picked)];
    if (found) onPick(found);
    else onGo(isAddress(to) ? to : searchUrl(to));
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (!open || !rows.length || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    turn.current++;
    setMoved(rows[e.key === "ArrowDown" ? (at + 1) % rows.length : (at <= 0 ? rows.length : at) - 1]);
  };
  return (
    <form className="wv-address" onBlur={(e) => { if (e.relatedTarget !== box.current && !chips?.contains(e.relatedTarget)) typing(null); }} onSubmit={(e) => { e.preventDefault(); void enter(); }}>
      {named && text === null && <span className="wv-named" title={`This page is open in “${named}”`}>{named}</span>}
      <input ref={box} aria-label="Web address" placeholder={onPick ? "Address or page name" : "Type a web address"} inputMode={onPick ? "text" : "url"} autoCapitalize="off" autoComplete="off" autoCorrect="off" spellCheck={false} enterKeyHint="go" autoFocus={autoFocus}
        {...(onPick ? { role: "combobox", "aria-autocomplete": "list", "aria-expanded": open, "aria-controls": open ? id : undefined, "aria-activedescendant": open && at >= 0 ? `${id}-${at}` : undefined } as const : {})}
        aria-invalid={!!bad} aria-describedby={bad} data-saved={shortUrl(url)} value={text ?? shortUrl(url)} title={url || undefined}
        onFocus={(e) => { const el = e.currentTarget; if (choice && text !== null) return; typing(url); requestAnimationFrame(() => { if (document.activeElement === el) el.select(); }); }}
        onChange={(e) => typing(e.target.value)} onKeyDown={onKey} />
      {choice && chips && createPortal(<OpenIn choice={choice} here={here} onPick={choose} />, chips)}
      {open && under.current && createPortal(<FoundPages id={id} got={pages} typed={typed} search={search} at={at} here={here} onPick={pick} onSearch={look} />, under.current)}
    </form>
  );
}

/** Which browser a new address opens in. */
function OpenIn({ choice, here, onPick }: { choice: BrowserChoice; here: string; onPick: (id: string) => void }) {
  const row = useEdgeFade<HTMLDivElement>();
  useEffect(() => { row.ref.current?.querySelector("[aria-pressed=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [here]);
  return (
    // A press keeps the keyboard in the address.
    <div className="wv-chips" role="group" aria-label="Open new addresses in" onMouseDown={(e) => e.preventDefault()} {...row}>
      <span aria-hidden>Open in</span>
      {choice.all.map((b) => <button key={b.id} type="button" className={`chip${b.id === here ? " on" : ""}`} aria-pressed={b.id === here} onClick={() => onPick(b.id)}>{b.name}</button>)}
    </div>
  );
}

const GOES_BY_ITSELF = "It opens here by itself when it is free.";

/** What stands in the page's place while there is none: pages to open, who has the browser, or what went wrong. */
function Cover({ s, who, asking, idle, pages, note, last, sign, ticket, onOpen, onAgain, onAsk }: {
  s: WebState; who: string; asking: boolean; idle: boolean; pages: WebWindowProps["pages"]; note?: ReactNode; last?: ReactNode; sign?: string; ticket: boolean; onOpen: (url: string) => void; onAgain: () => void; onAsk: () => void;
}) {
  if (idle) {
    return (
      <div className="wv-cover start">
        {last ?? (pages.length ? <h4>Opened before</h4> : <p className="muted">Type a web address above to open a page.</p>)}
        {!last && pages.map((p) => (
          <button key={p.url} type="button" onClick={() => onOpen(p.url)}><WindowIcon size={16} /><span>{p.name || shortUrl(p.url)}</span></button>
        ))}
        {note}
      </div>
    );
  }
  const say = (title: string, text: string, action?: React.ReactNode, busy = false) => (
    <div className="wv-cover" role="status">{busy && <span className="spinner" aria-hidden />}<b>{title}</b>{text && <p className="muted">{text}</p>}{action}</div>
  );
  const again = (label: string) => <button type="button" className="btn primary" onClick={onAgain}>{label}</button>;
  if (s.closed?.why === "done") return null;
  if (s.closed) return say("The page was closed", s.closed.text || { idle: "Nobody used it for 30 minutes.", browser: "The browser was closed.", ended: "" }[s.closed.why], again("Open it again"));
  if (s.wait) {
    const { by, place } = s.wait;
    return say(by ? `Used now by "${by.title}"${by.board ? ` (${by.board})` : ""}` : "The browser is busy", sign !== undefined ? "Your sign-in opens here by itself when that task is done with the browser." : `One task at a time can use this browser. ${place > 1 ? `You are number ${place} in line. ` : ""}${GOES_BY_ITSELF}`, undefined, true);
  }
  if (s.error) {
    const { code: why, text } = s.error;
    if (why === "silent") {
      return say("This page doesn't answer", text || "It isn't running on this Mac right now.", (
        <div className="wv-acts">
          {ticket && <button type="button" className="btn primary" disabled={asking} onClick={onAsk}>{asking ? "Asking…" : `Ask ${who} to start it`}</button>}
          <button type="button" className={ticket ? "btn" : "btn primary"} disabled={asking} onClick={onAgain}>Try again</button>
        </div>
      ));
    }
    return say({ failed: "This page didn't open", browser: "The browser can't open this now", busy: "The browser is busy" }[why], text, again("Try again"));
  }
  if (!s.drawn) return say("Opening the page…", "", undefined, true);
  return null;
}
