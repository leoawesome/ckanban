import { useEffect, useRef, useState } from "react";
import { ExternalIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { api, onReconnect, subscribe } from "../../lib/api";
import { machine } from "../../lib/host";
import type { InChrome } from "./webTalk";

/** In the page's place: Google refuses sign-ins inside other apps. */
export function GoogleCover({ phone, onOpen }: { phone: boolean; onOpen: () => void }) {
  return (
    <div className="wv-cover">
      <b role="status">Google needs the real Chrome window</b>
      <p className="muted">Google refuses sign-ins inside other apps. Sign in there, then close that window. The page opens again here, signed in.{phone && ` The window opens on your ${machine()}.`}</p>
      <button type="button" className="btn primary" onClick={onOpen}><ExternalIcon size={16} /> Open Chrome window</button>
    </div>
  );
}

/**
 * The page is in the Chrome window (or that window waits for a task). `onBack`: open it here again, by itself once the
 * window closed, as the board's own news says.
 */
export function ChromeCover({ chrome, browser, onBack }: { chrome: InChrome; browser: string; onBack: () => void }) {
  const [queued, setQueued] = useState(chrome.state === "queued");
  const [closing, setClosing] = useState(false);
  const back = useRef(onBack);
  back.current = onBack;
  const failed = chrome.state === "failed";
  useEffect(() => {
    if (failed) return;
    let live = true, latest = 0;
    const look = () => {
      const n = ++latest;
      api.browsers().then((s) => {
        if (!live || n !== latest) return;
        const b = s.boardBrowsers.find((x) => x.id === browser);
        if (b?.plainWindow || b?.windowPending) return setQueued(!b.plainWindow);
        live = false;
        back.current();
      }, () => {});
    };
    look();
    const off = [subscribe((e) => { if (e.type === "browsers.updated") look(); }), onReconnect(look)];
    return () => { live = false; off.forEach((f) => f()); };
  }, [browser, failed]);
  const end = async () => {
    setClosing(true);
    try {
      await (queued ? api.cancelBoardBrowserWindow(browser) : api.closeBoardBrowser(browser));
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
      setClosing(false);
    }
  };
  if (failed) {
    return (
      <div className="wv-cover" role="status">
        <b>The Chrome window didn't open</b>
        {chrome.text && <p className="muted">{chrome.text}</p>}
        <button type="button" className="btn primary" onClick={onBack}>Open the page here</button>
      </div>
    );
  }
  return (
    <div className="wv-cover">
      <b role="status">{queued ? "The Chrome window is next" : `The page is open in Chrome on your ${machine()}`}</b>
      <p className="muted">{queued ? chrome.text : "Close that window when you are done. The page then opens again here."}</p>
      <button type="button" className="btn" disabled={closing} onClick={() => void end()}>{closing ? "Closing…" : queued ? "Stay here" : "Close that window"}</button>
    </div>
  );
}
