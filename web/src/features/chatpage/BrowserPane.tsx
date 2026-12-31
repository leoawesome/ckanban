import { useEffect, useRef } from "react";
import { useBackEntry } from "../../app/backEntry";
import { useAlertShuts, useLayer } from "../../lib/layers";
import { quietOutside } from "../../lib/quietOutside";
import { ChatBrowser } from "../webview/AppBrowser";

/** The browser beside the chat, and the same page over the whole window. Back and Esc first make it small again. */
export function BrowserPane({ full, onFull, start, onClose }: { full: boolean; onFull: (on: boolean) => void; /** A link's address; `n`: the next one. */ start: { url: string; n: number } | null; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const small = () => onFull(false);
  useBackEntry(true, onClose, { keep: true });
  useBackEntry(full, small, { keep: true });
  useLayer(small, { active: full });
  useAlertShuts(small, full);
  useEffect(() => (full && box.current?.firstElementChild ? quietOutside(box.current.firstElementChild as HTMLElement) : undefined), [full]);
  // The keyboard goes back to the button it came from.
  useEffect(() => {
    const from = document.activeElement as HTMLElement | null;
    return () => { small(); requestAnimationFrame(() => { if (document.activeElement === document.body) (from?.isConnected && from !== document.body ? from : document.querySelector<HTMLElement>("[data-browser-button]"))?.focus(); }); };
  }, []);
  return <div ref={box} className="chatp-web-box"><ChatBrowser key={start?.n ?? 0} start={start?.url} pane={{ full, onFull }} onClose={onClose} /></div>;
}
