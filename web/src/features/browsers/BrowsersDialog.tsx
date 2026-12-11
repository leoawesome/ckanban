import { useEffect, useId, useRef, useState } from "react";
import { api, subscribe, type BoardBrowserView, type BrowserHolder, type BrowserPick, type BrowsersState, type ChromeBrowser } from "../../lib/api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Modal, useFormDirty } from "../../components/Modal";
import { FormError, LoadState, SavedNote, useSavedFlash } from "../../components/formParts";
import { PlusIcon } from "../../components/icons";
import { timeAgo } from "../../lib/time";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { machine } from "../../lib/host";

/** A board's or ticket's chrome setting meaning "ask each time" (server: chromes.ts ASK_CHROME). */
export const ASK_CHROME = "ask";

/** How a Chrome reads in menus: the user's name, else Claude in Chrome's own display name. */
export function chromeLabel(b: Pick<ChromeBrowser, "name" | "label"> | undefined): string {
  return b?.name || (b?.label ? `${b.label} (unnamed)` : "Unnamed Chrome");
}

/** Browsers state for any component, kept live (browsers.updated). */
export function useBrowsers(): BrowsersState | null {
  const [state, setState] = useState<BrowsersState | null>(null);
  useEffect(() => {
    const load = () => void api.browsers().then(setState, () => {});
    load();
    return subscribe((e) => (e.type === "browsers.updated" || e.type === "profile.updated") && load());
  }, []);
  return state;
}

const samePick = (a: BrowserPick, b: BrowserPick) => a.kind === b.kind && (a.id ?? "") === (b.id ?? "");

/** How one chosen browser reads in a chip or list: its name, "(your own Chrome)" for an extension Chrome. */
export function pickLabel(p: BrowserPick, state: BrowsersState): string {
  if (p.kind === "ask") return "Ask each time";
  if (p.kind === "board") return state.boardBrowsers.find((b) => b.id === p.id)?.name ?? "A removed browser";
  const c = state.browsers.find((b) => b.deviceId === p.id);
  return c ? `${chromeLabel(c)} (your own Chrome)` : "A removed Chrome";
}

/** "Fatt Interior WhatsApp, Personal WhatsApp" for a list, or null when nothing is chosen. */
export function picksText(picks: BrowserPick[] | null | undefined, state: BrowsersState): string | null {
  return picks?.length ? picks.map((p) => pickLabel(p, state)).join(", ") : null;
}

/**
 * Tick one or more browsers, each with a note on what it is for (Claude reads it). Lists the board browsers, then the
 * named own Chromes, then "Ask each time"; a chosen browser that was removed still shows, so it can be unticked.
 */
export function BrowserPicker({ state, value, onChange }: {
  state: BrowsersState;
  value: BrowserPick[];
  onChange: (next: BrowserPick[]) => void;
}) {
  const uid = useId();
  const options: { pick: BrowserPick; label: string; own?: boolean }[] = [
    ...state.boardBrowsers.map((b) => ({ pick: { kind: "board" as const, id: b.id }, label: b.name })),
    ...state.browsers.filter((b) => b.name).map((b) => ({ pick: { kind: "chrome" as const, id: b.deviceId }, label: b.name, own: true })),
  ];
  // Chosen ones no longer listed (removed, or an own Chrome without a name) and "Ask each time" when chosen or useful.
  for (const p of value) {
    if (p.kind !== "ask" && !options.some((o) => samePick(o.pick, p))) options.push({ pick: { kind: p.kind, id: p.id }, label: pickLabel(p, state) });
  }
  const askUseful = state.browsers.some((b) => b.name) || value.some((p) => p.kind === "ask");
  if (askUseful) options.push({ pick: { kind: "ask" }, label: "Ask each time which of your own Chromes" });

  const toggle = (pick: BrowserPick, on: boolean) =>
    onChange(on ? [...value, pick] : value.filter((p) => !samePick(p, pick)));
  const setNote = (pick: BrowserPick, note: string) =>
    onChange(value.map((p) => (samePick(p, pick) ? { ...p, note } : p)));

  if (!options.length) return <p className="muted small">No browsers yet. Add a board browser above, or name one of your own Chromes.</p>;
  return (
    <div className="browser-pick">
      {options.map(({ pick, label, own }, i) => {
        const chosen = value.find((p) => samePick(p, pick));
        const id = `${uid}-${i}`;
        return (
          <div key={`${pick.kind}:${pick.id ?? ""}`} className="browser-opt">
            <input type="checkbox" id={id} checked={!!chosen} onChange={(e) => toggle(pick, e.target.checked)} />
            <div className="browser-opt-main">
              <label htmlFor={id}>{label}{own && <span className="muted small"> (your own Chrome)</span>}</label>
              {chosen && pick.kind !== "ask" && (
                <input type="text" value={chosen.note ?? ""} maxLength={200} aria-label={`What ${label} is for`}
                  placeholder="What it is for (optional)"
                  onChange={(e) => setNote(pick, e.target.value)} />
              )}
            </div>
          </div>
        );
      })}
      <span className="muted small">Claude reads the note to know which browser to use for which job.</span>
    </div>
  );
}

/** A board's or ticket's list, or its old single Chrome read as a list of one (server: chromes.rs own_picks). */
export function ownPicks(x: { browsers?: BrowserPick[] | null; chrome?: string | null }): BrowserPick[] | null {
  if (x.browsers?.length) return x.browsers;
  if (!x.chrome) return null;
  return x.chrome === ASK_CHROME ? [{ kind: "ask" }] : [{ kind: "chrome", id: x.chrome }];
}

/** A picked list as it is saved: notes trimmed, an empty note left out; null when nothing is picked. */
export function cleanPicks(draft: BrowserPick[]): BrowserPick[] | null {
  const clean = draft.map((d) => (d.note?.trim() ? { ...d, note: d.note.trim() } : { kind: d.kind, ...(d.id ? { id: d.id } : {}) }));
  return clean.length ? clean : null;
}

/**
 * Follow the choice above (the board's or main ticket's) or pick these runs' own browsers: a ticket's Browsers window
 * and a schedule's form.
 */
export function BrowsersChoice({ state, name, defaultLabel, ownLabel, mine, onMine, value, onChange }: {
  state: BrowsersState;
  /** The radio group's name (unique on the page). */
  name: string;
  defaultLabel: string;
  ownLabel: string;
  mine: boolean;
  onMine: (mine: boolean) => void;
  value: BrowserPick[];
  onChange: (next: BrowserPick[]) => void;
}) {
  return (
    <>
      <label className="browser-opt">
        <input type="radio" name={name} checked={!mine} onChange={() => onMine(false)} />
        <span className="browser-opt-main">{defaultLabel}</span>
      </label>
      <label className="browser-opt">
        <input type="radio" name={name} checked={mine} onChange={() => onMine(true)} />
        <span className="browser-opt-main">{ownLabel}</span>
      </label>
      {mine && <BrowserPicker state={state} value={value} onChange={onChange} />}
    </>
  );
}

/**
 * More → Browsers, one page: the board's own browsers (board-browsers.ts: Chromes the board starts, each with its own
 * logins) as cards, Add, the user's own Chromes through the Claude extension (chromes.ts) folded, then the browsers
 * each board uses.
 */
export function BrowsersDialog({ onClose, onOpenTicket }: {
  onClose: () => void;
  /** Opens a holder's ticket (on its board). */
  onOpenTicket?: (board: string, id: string) => void;
}) {
  const [state, setState] = useState<BrowsersState | null>(null);
  const [error, setError] = useState<string | null>(null);
  useNow();

  const load = () => void api.browsers().then((s) => { setState(s); setError(null); }, (e) => setError(e.message));
  useEffect(() => {
    load();
    return subscribe((e) => (e.type === "browsers.updated" || e.type === "profile.updated") && load());
  }, []);

  /** Runs a change for one row; its error is returned so that row shows it under itself. */
  const act = async (fn: () => Promise<BrowsersState>): Promise<string | null> => {
    try {
      setState(await fn());
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };

  const own = state?.browsers ?? [];
  const boardBrowsers = state?.boardBrowsers ?? [];
  const canPick = boardBrowsers.length > 0 || own.some((b) => b.name);

  return (
    <Modal title="Browsers" onClose={onClose} focusDialog>
      <div className="browsers">
        <p className="muted small browsers-intro">
          Board browsers are Chrome windows the board keeps for itself, each with its own logins. They keep working when you switch Claude account.
        </p>
        {!state && <LoadState error={error} onRetry={load} rows={3} className="browsers-loading" />}
        {state && (
          <>
            <h3 className="browsers-h">Board browsers</h3>
            {!state.chrome.installed && state.chrome.message && <div className="browsers-note">{state.chrome.message}</div>}
            {!boardBrowsers.length && state.chrome.installed && (
              <p className="muted small">None yet. Add one for each set of logins a task needs, for example a business WhatsApp.</p>
            )}
            {boardBrowsers.map((b) => (
              <BoardBrowserCard key={b.id} browser={b} chromeInstalled={state.chrome.installed} setState={setState} onOpenTicket={onOpenTicket} />
            ))}
            <AddBoardBrowser disabled={!state.chrome.installed} onAdded={setState} />

            <details className="browsers-own" open={!boardBrowsers.length}>
              <summary>Your own Chrome (through the Claude extension){own.length ? ` · ${own.length}` : ""}</summary>
              {!own.length && (
                <p className="muted small">
                  No Chrome seen yet. A Chrome shows up here after a task has used the browser while it was connected to Claude in Chrome.
                </p>
              )}
              {own.map((b) => (
                <BrowserRow key={b.deviceId} browser={b} connected={state.connected.includes(b.deviceId)} listedAt={state.listedAt}
                  onRename={(name) => act(() => api.renameBrowser(b.deviceId, name))}
                  onRemove={() => act(() => api.removeBrowser(b.deviceId))} />
              ))}
              <p className="muted small browsers-own-foot">These depend on the Claude extension and on the Claude account it is signed in to.</p>
            </details>

            <h3 className="browsers-h">Browsers each board uses</h3>
            {!canPick && <p className="muted small">Add a board browser or name one of your own Chromes, then pick it for a board here.</p>}
            {canPick && (
              <div>
                {state.boards.map((p) => <BoardPick key={p.slug} board={p} state={state} onSaved={setState} />)}
              </div>
            )}
            <div className="browsers-note">
              A task only uses the browsers ticked for its board, unless the task picks its own. If one needs sign-in, Claude stops and tells you.
            </div>
          </>
        )}
        {state && <FormError>{error}</FormError>}
      </div>
    </Modal>
  );
}

/** One board browser: name, Signed in / Needs sign-in, last site and use, Open window or Sign in, keep running, rename, remove. */
function BoardBrowserCard({ browser: b, chromeInstalled, setState, onOpenTicket }: {
  browser: BoardBrowserView;
  chromeInstalled: boolean;
  setState: (s: BrowsersState) => void;
  onOpenTicket?: (board: string, id: string) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(b.name);
  const [startUrl, setStartUrl] = useState(b.startUrl ?? "");
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  /** "✓ Saved" beside a setting that saves by itself (name, Keep running, start page). */
  const saved = useSavedFlash();
  useEffect(() => setName(b.name), [b.name]);
  useEffect(() => setStartUrl(b.startUrl ?? ""), [b.startUrl]);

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
  const open = async () => {
    setMessage(null);
    const r = await run("open", () => api.openBoardBrowser(b.id));
    if (r) setMessage(r.message);
  };
  const close = async () => {
    setMessage(null);
    const r = await run("close", () => api.closeBoardBrowser(b.id));
    if (r) setMessage(r.message);
  };
  const saveName = async () => {
    const clean = name.trim();
    if (!clean || clean === b.name) { setName(b.name); setRenaming(false); return; }
    if (await run("rename", () => api.updateBoardBrowser(b.id, { name: clean }))) { setRenaming(false); saved.flash(); }
  };
  const saveStart = async () => {
    const v = startUrl.trim();
    if (v === (b.startUrl ?? "")) return;
    if (!(await run("start", () => api.updateBoardBrowser(b.id, { startUrl: v || null })))) setStartUrl(b.startUrl ?? "");
    else saved.flash();
  };

  const phone = usePhone();
  const needsSignIn = b.signIn === "Needs sign-in";
  const notChecked = b.signIn === "Not checked";
  const running = b.state === "hidden" || b.state === "visible";
  const inUse = b.inUse > 0;
  const where = needsSignIn && b.signInSite ? `logged out of ${b.signInSite}` : b.lastSite ? b.lastSite.site : notChecked ? "no site opened yet" : null;
  // A browser that isn't running keeps what the last look said, with when.
  const checked = !running && b.checkedAt && !notChecked ? `checked ${timeAgo(b.checkedAt)}` : null;
  const used = b.lastUsedAt ? `used ${timeAgo(b.lastUsedAt)}` : null;
  const stateText = b.state === "visible" ? `Window open on your ${machine()}` : b.state === "starting" ? "Starting…" : b.state === "closing" ? "Closing…" : null;
  const onMac = phone ? ` on the ${machine()}` : "";
  return (
    <div className="browser board-browser">
      <span className={`browser-dot${needsSignIn ? " warn" : notChecked ? " off" : ""}`} />
      <div className="browser-meta">
        {renaming ? (
          <input value={name} autoFocus maxLength={40} aria-label="Browser name" onChange={(e) => setName(e.target.value)}
            onBlur={() => void saveName()}
            onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") { e.stopPropagation(); setName(b.name); setRenaming(false); } }} />
        ) : <span className="browser-name">{b.name} <SavedNote shown={saved.shown} /></span>}
        <span className="muted small">
          <span className={`browser-tag${needsSignIn ? " warn" : notChecked ? " off" : ""}`}>{b.signIn}</span>
          {inUse && <span className="browser-tag busy">In use by a task</span>}
          {[checked, where, used, stateText].filter(Boolean).join(" · ")}
        </span>
        {needsSignIn && running && <SignInScreen id={b.id} site={b.signInSite} />}
        <div className="browser-acts">
          {needsSignIn
            ? <button className="btn primary" disabled={!chromeInstalled || !!busy} onClick={() => void open()}>{busy === "open" ? "Opening…" : phone ? `Sign in on the ${machine()}` : `Sign in on your ${machine()}`}</button>
            : <button className="btn" disabled={!chromeInstalled || !!busy} onClick={() => void open()}>{busy === "open" ? "Opening…" : `Open window${onMac}`}</button>}
          {b.state === "visible" && !inUse && (
            <button className="btn ghost" disabled={!!busy} onClick={() => void close()}>{busy === "close" ? "Closing…" : "Close window"}</button>
          )}
          {!renaming && <button className="btn ghost" disabled={!!busy} onClick={() => setRenaming(true)}>Rename</button>}
          {!inUse && <button className="btn ghost danger browser-remove-btn" disabled={!!busy} onClick={() => setConfirming(true)}>Remove</button>}
        </div>
        {inUse && <BrowserHolders holders={b.holders ?? []} pending={b.windowPending} onOpenTicket={onOpenTicket} />}
        {!inUse && <span className="muted small">
          {phone
            ? needsSignIn && running
              ? `Or sign in above, from this phone. The button opens a window on the ${machine()}, not on this phone.`
              : `Opens a Chrome window on the ${machine()}, not on this phone.`
            : needsSignIn || notChecked
              ? `Opens a Chrome window on your ${machine()}. Sign in to the sites this browser needs, then close it.`
              : `Opens a Chrome window on your ${machine()}.`}
        </span>}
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
            <input value={startUrl} maxLength={300} placeholder="e.g. web.whatsapp.com" aria-label="Page it opens at" inputMode="url" autoCapitalize="off" autoCorrect="off"
              onChange={(e) => setStartUrl(e.target.value)} onBlur={() => void saveStart()}
              onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
          </label>
        )}
        {message && <span className="browser-msg small">{message}</span>}
        {(error || b.error) && <span className="form-error small" role="alert">{error ?? b.error}</span>}
      </div>
      {confirming && (
        <ConfirmDialog title={`Remove ${b.name}?`} confirmLabel="Remove" busyLabel="Removing…"
          onCancel={() => setConfirming(false)}
          onConfirm={async () => {
            setState(await api.removeBoardBrowser(b.id));
            setConfirming(false);
          }}>
          This deletes the browser and every login saved in it. To use those sites again, you would add a new browser and sign in again.
        </ConfirmDialog>
      )}
    </div>
  );
}

/**
 * Who holds a board browser now, one line each ("Used now by <task> (<board>)", the task a link to it; a huddle
 * helper or a quick chat gets a plain label), then what Open window does meanwhile.
 */
function BrowserHolders({ holders, pending, onOpenTicket }: {
  holders: BrowserHolder[];
  pending: boolean;
  onOpenTicket?: (board: string, id: string) => void;
}) {
  const task = (h: BrowserHolder, link: boolean) => {
    const title = h.title ?? "a task that was deleted";
    return link && onOpenTicket && h.title
      ? <button className="link-btn browser-use-task" onClick={() => onOpenTicket(h.slug, h.id)}>{title}</button>
      : <span className="browser-use-task">{title}</span>;
  };
  const after = pending
    ? `Its window opens on your ${machine()} once it is done with the browser.`
    : "Open window waits until it is done with the browser.";
  return (
    <div className="browser-use">
      {holders.length === 0 && <span>A task is using it now.</span>}
      {holders.map((h) => (
        <span key={`${h.kind}:${h.slug}/${h.id}`}>
          Used now by {h.kind === "chat" ? "a quick chat" : h.kind === "huddle" ? <>a huddle on {task(h, false)}</> : task(h, true)}
          {" "}<span className="muted">({h.board})</span>
        </span>
      ))}
      <span className="muted">{after}</span>
    </div>
  );
}

/** How often the sign-in screen asks for a new picture while it is shown. */
const SCREEN_MS = 3000;

/**
 * A logged-out browser's login page, live (a new picture every few seconds while the card is open), so sign-in works
 * without the Mac: scan a WhatsApp QR code with the phone that has the account, or tap the picture and type (for
 * "Link with phone number instead"). Taps and typing go to that page only. Pictures are never saved.
 */
function SignInScreen({ id, site }: { id: string; site: string | null }) {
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
        <button className="btn ghost" disabled={sending} onClick={() => void send({ type: "key", key: "Enter" })}>Press Enter</button>
        <button className="btn ghost" disabled={sending} onClick={() => void send({ type: "key", key: "Backspace" })}>Delete a letter</button>
        <button className="btn ghost" aria-pressed={big} onClick={() => setBig(!big)}>{big ? "Smaller" : "Bigger"}</button>
      </div>
      {error && <span className="form-error small" role="alert">{error}</span>}
    </div>
  );
}

/** "+ Add a board browser", then a name field. */
function AddBoardBrowser({ disabled, onAdded }: { disabled: boolean; onAdded: (s: BrowsersState) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useFormDirty(open && !busy && !!name.trim());
  const add = async () => {
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      onAdded(await api.addBoardBrowser(name));
      setName("");
      setOpen(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!open) {
    return <button className="btn browsers-add icon-label" disabled={disabled} onClick={() => setOpen(true)}><PlusIcon size={14} aria-hidden /> New board browser</button>;
  }
  return (
    <div className="browsers-add-form">
      <label className="field-label" htmlFor="new-browser-name">Name<span className="req" aria-hidden>*</span></label>
      <input id="new-browser-name" value={name} autoFocus maxLength={40} placeholder="e.g. Business WhatsApp" aria-required="true"
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") void add(); if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } }} />
      <div className="browser-acts">
        <button className="btn primary" disabled={busy || !name.trim()} onClick={() => void add()}>{busy ? "Adding…" : "Add"}</button>
        <button className="btn ghost" onClick={() => { setOpen(false); setName(""); setError(null); }}>Cancel</button>
      </div>
      <span className="muted small">Then sign in to the sites it is for. Its logins stay separate from your own Chrome.</span>
      {error && <span className="form-error small" role="alert">{error}</span>}
    </div>
  );
}

/** One board's row: the chosen browsers as chips, Change opens the ticks (Done saves). */
function BoardPick({ board: p, state, onSaved }: {
  board: BrowsersState["boards"][number];
  state: BrowsersState;
  onSaved: (s: BrowsersState) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const onError = setError;
  const [draft, setDraft] = useState<BrowserPick[] | null>(null);
  const [busy, setBusy] = useState(false);
  const picks = p.browsers ?? [];
  const done = async () => {
    if (!draft) return;
    const clean = draft.map((d) => (d.note?.trim() ? { ...d, note: d.note.trim() } : { kind: d.kind, ...(d.id ? { id: d.id } : {}) }));
    if (JSON.stringify(clean) === JSON.stringify(picks)) { setDraft(null); return; }
    setBusy(true);
    onError(null);
    try {
      await api.updateProfile(p.slug, { browsers: clean.length ? clean : null });
      onSaved(await api.browsers());
      setDraft(null);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="browsers-board">
      <div className="browsers-board-top">
        <span className="browsers-board-name">{p.name}</span>
        <span className="browsers-chips">
          {picks.length
            ? picks.map((x) => <span key={`${x.kind}:${x.id ?? ""}`} className="pill" title={x.note || undefined}>{pickLabel(x, state)}</span>)
            : <span className="muted small">Not set</span>}
          {draft
            ? <button className="btn ghost" disabled={busy} onClick={() => void done()}>{busy ? "Saving…" : "Done"}</button>
            : <button className="btn ghost" onClick={() => setDraft(picks)} aria-label={`Change browsers for ${p.name}`}>Change</button>}
        </span>
      </div>
      {draft && <BrowserPicker state={state} value={draft} onChange={setDraft} />}
      <FormError>{error}</FormError>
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
        <input id={`chrome-${b.deviceId}`} value={name} onChange={(e) => setName(e.target.value)} onBlur={() => void save()} maxLength={40}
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
