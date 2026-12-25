import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MenuSheet } from "../../components/MenuSheet";
import type { FloatingAi, Profile } from "../../lib/api";
import { useLayer } from "../../lib/layers";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { ChatFace, FloatChooser } from "./AiPick";
import { aiName, cantLine, chatPlace, faceNews, facesFit, floatingOnly, foldFaces } from "./floatingAis";
import { QuickChatPane } from "./QuickChat";

/** A face's height plus the gap to the next (--ai-face and --sp-3h in styles.css). */
const FACE_STEP = 52 + 10;
/** Room kept above the faces: the top bar, the Edit button and the gaps. */
const FACES_KEEP = 52 + 28 + 16 + 16 + 10;

/** Under this width the message box's key hint would wrap over several lines; its placeholder says the same. */
const HINT_W = 480;

/**
 * Where the open ticket's message box starts (its top left corner); null when none shows. `ticket`: null when not needed.
 * `cover` (the panel's width) changes once the ticket panel has drawn, which is when there is something to measure.
 */
function useTicketBox(ticket: string | null, cover: number): { left: number; top: number } | null {
  const [box, setBox] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => {
    const panel = ticket ? document.querySelector<HTMLElement>(".drawer-wrap > .panel") : null;
    if (!panel) return setBox(null);
    let frame = 0;
    const sizes = new ResizeObserver(() => later());
    // Watching the same box twice would call back at once, every time.
    const watched = new WeakSet<Element>();
    const measure = () => {
      frame = 0;
      let left = Infinity;
      let top = Infinity;
      for (const el of panel.querySelectorAll<HTMLElement>(".composer")) {
        if (!watched.has(el)) {
          watched.add(el);
          sizes.observe(el);
        }
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        left = Math.min(left, Math.floor(r.left));
        top = Math.min(top, Math.floor(r.top));
      }
      const next = left === Infinity ? null : { left, top };
      setBox((b) => (b?.left === next?.left && b?.top === next?.top ? b : next));
    };
    const later = () => { frame ||= requestAnimationFrame(measure); };
    // A tab switch or a loading chat brings the box in later. The slide-in moves it without changing its size.
    const changes = new MutationObserver(later);
    changes.observe(panel, { childList: true, subtree: true });
    panel.addEventListener("animationend", later);
    panel.addEventListener("transitionend", later);
    window.addEventListener("resize", later);
    measure();
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      changes.disconnect();
      panel.removeEventListener("animationend", later);
      panel.removeEventListener("transitionend", later);
      window.removeEventListener("resize", later);
    };
  }, [ticket, cover]);
  return box;
}

/** The typing bubble on a face's top left while its chat replies (mockup b): three dots, still with reduced motion. */
const Typing = () => <span className="ai-typing" aria-hidden><i /><i /><i /></span>;

/**
 * A round face for each floating teammate at the bottom right (left of the open panel and ticket panel, from
 * --right-cover), and the chat window of the one clicked beside them. One window at a time; the same face or minimise
 * closes it, and the reply keeps going on the board. Hovering the faces shows Edit (the chooser); faces that don't fit
 * the window's height fold into "+N". Phones: App.tsx shows the faces over the board only, a tap opens that chat full
 * screen, and the faces stay visible while scrolling.
 */
export function FloatingChats({ sideChat = 0, profile, phone, ais, open, fresh, thinking, chooser, switchRequest, rightCover, ticketId, onOpen, onChooser, onSave, onOpenTicket }: {
  /** Counts the side chats opened from a ticket: a new one shows also in a window that is open already. */
  sideChat?: number;
  profile: Profile;
  phone: boolean;
  /** The px of the window's right edge the panel and ticket panel cover (App's --right-cover). */
  rightCover: number;
  /** The open ticket (null: none): the window stays clear of its message box. */
  ticketId: string | null;
  ais: FloatingAi[] | null;
  /** The face whose window is open (null: closed). */
  open: string | null;
  /** The faces with a new reply (a dot and "New reply" beside the face). */
  fresh: Set<string>;
  /** The faces with a chat still replying while it is closed (a typing bubble); wins over a new reply. */
  thinking: Set<string>;
  chooser: boolean;
  switchRequest: number;
  onOpen: (id: string | null) => void;
  onChooser: (open: boolean) => void;
  onSave: (next: FloatingAi[], before: FloatingAi[]) => void;
  onOpenTicket: (id: string) => void;
}) {
  const saved = useSavedAvatars();
  const [big, setBig] = useState(() => {
    try { return localStorage.getItem("ckanban.aiChat.big") === "1"; } catch { return false; }
  });
  const toggleBig = () => setBig((b) => {
    try { localStorage.setItem("ckanban.aiChat.big", b ? "0" : "1"); } catch {}
    return !b;
  });
  const [height, setHeight] = useState(() => (typeof window === "undefined" ? 800 : window.innerHeight));
  const [width, setWidth] = useState(() => (typeof window === "undefined" ? 1280 : window.innerWidth));
  useEffect(() => {
    const on = () => {
      setHeight(window.innerHeight);
      setWidth(window.innerWidth);
    };
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const moreWrap = useRef<HTMLDivElement>(null);
  useLayer(() => setMoreOpen(false), { active: moreOpen });
  useEffect(() => {
    if (!moreOpen) return;
    requestAnimationFrame(() => moreRef.current?.querySelector<HTMLElement>("button")?.focus());
    const onDown = (e: MouseEvent) => {
      const at = e.target as Node;
      if (!moreWrap.current?.contains(at) && !moreRef.current?.contains(at)) setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [moreOpen]);

  // Esc closes the window from anywhere (a base layer under the rest, so a menu or the ticket panel closes first when
  // the keyboard is there); inside the window it is the window's (onKeyDown below).
  useLayer(() => onOpen(null), { active: !!open, base: true, under: true });

  // A window that opens takes the keyboard into its message box (once the chat has drawn it).
  useEffect(() => {
    if (!open) return;
    let tries = 0;
    const timer = setInterval(() => {
      const box = document.querySelector<HTMLElement>(".ai-chat .composer textarea:not([disabled])");
      if (box || ++tries > 20) clearInterval(timer);
      if (box && !document.querySelector(".ai-chat")?.contains(document.activeElement)) box.focus({ preventScroll: true });
    }, 50);
    return () => clearInterval(timer);
  }, [open, sideChat]);

  const box = useTicketBox(open ? ticketId : null, rightCover);
  const floating = floatingOnly(ais ?? []);
  // Pages end with room for the faces (--ai-stack-h, styles.css), so their last row or button scrolls clear of them.
  const stack = useRef<HTMLDivElement>(null);
  const showsFaces = floating.length > 0;
  useLayoutEffect(() => {
    const el = stack.current;
    if (!el) return;
    const root = document.documentElement;
    const set = () => root.style.setProperty("--ai-stack-h", `${el.offsetHeight}px`);
    set();
    const watch = typeof ResizeObserver === "function" ? new ResizeObserver(set) : null;
    watch?.observe(el);
    return () => { watch?.disconnect(); root.style.removeProperty("--ai-stack-h"); };
  }, [showsFaces]);
  // Leave the top of the phone board clear and leave room for the bottom bar.
  const fit = facesFit(height - FACES_KEEP, FACE_STEP);
  const { shown, folded } = foldFaces(floating, phone ? Math.min(3, Math.max(2, fit - 2)) : fit);
  if (phone && !floating.length) return null;
  const toggle = (id: string) => {
    setMoreOpen(false);
    onOpen(open === id ? null : id);
  };
  const face = (a: FloatingAi) => {
    const name = aiName(a, saved);
    const news = faceNews(a.id, thinking, fresh);
    const dot = news === "new reply";
    const more = [cantLine(a), news].filter(Boolean);
    return (
      <button key={a.id} data-ai={a.id} className={`ai-fab${open === a.id ? " on" : ""}`} onClick={() => toggle(a.id)} aria-pressed={open === a.id}
        aria-label={[`Chat with ${name}`, ...more].join(", ")}>
        <ChatFace ai={a} size={50} unread={dot} />
        {news === "thinking" && <Typing />}
        {dot && <span className="ai-dot" aria-hidden />}
        {dot && <span className="ai-new" aria-hidden>New reply</span>}
        <span className="ai-tip" aria-hidden>{[name, ...more].join(" · ")}</span>
      </button>
    );
  };
  const foldedOpen = folded.some((a) => a.id === open);
  const foldedThinking = folded.some((a) => thinking.has(a.id));
  const foldedNew = folded.some((a) => fresh.has(a.id));
  const rowLine = (a: FloatingAi) => {
    const news = faceNews(a.id, thinking, fresh);
    return [cantLine(a), news === "thinking" ? "thinking…" : news].filter(Boolean).join(" · ");
  };
  // On a phone it is a sheet over the whole page, outside the faces' own layer (they sit under the bottom bar's).
  const moreMenu = (
    <MenuSheet onClose={() => setMoreOpen(false)}>
      <div className="inbox-menu ai-more-menu" role="menu" aria-label="More teammates" ref={moreRef}>
        {folded.map((a) => (
          <button key={a.id} role="menuitem" className="menu-item ai-menu-row" onClick={() => toggle(a.id)}>
            <ChatFace ai={a} size={28} unread={faceNews(a.id, thinking, fresh) === "new reply"} />
            <span className="ai-row-text"><b>{aiName(a, saved)}</b>{rowLine(a) && <small>{rowLine(a)}</small>}</span>
          </button>
        ))}
      </div>
    </MenuSheet>
  );
  const place = chatPlace({ width, height, cover: rightCover, faces: floating.length > 0, big, box });
  return (
    <>
      <div ref={stack} className={`ai-stack${chooser ? " editing" : ""}${open ? " chatting" : ""}`} aria-label="Chats with teammates" role="group">
        {!phone && <button className="ai-edit" onClick={() => onChooser(!chooser)} aria-expanded={chooser} aria-haspopup="dialog" title="Choose who floats">Edit</button>}
        {folded.length > 0 && (
          <div className="ai-more-wrap" ref={moreWrap}>
            <button className={`ai-fab ai-more${foldedOpen ? " on" : ""}`} onClick={() => setMoreOpen((o) => !o)} aria-expanded={moreOpen} aria-haspopup="menu"
              aria-label={[`${folded.length} more teammates`, foldedThinking ? "thinking" : null, foldedNew ? "new reply" : null].filter(Boolean).join(", ")}>
              +{folded.length}
              {foldedThinking && <Typing />}
              {foldedNew && <span className="ai-dot" aria-hidden />}
              <span className="ai-tip" aria-hidden>{folded.length} more</span>
            </button>
            {moreOpen && (phone ? createPortal(moreMenu, document.body) : moreMenu)}
          </div>
        )}
        {/* The first one sits lowest, nearest the corner. */}
        {[...shown].reverse().map(face)}
      </div>
      {open && (
        <div className={`ai-chat${big ? " big" : ""}${place.width < HINT_W ? " slim" : ""}`} role="dialog" aria-label="Chat" style={{ right: place.right, width: place.width, "--ai-chat-bottom": `max(${place.bottom}px, var(--chat-floor, 0px))` } as CSSProperties}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing) {
              e.preventDefault();
              const was = open;
              onOpen(null);
              // Back to its face (the "+N" face when it is folded).
              requestAnimationFrame(() => (document.querySelector<HTMLElement>(`.ai-fab[data-ai="${CSS.escape(was)}"]`) ?? document.querySelector<HTMLElement>(".ai-more"))?.focus({ preventScroll: true }));
            }
          }}>
          <QuickChatPane key={`${profile.slug}:${open}:${sideChat}`} profile={profile} phone={false} ai={open} ais={ais} onOpenTicket={onOpenTicket}
            onSwitchAi={(id) => onOpen(id)} onChoose={() => onChooser(true)} big={big} onBig={toggleBig} onMinimise={() => onOpen(null)}
            switchRequest={switchRequest} />
        </div>
      )}
      {!phone && chooser && ais && <FloatChooser ais={ais} phone={false} onSave={onSave} onClose={() => onChooser(false)} />}
    </>
  );
}
