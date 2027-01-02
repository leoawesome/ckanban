import { EmptyFile, isEmptyFile } from "./EmptyFile";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useFrameOver } from "../../app/ticketFrame";
import { DownloadIcon, ExternalIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { fileHref, isStoredName, SENT_REPORT_MAX, sentAs } from "../../lib/attachText";
import { FileLinkContext } from "../../lib/fileLinkContext";
import { TicketLinkContext } from "../../lib/ticketLinkContext";
import { Markdown } from "../chat/Transcript";
import { forPopup, FRAME_CLOSE, openInTab } from "./Outputs";

const GONE = "This file isn't there any more.";
const TOO_BIG = "This file is too big to show here.";

async function readText(stored: string, name: string): Promise<string> {
  if (!isStoredName(stored)) throw new Error(GONE);
  let r: Response;
  try {
    r = await fetch(fileHref(stored, name));
    if (r.ok) return await r.text();
  } catch {
    throw new Error("This file couldn't be read. Close it and try again.");
  }
  throw new Error(r.status === 404 ? GONE : "This file couldn't be read. Close it and try again.");
}

/**
 * A page (.html) or a report (.md) given in a chat, over the chat (the full page on a phone). Its card opens it
 * (Transcript.tsx, which loads this file later: it imports from there and from Outputs). Modal closes it on Esc, ×, a
 * click outside and the phone's Back, and gives the keyboard back to the card.
 *
 * The page is untrusted: it only ever runs in a sealed frame (`sandbox="allow-scripts"`, never `allow-same-origin`) from
 * its text (`srcDoc`), never from the board's own address, so it can't reach the board. Only a stored file is ever read:
 * a card's name can't lead to another address of the board.
 */
export default function SentFile({ stored, name, onClose }: { stored: string; name: string; onClose: () => void }) {
  useFrameOver("window");
  const page = sentAs(stored) === "page";
  const [file, setFile] = useState<{ stored?: string; text?: string; error?: string }>({});
  useEffect(() => {
    let gone = false;
    readText(stored, name).then(
      // The card leaves a big report to the browser; this is for one whose size it didn't know yet.
      (text) => { if (!gone) setFile(!page && text.length > SENT_REPORT_MAX ? { stored, error: TOO_BIG } : { stored, text }); },
      (e: Error) => { if (!gone) setFile({ stored, error: e.message }); },
    );
    return () => { gone = true; };
  }, [stored]);
  const { text, error } = file.stored === stored ? file : {};
  const empty = useMemo(() => isEmptyFile(undefined, text), [text]);
  const doc = useMemo(() => (page && !empty && text !== undefined ? forPopup(text) : undefined), [page, empty, text]);

  // Esc pressed inside the page: only this frame, and only this one word, counts.
  const frame = useRef<HTMLIFrameElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (frame.current && e.source === frame.current.contentWindow && e.data === FRAME_CLOSE) close.current();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const download = { href: fileHref(stored, name, true), download: name };
  // Events here must not reach the chat around the card (its clicks and keys) or the ticket panel (its swipe).
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return createPortal(
    <div onClick={stop} onKeyDown={stop} onPointerDown={stop} onTouchStart={stop}>
      <Modal title={name} onClose={onClose} className={`auto-modal sent-file${page && !empty ? " mock-modal" : ""}`} focusDialog
        beforeClose={<>
          {page && !empty && <button type="button" className="icon-btn" disabled={text === undefined} onClick={() => text !== undefined && openInTab(name, text)}
            aria-label="Open in new tab" title="Open in new tab"><ExternalIcon /></button>}
          <a className="icon-btn" {...download} aria-label={`Download ${name}`} title="Download"><DownloadIcon /></a>
        </>}>
        {text === undefined
          ? <div className="mock-stage"><div className="mock-note muted" role="status">{!error ? "Loading…" : error === GONE ? error : <>{error} <a {...download}>Download it</a></>}</div></div>
          : empty ? <EmptyFile /> : page
            ? <div className="mock-stage"><iframe ref={frame} className="mock-frame" sandbox="allow-scripts" srcDoc={doc} title={`Page: ${name}`} /></div>
            // What its links to files and tickets open would lie under this window, so they stay plain words.
            : <div className="sent-report" tabIndex={0} role="region" aria-label={name}>
                <FileLinkContext.Provider value={null}><TicketLinkContext.Provider value={null}><Markdown text={text} wholeLinks /></TicketLinkContext.Provider></FileLinkContext.Provider>
              </div>}
      </Modal>
    </div>,
    document.body,
  );
}
