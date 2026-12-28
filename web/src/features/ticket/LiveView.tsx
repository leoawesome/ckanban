// The live picture of a task's browser tab over the whole board window (mockup a), on desktop and phone: the browser's
// name, the page address, "View only" and Close on top, the live line and the zoom at the bottom. It can only be
// watched: a click or tap on the picture says so, and nothing is ever sent to the browser.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useFrameOver } from "../../app/ticketFrame";
import { KeyHint } from "../../components/KeyHint";
import { Modal } from "../../components/Modal";
import { ZoomSlider, ZoomStage, usePinch, useZoom } from "../../components/ZoomPicture";
import { EyeIcon } from "../../components/icons";
import { EMPTY_TAB, shortAddress } from "./liveTab";

/** How long "View only. …" stays after a click. */
const NOTE_MS = 2000;

export function LiveView({ name, url, src, alt, status, error, onClose }: {
  name: string;
  url: string;
  /** null: the tab is empty. */
  src: string | null;
  alt: string;
  /** "● live · 1 s ago", as on the card. */
  status: ReactNode;
  error: string | null;
  onClose: () => void;
}) {
  // In the ticket beside the chat it gets the whole window, as a photo does.
  useFrameOver("window");
  const box = useRef<HTMLDivElement>(null);
  const zoomer = useZoom();
  usePinch(box, zoomer);
  // Counts the clicks, so another one keeps the note for its full time.
  const [note, setNote] = useState(0);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(0), NOTE_MS);
    return () => clearTimeout(t);
  }, [note]);
  return createPortal(
    // Clicks and keys here must not reach the ticket under it.
    <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <Modal bare title={`Browser: ${name}, view only`} onClose={onClose} className="live-view-modal">
        <div ref={box} className="live-view">
          <header className="live-view-top">
            <div className="live-view-who">
              <strong>Browser: {name}</strong>
              <span title={url}>{shortAddress(url)}</span>
            </div>
            <span className="live-view-only"><EyeIcon size={16} />View only</span>
            <button type="button" className="btn" onClick={onClose}>Close<KeyHint keys="Esc" /></button>
          </header>
          {src
            ? <ZoomStage zoomer={zoomer} src={src} alt={alt} label="Browser picture" className={`live-view-stage ${zoomer.zoom > 100 ? "big" : ""}`} onTap={() => setNote((n) => n + 1)} />
            : <div className="live-view-stage"><span className="live-tab-empty">{EMPTY_TAB}</span></div>}
          <footer className="live-view-foot">
            <div className="live-view-status">
              {status}
              {error && <span className="live-tab-error" role="status">No new picture: {error}</span>}
            </div>
            {src && <ZoomSlider zoomer={zoomer} />}
          </footer>
          <div className="live-view-note" role="status">{note > 0 && <span>View only. The AI is using this browser.</span>}</div>
        </div>
      </Modal>
    </div>,
    document.body,
  );
}
