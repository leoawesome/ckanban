import { useEffect, useRef, useState } from "react";
import type { FloatingAi, Profile } from "../../lib/api";
import { useLayer } from "../../lib/layers";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { AiFace, FloatChooser } from "./AiPick";
import { aiName, chatPlace, facesFit, floatingOnly, foldFaces } from "./floatingAis";
import { QuickChatPane } from "./QuickChat";

/** A face's height plus the gap to the next (--ai-face and --sp-3h in styles.css). */
const FACE_STEP = 52 + 10;
/** Room kept above the faces: the top bar, the Edit button and the gaps. */
const FACES_KEEP = 52 + 28 + 16 + 16 + 10;

/**
 * Computer only: a round face for each floating AI at the bottom right (left of the open panel and ticket panel, from
 * --right-cover), and the chat window of the one clicked beside them. One window at a time; the same face or minimise
 * closes it, and the reply keeps going on the board. Hovering the faces shows Edit (the chooser); faces that don't fit
 * the window's height fold into "+N".
 */
export function FloatingChats({ profile, ais, open, fresh, chooser, switchRequest, rightCover, onOpen, onChooser, onSave, onOpenTicket }: {
  profile: Profile;
  /** The px of the window's right edge the panel and ticket panel cover (App's --right-cover). */
  rightCover: number;
  ais: FloatingAi[] | null;
  /** The AI whose window is open (null: closed). */
  open: string | null;
  fresh: Set<string>;
  chooser: boolean;
  switchRequest: number;
  onOpen: (id: string | null) => void;
  onChooser: (open: boolean) => void;
  onSave: (next: FloatingAi[]) => void;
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
  useLayer(() => setMoreOpen(false), { active: moreOpen });
  useEffect(() => {
    if (!moreOpen) return;
    requestAnimationFrame(() => moreRef.current?.querySelector<HTMLElement>("button")?.focus());
    const onDown = (e: MouseEvent) => {
      if (!moreRef.current?.parentElement?.contains(e.target as Node)) setMoreOpen(false);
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
  }, [open]);

  const floating = floatingOnly(ais ?? []);
  const { shown, folded } = foldFaces(floating, facesFit(height - FACES_KEEP, FACE_STEP));
  const toggle = (id: string) => {
    setMoreOpen(false);
    onOpen(open === id ? null : id);
  };
  const face = (a: FloatingAi) => {
    const name = aiName(a, saved);
    const dot = fresh.has(a.id);
    return (
      <button key={a.id} data-ai={a.id} className={`ai-fab${open === a.id ? " on" : ""}`} onClick={() => toggle(a.id)} aria-pressed={open === a.id}
        aria-label={`Chat with ${name}${dot ? ", new reply" : ""}`}>
        <AiFace ai={a} size={52} />
        {dot && <span className="ai-dot" aria-hidden />}
        <span className="ai-tip" aria-hidden>{name}{dot ? " · new reply" : ""}</span>
      </button>
    );
  };
  const foldedOpen = folded.some((a) => a.id === open);
  const place = chatPlace({ width, cover: rightCover, faces: floating.length > 0, big });
  return (
    <>
      <div className={`ai-stack${chooser ? " editing" : ""}`} aria-label="AI chats" role="group">
        <button className="ai-edit" onClick={() => onChooser(!chooser)} aria-expanded={chooser} aria-haspopup="dialog" title="Choose which AIs float">Edit</button>
        {folded.length > 0 && (
          <div className="ai-more-wrap">
            <button className={`ai-fab ai-more${foldedOpen ? " on" : ""}`} onClick={() => setMoreOpen((o) => !o)} aria-expanded={moreOpen} aria-haspopup="menu"
              aria-label={`${folded.length} more AIs${folded.some((a) => fresh.has(a.id)) ? ", new reply" : ""}`}>
              +{folded.length}
              {folded.some((a) => fresh.has(a.id)) && <span className="ai-dot" aria-hidden />}
              <span className="ai-tip" aria-hidden>{folded.length} more</span>
            </button>
            {moreOpen && (
              <div className="inbox-menu ai-more-menu" role="menu" aria-label="More AIs" ref={moreRef}>
                {folded.map((a) => (
                  <button key={a.id} role="menuitem" className="menu-item ai-menu-row" onClick={() => toggle(a.id)}>
                    <AiFace ai={a} size={28} />
                    <span className="ai-row-text"><b>{aiName(a, saved)}</b>{fresh.has(a.id) && <small>new reply</small>}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {/* The first AI sits lowest, nearest the corner. */}
        {[...shown].reverse().map(face)}
      </div>
      {open && (
        <div className={`ai-chat${big ? " big" : ""}`} role="dialog" aria-label="AI chat" style={{ right: place.right, width: place.width }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing) {
              e.preventDefault();
              const was = open;
              onOpen(null);
              // Back to its face (the "+N" face when it is folded).
              requestAnimationFrame(() => (document.querySelector<HTMLElement>(`.ai-fab[data-ai="${CSS.escape(was)}"]`) ?? document.querySelector<HTMLElement>(".ai-more"))?.focus({ preventScroll: true }));
            }
          }}>
          <QuickChatPane key={`${profile.slug}:${open}`} profile={profile} phone={false} ai={open} ais={ais} onOpenTicket={onOpenTicket}
            onSwitchAi={(id) => onOpen(id)} onChoose={() => onChooser(true)} big={big} onBig={toggleBig} onMinimise={() => onOpen(null)}
            switchRequest={switchRequest} />
        </div>
      )}
      {chooser && ais && <FloatChooser ais={ais} phone={false} onSave={onSave} onClose={() => onChooser(false)} />}
    </>
  );
}
