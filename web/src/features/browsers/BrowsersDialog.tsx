import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, subscribe, type BoardBrowserView, type BrowserHolder, type BrowserPick, type BrowsersState, type ChromeBrowser, type CopiedLogin, type LoginHealth } from "../../lib/api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Modal } from "../../components/Modal";
import { FormError, LoadState, SavedNote, useSavedFlash } from "../../components/formParts";
import { ChevronRightIcon, PlusIcon, StarIcon } from "../../components/icons";
import { timeAgo } from "../../lib/time";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { useBackEntry } from "../../app/backEntry";
import { machine } from "../../lib/host";
import { PhoneBar } from "../schedules/AutomationsDialog";
import { allowedText, goneName, isGone, realPicks } from "./browserLabels";
import { BoardBrowsersDialog, boardAllowed, cleanPicks, goneText, ownPicks } from "./BrowserChoice";
import { NewBrowserDialog, SharingChoice } from "./NewBrowserDialog";
import { handUrl, signedRows, type SiteRow } from "./signedSites";
import { openBrowserInApp } from "../webview/AppBrowser";
import { queuedLine } from "./signInWords";

/** What the right side (on a phone: its own screen) shows: one board browser, your own Chrome, or each board's choice. */
type Pane = { kind: "browser"; id: string } | { kind: "own" } | { kind: "boards" };
const samePane = (a: Pane | null, b: Pane) => !!a && a.kind === b.kind && (a.kind !== "browser" || (b.kind === "browser" && a.id === b.id));

/** Who uses a browser now: its holders, plus the task that has a one-at-a-time browser's turn when it isn't one of them. */
function usersOf(b: BoardBrowserView): BrowserHolder[] {
  const holders = b.holders ?? [];
  const u = b.turn?.usedBy;
  if (u?.kind === "chat") {
    const id = u.id.slice("chat:".length);
    if (holders.some((h) => h.kind === "chat" && h.slug === u.slug && h.id === id)) return holders;
    return [...holders, { kind: "chat", slug: u.slug, id, title: null, board: u.board }];
  }
  if (!u || holders.some((h) => h.kind !== "chat" && h.slug === u.slug && h.id === u.id)) return holders;
  return [...holders, { kind: "task", slug: u.slug, id: u.id, title: u.title, board: u.board }];
}

/** "1 task waiting for its turn" / "3 tasks waiting for their turn" (mockup a), or "" when nobody waits. */
const waitingText = (n: number) => (n > 0 ? `${n} task${n === 1 ? "" : "s"} waiting for ${n === 1 ? "its" : "their"} turn` : "");

/**
 * A board browser's line in the list: default, sharing, how many tasks use it (a one-at-a-time browser: how many wait,
 * then who has its turn, last so a long title is what gets cut), and sign-in.
 */
function listLine(b: BoardBrowserView): string {
  const parts: string[] = [];
  if (b.default) parts.push("Default");
  parts.push(b.sharing === "single" ? "One at a time" : "Shared");
  const waiting = b.turn?.waiting ?? 0;
  if (b.sharing === "single") {
    if (waiting > 0) parts.push(`${waiting} waiting`);
    const user = usersOf(b).find((h) => h.kind !== "chat" && h.title);
    if (user) parts.push(`used by ${user.title}`);
    else if (b.turn?.usedBy?.kind === "chat") parts.push("used by a quick chat");
    else if (b.inUse > 0 || b.turn?.usedBy) parts.push("in use");
  } else if (b.holders?.some((h) => h.kind === "chat")) {
    parts.push(b.inUse === 1 ? "used by a quick chat" : `${b.inUse} using it now`);
  } else if (b.inUse > 0) parts.push(`${b.inUse} task${b.inUse === 1 ? "" : "s"} now`);
  if (b.signIn === "Needs sign-in") parts.push("needs sign-in");
  else if (b.signIn === "Signed in" && !b.inUse && !b.turn?.usedBy && !waiting) parts.push("signed in");
  return parts.map((p, i) => (i ? p : p[0].toUpperCase() + p.slice(1))).join(" · ");
}

/**
 * the Browsers window (mockup b, the Automations frame): the board's browsers in a list (default first in its own order,
 * your own Chrome as one row, each board's choice), then the picked one's page: name, Sign in to a site and Look
 * around, its sites, what it is for, sharing, Import more logins, Make default, Remove. A phone shows the list, then one page.
 */
export function BrowsersDialog({ onClose, onOpenTicket }: {
  onClose: () => void;
  /** Opens a holder's ticket (on its board). */
  onOpenTicket?: (board: string, id: string) => void;
}) {
  const phone = usePhone();
  const [state, setState] = useState<BrowsersState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pane, setPane] = useState<Pane | null>(null);
  /** Phone only: the picked page is showing (else the list). */
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  /** What the last login copy said, shown on that browser's page. */
  const [copyMsg, setCopyMsg] = useState<{ id: string; text: string } | null>(null);
  useNow();

  const load = () => void api.browsers().then((s) => { setState(s); setError(null); }, (e) => setError(e.message));
  useEffect(() => {
    load();
    return subscribe((e) => (e.type === "browsers.updated" || e.type === "profile.updated") && load());
  }, []);
  // Desktop opens on the default browser; a removed browser's page falls back to it.
  const boardBrowsers = state?.boardBrowsers ?? [];
  const fallback: Pane | null = boardBrowsers.length ? { kind: "browser", id: (boardBrowsers.find((b) => b.default) ?? boardBrowsers[0]).id } : state ? { kind: "own" } : null;
  const current: Pane | null = pane && (pane.kind !== "browser" || boardBrowsers.some((b) => b.id === pane.id)) ? pane : fallback;

  const list = useRef<HTMLDivElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  const scrollTop = useRef(0);
  const open = (p: Pane) => {
    scrollTop.current = list.current?.scrollTop ?? 0;
    setPane(p);
    setPhoneOpen(true);
  };
  const back = () => setPhoneOpen(false);
  useBackEntry(phone && phoneOpen, back);

  const detail = phone && phoneOpen;
  // Only restore on return, never on a background refresh or initial desktop load.
  const wasDetail = useRef(false);
  useLayoutEffect(() => {
    const returning = wasDetail.current && !detail;
    wasDetail.current = detail;
    if (!returning || !list.current) return;
    const row = selected.current ?? list.current.querySelector("button");
    list.current.scrollTop = scrollTop.current;
    if (phone || document.activeElement === document.body) row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  }, [detail, phone]);

  const picked = current?.kind === "browser" ? boardBrowsers.find((b) => b.id === current.id) ?? null : null;
  const title = !detail ? "Browsers" : picked ? picked.name : current?.kind === "own" ? "Your own Chrome" : "Browsers each board uses";

  return (
    <Modal title={title} onClose={onClose} wide className="auto-modal bw-modal" bare={detail} focusDialog>
      {!state && <LoadState error={error} onRetry={load} rows={3} className="browsers-loading" />}
      {state && (
        <div className="auto-wrap">
          {!detail && (
            <div className="auto-side bw-side">
              {phone && (
                <p className="auto-intro bw-list-intro">
                  Chromes the board keeps on your {machine()}, each with its own logins. Each board uses only the browsers on its own list. A board with nothing set uses only the default browser.
                </p>
              )}
              {!state.chrome.installed && state.chrome.message && <div className="browsers-note bw-side-note">{state.chrome.message}</div>}
              <div ref={list} className="auto-list" role="list" aria-label="Browsers">
                {boardBrowsers.map((b) => {
                  const p: Pane = { kind: "browser", id: b.id };
                  const warn = b.signIn === "Needs sign-in";
                  const tone = warn ? "blocked" : b.signIn === "Signed in" ? "ok" : "";
                  return (
                    <button key={b.id} type="button" ref={samePane(current, p) ? selected : undefined}
                      role="listitem" className={`auto-item${!phone && samePane(current, p) ? " sel" : ""}`} onClick={() => open(p)}>
                      <span className={`auto-dot ${tone}`} role="img" aria-label={b.signIn} title={b.signIn} />
                      <span className="auto-item-main">
                        <span className="auto-item-name">{b.name}{b.default && <StarIcon size={12} className="bw-star" />}</span>
                        <span className="auto-item-sub">{listLine(b)}</span>
                      </span>
                      {phone && <ChevronRightIcon size={16} className="auto-chev" />}
                    </button>
                  );
                })}
                <button type="button" ref={current?.kind === "own" ? selected : undefined}
                  role="listitem" className={`auto-item${!phone && current?.kind === "own" ? " sel" : ""}`} onClick={() => open({ kind: "own" })}>
                  <span className="auto-dot" role="img" aria-label={state.ownChrome ? "On" : "Off"} />
                  <span className="auto-item-main">
                    <span className="auto-item-name">Your own Chrome</span>
                    <span className="auto-item-sub">Claude only · {state.ownChrome ? "on" : "off"}</span>
                  </span>
                  {phone && <ChevronRightIcon size={16} className="auto-chev" />}
                </button>
                {state.boards.length > 0 && (
                  <button type="button" ref={current?.kind === "boards" ? selected : undefined}
                    role="listitem" className={`auto-item bw-boards-item${!phone && current?.kind === "boards" ? " sel" : ""}`} onClick={() => open({ kind: "boards" })}>
                    <span className="auto-item-main">
                      <span className="auto-item-name">Browsers each board uses</span>
                      <span className="auto-item-sub">{state.boards.length} board{state.boards.length === 1 ? "" : "s"}</span>
                    </span>
                    {phone && <ChevronRightIcon size={16} className="auto-chev" />}
                  </button>
                )}
              </div>
              <div className="auto-side-actions">
                <button type="button" className="btn icon-label" disabled={!state.chrome.installed} onClick={() => setAdding(true)}><PlusIcon size={14} aria-hidden /> New browser</button>
              </div>
            </div>
          )}
          {(!phone || phoneOpen) && current && (
            <div className="auto-main">
              {phone && <PhoneBar title={title} onBack={back} />}
              <div className="bw-pane">
                {picked && (
                  <BrowserPage key={picked.id} browser={picked} state={state} only={boardBrowsers.length === 1} chromeInstalled={state.chrome.installed}
                    setState={setState} onOpenTicket={onOpenTicket} copyMsg={copyMsg?.id === picked.id ? copyMsg.text : null}
                    onCopied={(text, s) => { setState(s); setCopyMsg(text ? { id: picked.id, text } : null); }} />
                )}
                {current.kind === "own" && <OwnChromePage state={state} setState={setState} />}
                {current.kind === "boards" && <BoardsPage state={state} onSaved={setState} />}
              </div>
            </div>
          )}
        </div>
      )}
      {adding && (
        <NewBrowserDialog onClose={() => setAdding(false)}
          onDone={(id, message, s) => {
            setState(s);
            setAdding(false);
            setPane({ kind: "browser", id });
            setPhoneOpen(true);
            setCopyMsg(message ? { id, text: message } : null);
          }} />
      )}
    </Modal>
  );
}

/** One board browser's page (mockup b's right side). */
function BrowserPage({ browser: b, state, only, chromeInstalled, setState, onOpenTicket, copyMsg, onCopied }: {
  browser: BoardBrowserView;
  state: BrowsersState;
  /** The only board browser: it can't be removed ("Any board browser" needs one to start in). */
  only: boolean;
  chromeInstalled: boolean;
  setState: (s: BrowsersState) => void;
  onOpenTicket?: (board: string, id: string) => void;
  copyMsg: string | null;
  onCopied: (message: string | null, s: BrowsersState) => void;
}) {
  const phone = usePhone();
  const [name, setName] = useState(b.name);
  const [note, setNote] = useState(b.note);
  const [startUrl, setStartUrl] = useState(b.startUrl ?? "");
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [importing, setImporting] = useState(false);
  const [copied, setCopied] = useState<CopiedLogin[] | null>(null);
  const [health, setHealth] = useState<Record<string, LoginHealth>>({});
  /** The site (or "all") being copied again now. */
  const [redo, setRedo] = useState<string | null>(null);
  const saved = useSavedFlash();
  useEffect(() => setName(b.name), [b.name]);
  useEffect(() => setNote(b.note), [b.note]);
  useEffect(() => setStartUrl(b.startUrl ?? ""), [b.startUrl]);
  // Its copied sites and whether each login still holds: read when the page opens and after an import or copy (its
  // record, marks and own cookie file's end dates; never on a timer).
  const [readStatus, setReadStatus] = useState<"loading" | "ready" | "failed">("loading");
  const latestRead = useRef(0);
  const sitesHeading = useRef<HTMLHeadingElement>(null);
  const loadCopied = () => {
    const read = ++latestRead.current;
    setReadStatus("loading");
    void api.copiedLogins(b.id).then((r) => {
      if (read !== latestRead.current) return;
      setCopied(r.sites);
      setHealth(r.health ?? {});
      setReadStatus("ready");
    }, () => {
      if (read === latestRead.current) setReadStatus("failed");
    });
  };
  useEffect(loadCopied, [b.id]);
  // The sign-in window closed: what it saved shows at once.
  const wasSigningIn = useRef(false);
  useEffect(() => {
    if (wasSigningIn.current && !b.plainWindow) loadCopied();
    wasSigningIn.current = !!b.plainWindow;
  }, [!!b.plainWindow]);

  const run = async <T extends BrowsersState>(what: string, fn: () => Promise<T>): Promise<T | null> => {
    setBusy(what);
    setError(null);
    try {
      const r = await fn();
      setState(r);
      return r;
    } catch (e) {
      setError((e as Error).message);
      return null;
    } finally {
      setBusy(null);
    }
  };
  /** Off, or a board from before it: Sign in and Look around are Chrome windows. */
  const inApp = b.inApp ?? false;
  /** Sign in to a site: the sign-in window (tasks wait until it closes), at `url` when the site is known. The page's
   * own note says that it is open or queued. */
  const signIn = (url?: string) => { setMessage(null); if (inApp) openBrowserInApp(b, true, url); else void run("signin", () => api.signInBoardBrowser(b.id, url)); };
  /** Look around: the normal window, where tasks keep working. */
  const look = () => { setMessage(null); if (inApp) openBrowserInApp(b, false); else void run("look", () => api.openBoardBrowser(b.id)); };
  const close = async () => {
    setMessage(null);
    const r = await run("close", () => api.closeBoardBrowser(b.id));
    if (r) setMessage(r.message);
  };
  const saveName = async () => {
    const clean = name.trim();
    if (!clean || clean === b.name) { setName(b.name); return; }
    if (await run("rename", () => api.updateBoardBrowser(b.id, { name: clean }))) saved.flash();
    else setName(b.name);
  };
  const saveNote = async () => {
    const clean = note.trim();
    if (clean === b.note) return;
    if (await run("note", () => api.updateBoardBrowser(b.id, { note: clean || null }))) saved.flash();
  };
  const saveStart = async () => {
    const v = startUrl.trim();
    if (v === (b.startUrl ?? "")) return;
    if (!(await run("start", () => api.updateBoardBrowser(b.id, { startUrl: v || null })))) setStartUrl(b.startUrl ?? "");
    else saved.flash();
  };

  const needsSignIn = b.signIn === "Needs sign-in";
  /** The sign-in window is open: tasks wait for it. */
  const signingIn = !!b.plainWindow;
  const looking = b.state === "visible" && !signingIn;
  /** The site it is signed out of, else its start page. */
  const signInAt = needsSignIn && b.signInSite ? handUrl(b.signInSite) : undefined;
  const running = b.state === "hidden" || b.state === "visible";
  const inUse = b.inUse > 0;
  const users = usersOf(b);
  const waiting = b.turn?.waiting ?? 0;
  const stateText = b.state === "visible" ? `Window open on your ${machine()}` : b.state === "hidden" ? "Window hidden"
    : b.state === "starting" ? "Starting…" : b.state === "closing" ? "Closing…" : "Not running";
  const used = b.lastUsedAt ? `used ${timeAgo(b.lastUsedAt)}` : "not used yet";
  const ids = `bw-${b.id}`;
  // Signed in to: each copied site, then each site signed in to by hand in its window (newest first), plus the site it
  // is logged out of when that isn't one of them (a Google login page counts for google.com); each with "Signed in",
  // "Ends soon" or "Signed out" and its fix (signedSites.ts).
  const outSite = needsSignIn ? b.signInSite : null;
  const rows = signedRows(copied ?? [], b.signedInByHand ?? [], health, outSite, Date.now());
  const outRows = rows.filter((r) => r.tone === "out");
  const copyOut = outRows.filter((r) => r.fix?.kind === "copy");
  const anyCopy = rows.some((r) => r.tone !== "ok" && r.fix?.kind === "copy");
  /** Copies the rows' sites again from the Chrome profile each came from (one call per profile). */
  const copyAgain = async (list: SiteRow[], key: string) => {
    setRedo(key);
    setError(null);
    setMessage(null);
    const byProfile = new Map<string, string[]>();
    for (const r of list) if (r.fix?.kind === "copy") byProfile.set(r.fix.profile, [...(byProfile.get(r.fix.profile) ?? []), r.site]);
    const said: string[] = [];
    try {
      for (const [profile, sites] of byProfile) said.push((await api.copyLogins(b.id, profile, sites)).message);
      setMessage(said.join(" "));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRedo(null);
      loadCopied();
    }
  };
  const fixButton = (r: SiteRow) => {
    if (!r.fix) return null;
    const primary = r.tone === "out" ? " primary" : "";
    if (r.fix.kind === "hand") {
      return <button className="btn small" aria-label={`Sign in to ${r.site}`} disabled={!chromeInstalled || !!busy || !!redo || signingIn || b.windowPending} onClick={() => signIn(handUrl(r.site))}>Sign in</button>;
    }
    return (
      <button className={`btn small${primary}`} disabled={!chromeInstalled || !!busy || !!redo} onClick={() => void copyAgain([r], r.site)}>
        {redo === r.site ? "Copying…" : `Copy again from “${r.fix.from}”`}
      </button>
    );
  };

  return (
    <div className="bw-page">
      <div className="bw-title">
        <input className="auto-name" value={name} data-saved={b.name} maxLength={40} aria-label="Browser name" onChange={(e) => setName(e.target.value)}
          onBlur={() => void saveName()}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") { e.stopPropagation(); setName(b.name); } }} />
        {b.default && <span className="bw-chip"><StarIcon size={12} aria-hidden /> Default</span>}
        <SavedNote shown={saved.shown} />
      </div>
      <div className="muted small bw-status">
        <span className={`browser-tag${needsSignIn ? " warn" : b.signIn === "Not checked" ? " off" : ""}`}>{b.signIn}</span>
        {stateText} · {used}
      </div>
      {signingIn ? (
        <SignInNote waiting={b.plainWindow?.waiting ?? []} closing={busy === "close" || !!b.plainWindow?.closing} app={!!b.plainWindow?.app} onShow={() => openBrowserInApp(b, true, signInAt)} onDone={() => void close()} onOpenTicket={onOpenTicket} />
      ) : (inUse || users.length > 0 || waiting > 0) && (
        <BrowserHolders holders={users} inUse={inUse} waiting={waiting} windowOpen={looking} pending={b.windowPending} onOpenTicket={onOpenTicket} />
      )}
      {!signingIn && b.windowPending ? (
        <div className="bw-note" role="status">
          <span>
            <strong>{b.signInPending ? "Your sign-in is next" : "Your window is next"}</strong>{" "}
            {queuedLine(users.filter((h) => !h.paused).map((h) => (h.kind === "chat" ? "a quick chat" : h.title ?? "a task that was deleted")), machine(), !!b.signInPending)}
          </span>
          <div className="browser-acts">
            {b.signInPending && <button className="btn primary" disabled={!!busy} onClick={() => void run("now", () => api.openBoardBrowserWindowNow(b.id))}>{busy === "now" ? "Opening…" : "Open it now"}</button>}
            <button className="btn" disabled={!!busy} onClick={() => void run("cancel", () => api.cancelBoardBrowserWindow(b.id))}>Cancel</button>
          </div>
        </div>
      ) : looking ? (
        <div className="bw-note" role="status">
          <span><strong>The window is open on your {machine()}</strong> Tasks keep working. To sign in to something, use Sign in to a site.</span>
          <div className="browser-acts">
            <button className="btn primary" disabled={!chromeInstalled || !!busy} onClick={() => signIn(signInAt)}>{busy === "signin" ? "Opening…" : "Sign in to a site"}</button>
            {!inUse && <button className="btn" disabled={!!busy} onClick={() => void close()}>{busy === "close" ? "Closing…" : "Close window"}</button>}
          </div>
        </div>
      ) : !signingIn && (
        <div className="bw-two">
          <div>
            <button className="btn primary" aria-describedby={`${ids}-signin-hint`} disabled={!chromeInstalled || !!busy} onClick={() => signIn(signInAt)}>{busy === "signin" ? "Opening…" : "Sign in to a site"}</button>
            <span className="muted small" id={`${ids}-signin-hint`}>{phone && !inApp && `Opens on your ${machine()}. `}Tasks wait until you close {inApp ? "it" : "the window"}.</span>
          </div>
          <div>
            <button className="btn" aria-describedby={`${ids}-look-hint`} disabled={!chromeInstalled || !!busy} onClick={look}>{busy === "look" ? "Opening…" : "Look around"}</button>
            <span className="muted small" id={`${ids}-look-hint`}>{phone && !inApp && `Opens on your ${machine()}. `}Tasks keep working while it's open.</span>
          </div>
        </div>
      )}
      {b.inApp !== undefined && (
        <label className="browser-keep bw-in-app">
          <input type="checkbox" role="switch" className="switch" checked={inApp} disabled={!!busy}
            onChange={async (e) => { if (await run("inapp", () => api.updateBoardBrowser(b.id, { inApp: e.target.checked }))) saved.flash(); }} />
          <span>
            Show it inside the app
            <span className="muted small">Off: a Chrome window opens on your {machine()}, as before. Google always uses that window.</span>
          </span>
        </label>
      )}
      {message && <span className="browser-msg small" role="status">{message}</span>}
      {(error || b.error) && <span className="form-error small" role="alert">{error ?? b.error}</span>}
      {needsSignIn && running && <SignInScreen id={b.id} site={b.signInSite} onDone={!signingIn && b.signInWaits ? () => void run("signedin", () => api.boardBrowserSignedIn(b.id)) : undefined} />}
      {copyMsg && <span className="browser-msg small">{copyMsg}</span>}

      <h4 className="bw-h" ref={sitesHeading} tabIndex={-1}>Sites</h4>
      {readStatus === "loading" && <span className="muted small" role="status"><span className="spinner" /> Loading…</span>}
      {readStatus === "failed" && (
        <div className="load-banner err" role="alert">
          <span>{copied === null ? "Couldn't load imported sign-ins." : "Couldn't refresh sign-ins. This list may be out of date."}</span>
          <button type="button" className="btn small" onClick={() => {
            sitesHeading.current?.focus({ preventScroll: true });
            loadCopied();
          }}>Retry</button>
        </div>
      )}
      {rows.length ? (
          <ul className="bw-signed" aria-label="Sites">
            {rows.map((r) => (
              <li key={r.site}>
                <span className="bw-signed-main">
                  <span className="bw-signed-site">{r.site}</span>
                  <span className="bw-signed-sub">{r.sub}</span>
                </span>
                <span className="bw-signed-side">
                  <span className={`browser-tag${r.tone === "out" ? " err" : r.tone === "soon" ? " warn" : ""}`}>{r.label}</span>
                  {fixButton(r)}
                  {r.removable && (
                    <button className="btn small ghost" aria-label={`Remove ${r.site} from this list`} disabled={!!busy || !!redo}
                      onClick={() => void run(`forget-${r.site}`, () => api.forgetBoardBrowserSite(b.id, r.site))}>
                      {busy === `forget-${r.site}` ? "Removing…" : "Remove"}
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        ) : readStatus === "ready" && <span className="muted small">No sign-ins yet. Use Sign in to a site, or import them from a Chrome profile.</span>}
      {copyOut.length > 1 && (
        <button className="btn bw-copy-all" disabled={!chromeInstalled || !!busy || !!redo} onClick={() => void copyAgain(copyOut, "all")}>
          {redo === "all" ? "Copying…" : "Copy all signed-out sites again"}
        </button>
      )}
      {anyCopy && <span className="muted small">Copying again reads the same Chrome profile as before; your {machine()} may ask for its password once.</span>}

      <h4 className="bw-h"><label htmlFor={`${ids}-note`}>What it is for</label></h4>
      <input id={`${ids}-note`} value={note} data-saved={b.note ?? undefined} maxLength={120} placeholder="e.g. General web work, GitHub, Google Docs" onChange={(e) => setNote(e.target.value)}
        onBlur={() => void saveNote()} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
      <span className="muted small">Every AI reads this to choose the right browser.</span>

      {state.boards.length > 0 && <BoardsThatUse browser={b} state={state} setState={setState} />}

      <h4 className="bw-h" id={`${ids}-sharing`}>Sharing</h4>
      <SharingChoice name={`${ids}-sharing`} labelledBy={`${ids}-sharing`} value={b.sharing} disabled={!!busy}
        onChange={async (v) => { if (await run("sharing", () => api.updateBoardBrowser(b.id, { sharing: v }))) saved.flash(); }} />

      <div className="browser-acts bw-acts">
        <button className="btn" disabled={!chromeInstalled || !!busy} onClick={() => setImporting(true)}>Import more logins</button>
        {!b.default && <button className="btn" disabled={!!busy} onClick={async () => { if (await run("default", () => api.updateBoardBrowser(b.id, { default: true }))) saved.flash(); }}>Make default</button>}
        {!inUse && !only && <button className="btn ghost danger" disabled={!!busy} onClick={() => setConfirming(true)}>Remove</button>}
      </div>
      {only && <span className="muted small">It is your only browser, so it can't be removed.</span>}

      <h4 className="bw-h">In the background</h4>
      <label className="browser-keep">
        <input type="checkbox" role="switch" className="switch" checked={b.keepRunning} disabled={!!busy}
          onChange={async (e) => { if (await run("keep", () => api.updateBoardBrowser(b.id, { keepRunning: e.target.checked }))) saved.flash(); }} />
        <span>
          Keep running
          <span className="muted small">Stays open in the background, for tasks that watch a page all day.</span>
        </span>
      </label>
      {b.keepRunning && (
        <label className="browser-start">
          <span className="muted small">Opens at</span>
          <input value={startUrl} data-saved={b.startUrl ?? undefined} maxLength={300} placeholder="e.g. web.whatsapp.com" aria-label="Page it opens at" inputMode="url" autoCapitalize="off" autoCorrect="off"
            onChange={(e) => setStartUrl(e.target.value)} onBlur={() => void saveStart()}
            onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
        </label>
      )}

      {confirming && (
        <ConfirmDialog title={`Remove ${b.name}?`} confirmLabel="Remove" busyLabel="Removing…"
          onCancel={() => setConfirming(false)}
          onConfirm={async () => {
            setState(await api.removeBoardBrowser(b.id));
            setConfirming(false);
          }}>
          This deletes the browser and every login saved in it. Your own Chrome isn't changed.{b.default ? " Another browser becomes the default." : ""}
        </ConfirmDialog>
      )}
      {importing && (
        <NewBrowserDialog importInto={{ id: b.id, name: b.name }} onClose={() => setImporting(false)}
          onDone={(_id, msg, s) => { setImporting(false); onCopied(msg, s); loadCopied(); }} />
      )}
    </div>
  );
}

/** Your own Chrome (Claude only): the opt-in switch, then the Chromes Claude in Chrome has seen, to name or forget. */
function OwnChromePage({ state, setState }: { state: BrowsersState; setState: (s: BrowsersState) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saved = useSavedFlash();
  const act = async (fn: () => Promise<BrowsersState>): Promise<string | null> => {
    try {
      setState(await fn());
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };
  const toggle = async (on: boolean) => {
    setBusy(true);
    const failed = await act(() => api.setOwnChrome(on));
    setError(failed);
    if (!failed) saved.flash();
    setBusy(false);
  };
  const own = state.browsers;
  return (
    <div className="bw-page">
      <div className="bw-title">
        <h3 className="bw-name">Your own Chrome</h3>
        <span className="bw-chip">Claude only</span>
        <SavedNote shown={saved.shown} />
      </div>
      <label className="browser-keep bw-switch">
        <input type="checkbox" role="switch" className="switch" checked={state.ownChrome} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
        <span>
          Let a ticket use my own Chrome when I pick it
          <span className="muted small">
            Only Claude runs can, through the Claude extension, and only on the account it is signed in to. Off: no task ever touches your own Chrome.
          </span>
        </span>
      </label>
      <FormError>{error}</FormError>
      {(state.ownChrome || own.length > 0) && (
        <>
          <h4 className="bw-h">Your Chromes Claude has seen{own.length ? ` · ${own.length}` : ""}</h4>
          {!own.length && <p className="muted small bw-p">None yet. A Chrome shows up here after a Claude task has used it through the extension. Name it to pick it for a ticket.</p>}
          {own.map((b) => (
            <BrowserRow key={b.deviceId} browser={b} connected={state.connected.includes(b.deviceId)} listedAt={state.listedAt}
              onRename={(name) => act(() => api.renameBrowser(b.deviceId, name))}
              onRemove={() => act(() => api.removeBrowser(b.deviceId))} />
          ))}
        </>
      )}
    </div>
  );
}

/**
 * Browsers each board uses (mockup a): a line per board with the browsers it can use (its list, or the default only),
 * a warning when its list names a browser that no longer exists, and Change.
 */
function BoardsPage({ state, onSaved }: { state: BrowsersState; onSaved: (s: BrowsersState) => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const board = state.boards.find((b) => b.slug === editing);
  return (
    <div className="bw-page">
      <h3 className="bw-name">Browsers each board uses</h3>
      <p className="muted small bw-p">A board only reaches the browsers listed here. Tasks, schedules and AIs on it can't pick others. A board with nothing set uses only the default browser.</p>
      <ul className="bw-boards">
        {state.boards.map((p) => {
          const list = realPicks(ownPicks(p));
          const gone = list.filter((x) => isGone(x, state));
          const live = allowedText(state, list);
          return (
            <li key={p.slug}>
              <span className="bw-board-main">
                <span className="bw-board-name">{p.name}</span>
                {live && <span className="muted small">{live}</span>}
                {gone.length > 0 && (
                  <span className="small bw-warn-text">
                    {goneText(gone.map(goneName))}{gone.length === list.length ? " Nothing left: tasks will stop." : ""}
                  </span>
                )}
              </span>
              <button type="button" className="btn" aria-label={`Change browsers for ${p.name}`} onClick={() => setEditing(p.slug)}>Change</button>
            </li>
          );
        })}
      </ul>
      {board && (
        <BoardBrowsersDialog state={state} board={board} onClose={() => setEditing(null)}
          onSave={async (browsers) => {
            await api.updateProfile(board.slug, { browsers });
            onSaved(await api.browsers());
            setEditing(null);
          }} />
      )}
    </div>
  );
}

/** How many boards "Boards that can use it" shows before "Show all". */
const BOARDS_SHOWN = 6;

/**
 * Boards that can use it (mockup b): a tick per board that adds this browser to that board's list or takes it off
 * (the same list as "Browsers each board uses"). On the default browser, a board with no list shows ticked and can't
 * be unticked: it uses the default until it gets a list. Ticking for a board with no list keeps the default it had.
 */
function BoardsThatUse({ browser: b, state, setState }: { browser: BoardBrowserView; state: BrowsersState; setState: (s: BrowsersState) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const me: BrowserPick = { kind: "board", id: b.id };
  const mine = (x: BrowserPick) => x.kind === "board" && x.id === b.id;
  const toggle = async (slug: string, list: BrowserPick[], on: boolean) => {
    // A removed browser still on the board's list is left out: the server refuses a list that names one.
    const kept = (list.length ? list : boardAllowed(state, null)).filter((x) => !isGone(x, state));
    const next = on ? [...kept, me] : kept.filter((x) => !mine(x));
    setBusy(slug);
    setError(null);
    try {
      await api.updateProfile(slug, { browsers: cleanPicks(next) });
      setState(await api.browsers());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const boards = all ? state.boards : state.boards.slice(0, BOARDS_SHOWN);
  const more = state.boards.length - boards.length;
  return (
    <>
      <h4 className="bw-h">Boards that can use it</h4>
      <div className="bw-board-ticks" role="group" aria-label="Boards that can use it">
        {boards.map((p) => {
          const list = realPicks(ownPicks(p));
          const byDefault = b.default && !list.length;
          const on = byDefault || list.some(mine);
          const hint = byDefault ? "no list, uses the default" : b.default ? (on ? "in its list" : "has its own list") : null;
          const id = `bw-${b.id}-board-${p.slug}`;
          return (
            <label key={p.slug} htmlFor={id} className={`bw-tick bw-board-tick${byDefault ? " off" : ""}`}>
              <input id={id} type="checkbox" checked={on} disabled={byDefault || !!busy} onChange={(e) => void toggle(p.slug, list, e.target.checked)} />
              <span className="bw-board-tick-name">{p.name}</span>
              {busy === p.slug ? <span className="muted small"><span className="spinner" /> Saving…</span> : hint && <span className="muted small">{hint}</span>}
            </label>
          );
        })}
        {more > 0 && <button type="button" className="btn ghost small bw-show-all" onClick={() => setAll(true)}>Show {more} more board{more === 1 ? "" : "s"}</button>}
      </div>
      <FormError>{error}</FormError>
      <span className="muted small">
        {b.default
          ? "Boards with no list always use the default. To take it off one of those, give that board a list."
          : "Ticking a board adds this browser to that board's list; unticking takes it off. Same list as \"Browsers each board uses\"."}
      </span>
    </>
  );
}

/**
 * Who holds a board browser now, one line each ("Used now by <task> (<board>)", the task a link to it; a huddle
 * helper or a quick chat gets a plain label), then what a sign-in does meanwhile.
 */
function BrowserHolders({ holders, inUse, waiting, pending, windowOpen, onOpenTicket }: {
  holders: BrowserHolder[];
  /** A task runs in it now (not only holds its turn): a sign-in waits for it. */
  inUse: boolean;
  /** Tasks waiting for a one-at-a-time browser's turn. */
  waiting: number;
  /** A window is queued: its own note says when it opens. */
  pending: boolean;
  /** Its normal window is open: tasks work in it alongside the user, nothing waits. */
  windowOpen: boolean;
  onOpenTicket?: (board: string, id: string) => void;
}) {
  const task = (h: BrowserHolder, link: boolean) => {
    const title = h.title ?? "a task that was deleted";
    return link && onOpenTicket && h.title
      ? <button className="link-btn browser-use-task" onClick={() => onOpenTicket(h.slug, h.id)}>{title}</button>
      : <span className="browser-use-task">{title}</span>;
  };
  // Hidden (no window): its live picture is on the task's card.
  const live = holders.some((h) => h.kind === "chat") ? "" : " Meanwhile you can watch the task live on its card.";
  const working = holders.some((h) => !h.paused);
  const after = windowOpen || pending || !working ? null : `A sign-in waits until it is done with the browser.${live}`;
  return (
    <div className="browser-use">
      {holders.length === 0 && inUse && <span>A task is using it now.</span>}
      {holders.map((h) => (
        <span key={`${h.kind}:${h.slug}/${h.id}`}>
          {h.paused ? "Waiting for your sign-in: " : "Used now by "}{h.kind === "chat" ? "a quick chat" : h.kind === "huddle" ? <>a huddle on {task(h, false)}</> : task(h, true)}
          {" "}<span className="muted">({h.board})</span>
        </span>
      ))}
      {waiting > 0 && <span>{waitingText(waiting)}</span>}
      {inUse && after && <span className="muted">{after}</span>}
    </div>
  );
}

/**
 * The sign-in window is open (mockup b, Signing in): the tasks waiting for it, each a link to its card, and I'm signed
 * in, which closes it. Closing the window or 30 minutes does the same.
 */
function SignInNote({ waiting, closing, app, onShow, onDone, onOpenTicket }: {
  waiting: BrowserHolder[];
  closing: boolean;
  /** It is open inside the app: `onShow` brings it here. */
  app: boolean;
  onShow: () => void;
  onDone: () => void;
  onOpenTicket?: (board: string, id: string) => void;
}) {
  const name = (h: BrowserHolder) => {
    const title = h.kind === "chat" ? "a quick chat" : h.title ?? "a task that was deleted";
    return h.kind !== "chat" && onOpenTicket && h.title
      ? <button className="link-btn browser-use-task" onClick={() => onOpenTicket(h.slug, h.id)}>{title}</button>
      : <span className="browser-use-task">{title}</span>;
  };
  return (
    <div className="bw-note" role="status">
      <span>
        {app ? <><strong>A sign-in is open inside the app</strong> Tasks wait until it closes.</> : <><strong>Sign in, then close the window</strong> It is open on your {machine()}.</>}
        {waiting.length > 0 && <>
          {" "}{waiting.length === 1 ? "One task is" : `${waiting.length} tasks are`} waiting:{" "}
          {waiting.map((h, i) => (
            <span key={`${h.kind}:${h.slug}/${h.id}`}>{i > 0 && ", "}{name(h)}</span>
          ))}.
        </>}
      </span>
      <button className="btn primary" disabled={closing} onClick={onDone}>{closing ? "Closing…" : "I'm signed in"}</button>
      {app && !closing && <button className="btn" onClick={onShow}>Show the sign-in</button>}
      <span className="muted small">It closes by itself after 30 minutes.</span>
    </div>
  );
}

/** How often the sign-in screen asks for a new picture while it is shown. */
const SCREEN_MS = 3000;

/**
 * A logged-out browser's login page, live (a new picture every few seconds while the card is open), so sign-in works
 * without the Mac: scan a WhatsApp QR code with the phone that has the account, or tap the picture and type (for
 * "Link with phone number instead"). Taps and typing go to that page only. Pictures are never saved. `onDone`: tasks
 * wait for this sign-in, and no window closes to tell them, so I'm signed in does.
 */
function SignInScreen({ id, site, onDone }: { id: string; site: string | null; onDone?: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [big, setBig] = useState(false);
  const inFlight = useRef(false);
  const current = useRef<string | null>(null);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    let alive = true;
    const load = async () => {
      if (inFlight.current || document.hidden) return;
      inFlight.current = true;
      try {
        const url = await api.boardBrowserScreen(id);
        if (!alive) return URL.revokeObjectURL(url);
        if (current.current) URL.revokeObjectURL(current.current);
        current.current = url;
        setSrc(url);
        setError(null);
      } catch (e) {
        if (alive) setError((e as Error).message);
      } finally {
        inFlight.current = false;
      }
    };
    refresh.current = () => void load();
    void load();
    const t = setInterval(() => void load(), SCREEN_MS);
    return () => {
      alive = false;
      clearInterval(t);
      if (current.current) URL.revokeObjectURL(current.current);
      current.current = null;
    };
  }, [id]);

  const send = async (ev: Parameters<typeof api.boardBrowserInput>[1]) => {
    setSending(true);
    try {
      await api.boardBrowserInput(id, ev);
      setError(null);
      setTimeout(() => refresh.current(), 400);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setSending(false);
    }
  };
  const tap = (e: React.MouseEvent<HTMLImageElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const share = (v: number) => Math.min(1, Math.max(0, v));
    void send({ type: "click", x: share((e.clientX - r.left) / r.width), y: share((e.clientY - r.top) / r.height) });
  };
  const typeIt = async () => {
    if (!text) return;
    if (await send({ type: "text", text })) setText("");
  };
  const whatsapp = site === "web.whatsapp.com";
  return (
    <div className="signin-screen">
      <span className="small">
        {whatsapp
          ? "The WhatsApp login page, live. Scan the code with the phone that has this WhatsApp account (Settings, Linked devices), or tap \"Log in with phone number\" in the picture and type the number in the box below."
          : "The login page, live. Tap it to press buttons or pick a field, then type below."}
      </span>
      <div className={`signin-shot${big ? " big" : ""}`}>
        {src
          ? <img src={src} alt={`Login page of ${site ?? "the site"}. Tap to click there.`} onClick={tap} draggable={false} />
          : !error && <span className="muted small"><span className="spinner" /> Loading the page…</span>}
      </div>
      <div className="signin-type">
        <input value={text} maxLength={200} placeholder="Type into the page" aria-label="Text to type into the login page"
          autoComplete="off" autoCapitalize="off" spellCheck={false}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void typeIt(); } }} />
        <button className="btn" disabled={sending || !text} onClick={() => void typeIt()}>Type</button>
      </div>
      <div className="browser-acts">
        {onDone && <button className="btn primary" onClick={onDone}>I'm signed in</button>}
        <button className="btn ghost" disabled={sending} onClick={() => void send({ type: "key", key: "Enter" })}>Press Enter</button>
        <button className="btn ghost" disabled={sending} onClick={() => void send({ type: "key", key: "Backspace" })}>Delete a letter</button>
        <button className="btn ghost" aria-pressed={big} onClick={() => setBig(!big)}>{big ? "Smaller" : "Bigger"}</button>
      </div>
      {error && <span className="form-error small" role="alert">{error}</span>}
    </div>
  );
}

function BrowserRow({ browser: b, connected, listedAt, onRename, onRemove }: {
  browser: ChromeBrowser;
  connected: boolean;
  listedAt: string | null;
  onRename: (name: string) => Promise<string | null>;
  onRemove: () => Promise<string | null>;
}) {
  const [name, setName] = useState(b.name);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const saved = useSavedFlash();
  useEffect(() => setName(b.name), [b.name]);
  const save = async () => {
    if (name.trim() === b.name) return;
    const failed = await onRename(name);
    setError(failed);
    if (failed) setName(b.name);
    else saved.flash();
  };
  const status = connected
    ? `Connected${listedAt ? ` at the last check, ${timeAgo(listedAt)}` : ""}`
    : `Not connected at the last check · last seen ${timeAgo(b.lastSeenAt)}`;
  return (
    <div className="browser own-browser">
      <span className={`browser-dot${connected ? "" : " off"}`} title={connected ? "Connected when a task last listed the Chromes" : "Not connected when a task last listed the Chromes"} />
      <div className="browser-meta">
        <span className="browser-name-row">
          <label className="field-label" htmlFor={`chrome-${b.deviceId}`}>Name</label>
          <SavedNote shown={saved.shown} />
        </span>
        <input id={`chrome-${b.deviceId}`} value={name} data-saved={b.name} onChange={(e) => setName(e.target.value)} onBlur={() => void save()} maxLength={40}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") setName(b.name); }}
          placeholder="e.g. Work" />
        <span className="muted small">{status}{b.hint ? ` · last used on ${b.hint.site}` : ""}</span>
        <span className="browser-id muted" title="Claude in Chrome's name for it changes when it reconnects; the board goes by this id">
          {b.label ? `${b.label} · ` : ""}{b.deviceId}
        </span>
        <FormError>{error}</FormError>
        <button className="btn ghost danger small browser-remove" onClick={() => setConfirming(true)} title="Forget this Chrome. It comes back, unnamed, the next time a task lists the Chromes.">Remove</button>
      </div>
      {confirming && (
        <ConfirmDialog title={`Forget ${b.name || "this Chrome"}?`} confirmLabel="Forget" busyLabel="Forgetting…" onCancel={() => setConfirming(false)}
          onConfirm={async () => {
            const failed = await onRemove();
            if (failed) throw new Error(failed);
            setConfirming(false);
          }}>
          <p>The board forgets its name. It comes back, unnamed, the next time a task lists your Chromes; boards that picked it stop using it.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
