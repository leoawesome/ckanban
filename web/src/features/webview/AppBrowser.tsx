// The user's own browser, on no ticket: beside the chat or over a phone's screen (ChatBrowser), and Sign in and Look around
// from anywhere (openInApp, shown by InAppHost in app/App.tsx).
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { api, type BoardBrowserView, type SignInPause } from "../../lib/api";
import { useFrameOver } from "../../app/ticketFrame";
import { openBrowsers, useBrowsers } from "../browsers/BrowserChoice";
import { WebWindow, type WebWindowProps } from "./WebWindow";

/** `sign`: the user signs in to this site ("" when they choose one), and tasks wait. Without it they look around. */
export interface InApp { browser: string; url: string | null; sign?: string }

const OPEN = "ckanban:open-in-app";
export const openInApp = (what: InApp) => window.dispatchEvent(new CustomEvent<InApp>(OPEN, { detail: what }));

const at = (site: string | null | undefined) => (site ? `https://${site}/` : null);

/** Sign in or Look around from a browser's page: the page the Chrome window opens at, else the last site it was at. */
export const openBrowserInApp = (b: BoardBrowserView, sign: boolean, url?: string) =>
  openInApp({ browser: b.id, url: url ?? b.startUrl ?? at(b.lastSite?.site), ...(sign ? { sign: "" } : {}) });

/** A waiting task's Sign in. False: this browser uses a Chrome window. */
export function signInInApp(p: Pick<SignInPause, "inApp" | "browser" | "url" | "site" | "siteName">): boolean {
  if (!p.inApp) return false;
  openInApp({ browser: p.browser, url: p.url ?? at(p.site), sign: p.siteName });
  return true;
}

/** For a sign-in: the sites this browser is known to have been at. */
function sitesOf(b: BoardBrowserView | undefined): WebWindowProps["pages"] {
  const sites = b ? [b.lastSite?.site, ...b.signedInByHand.map((s) => s.site)].filter((s): s is string => !!s) : [];
  return [...new Set(sites)].slice(0, 6).map((s) => ({ url: `https://${s}/`, name: s }));
}

/** Shows what `openInApp` asked for, over everything else. */
export function InAppHost() {
  const [what, setWhat] = useState<(InApp & { n: number }) | null>(null);
  useEffect(() => {
    let n = 0;
    const open = (e: Event) => setWhat({ ...(e as CustomEvent<InApp>).detail, n: ++n });
    window.addEventListener(OPEN, open);
    return () => window.removeEventListener(OPEN, open);
  }, []);
  return what && <Shown key={what.n} what={what} onClose={() => setWhat(null)} onOther={(browser, url) => setWhat({ browser, url, n: what.n + 1 })} />;
}

function Shown({ what, onClose, onOther }: { what: InApp; onClose: () => void; onOther: (browser: string, url: string) => void }) {
  // In the ticket beside the chat it gets the whole window.
  useFrameOver("window");
  const b = useBrowsers()?.boardBrowsers.find((x) => x.id === what.browser);
  // A sign-in is for this browser: no pages of the others there.
  const signing = what.sign !== undefined;
  return <WebWindow browser={what.browser} url={what.url} sign={what.sign} pages={signing ? sitesOf(b) : []} named={signing ? undefined : b?.name} onOther={signing ? undefined : onOther} onClose={onClose} />;
}

/** The browser of the Chat page and the phone's Menu: the board's default one. Nothing opens until the user picks a page. */
export function ChatBrowser({ pane, onClose }: Pick<WebWindowProps, "pane" | "onClose">) {
  const state = useBrowsers();
  // The one it started with, or the one a visited page is from: another default meanwhile doesn't take the page away.
  const [on, setOn] = useState<{ id: string; url: string | null } | null>(null);
  // Where a new address opens, once the user picked it on the start page. The page of another one opens by itself (onOther).
  const [aim, setAim] = useState<string | null>(null);
  const all = state?.boardBrowsers ?? [];
  const usual = all.find((x) => x.default) ?? all[0];
  const b = all.find((x) => x.id === on?.id) ?? usual;
  useEffect(() => { if (b && b.id !== on?.id) setOn({ id: b.id, url: null }); }, [b?.id]);
  if (!b || b.id !== on?.id) return state && !b ? <NoBrowser pane={!!pane} onClose={onClose} /> : null;
  return <WebWindow key={b.id} browser={b.id} url={on.url} pages={[]} pane={pane} named={b.id === usual?.id ? undefined : b.name} onOther={(id, url) => { setOn({ id, url }); setAim(null); }} onClose={onClose}
    choice={all.length > 1 ? { all, picked: all.find((x) => x.id === aim)?.id ?? null, onPick: setAim } : undefined} />;
}

function NoBrowser({ pane, onClose }: { pane: boolean; onClose: () => void }) {
  const inside = (
    <div className="wv-none">
      <b>No browser yet</b>
      <p className="muted">Pages open in a browser the board keeps, with its own logins. Add one first.</p>
      <div className="wv-acts">
        <button type="button" className="btn primary" onClick={() => { onClose(); openBrowsers(); }}>Add a browser</button>
        {pane && <button type="button" className="btn" onClick={onClose}>Close</button>}
      </div>
    </div>
  );
  return pane ? <aside className="wv chatp-web" aria-label="Browser">{inside}</aside> : <Modal title="Browser" onClose={onClose}>{inside}</Modal>;
}

/** A sign-in alert carries no address: the task's own wait does. */
export async function pauseOf(board: string, ticket: string, browser: string): Promise<SignInPause | null> {
  const p = (await api.ticket(board, ticket)).signInPause;
  return p?.browser === browser ? p : null;
}
