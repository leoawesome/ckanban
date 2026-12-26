// The user's own browser, on no ticket: beside the chat or over a phone's screen (ChatBrowser), and Sign in and Look around
// from anywhere (openInApp, shown by InAppHost in app/App.tsx).
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { api, type BoardBrowserView, type SignInPause } from "../../lib/api";
import { useFrameOver } from "../../app/ticketFrame";
import { openBrowsers, useBrowsers } from "../browsers/BrowserChoice";
import { shortUrl } from "./webTalk";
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

/** The pages of each browser since this page of the board loaded, newest first. In memory only: nothing of them is saved.
    Closed before its title came, a page shows its address without what follows a "?": a secret may stand there. */
const been = new Map<string, { url: string; name: string }[]>();
const BEEN_MAX = 6;
const remember = (browser: string) => (url: string, title: string) => {
  const rest = (been.get(browser) ?? []).filter((p) => p.url !== url);
  been.set(browser, [{ url, name: title || shortUrl(url.split(/[?#]/)[0]) }, ...rest].slice(0, BEEN_MAX));
};

/** Those pages, then the sites this browser is known to have been at. */
function pagesOf(b: BoardBrowserView | undefined): WebWindowProps["pages"] {
  if (!b) return [];
  const pages = been.get(b.id) ?? [];
  const seen = new Set(pages.map((p) => new URL(p.url).hostname.replace(/^www\./, "")));
  const sites = [b.lastSite?.site, ...b.signedInByHand.map((s) => s.site)].filter((s): s is string => !!s && !seen.has(s));
  return [...pages, ...[...new Set(sites)].map((s) => ({ url: `https://${s}/`, name: s }))].slice(0, BEEN_MAX);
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
  return what && <Shown key={what.n} what={what} onClose={() => setWhat(null)} />;
}

function Shown({ what, onClose }: { what: InApp; onClose: () => void }) {
  // In the ticket beside the chat it gets the whole window.
  useFrameOver("window");
  const b = useBrowsers()?.boardBrowsers.find((x) => x.id === what.browser);
  return <WebWindow browser={what.browser} url={what.url} sign={what.sign} pages={pagesOf(b)} onPage={remember(what.browser)} onClose={onClose} />;
}

/** The browser of the Chat page and the phone's Menu: the board's default one. Nothing opens until the user picks a page. */
export function ChatBrowser({ pane, onClose }: Pick<WebWindowProps, "pane" | "onClose">) {
  const state = useBrowsers();
  // The one it started with: another default meanwhile doesn't take the page away.
  const [id, setId] = useState<string | null>(null);
  const all = state?.boardBrowsers ?? [];
  const b = all.find((x) => x.id === id) ?? all.find((x) => x.default) ?? all[0];
  useEffect(() => { if (b && b.id !== id) setId(b.id); }, [b?.id]);
  if (!b || b.id !== id) return state && !b ? <NoBrowser pane={!!pane} onClose={onClose} /> : null;
  return <WebWindow key={b.id} browser={b.id} url={null} pages={pagesOf(b)} pane={pane} onPage={remember(b.id)} onClose={onClose}
    note={all.length > 1 && <p className="muted small">Pages open in “{b.name}”, your default browser. For another one, press Look around in <button type="button" className="link-btn" onClick={openBrowsers}>Browsers</button>.</p>} />;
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
