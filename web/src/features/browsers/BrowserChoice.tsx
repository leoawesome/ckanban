import { useEffect, useId, useState, type ReactNode } from "react";
import { api, subscribe, type BrowserPick, type BrowsersState, type ChromeBrowser } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { FormError } from "../../components/formParts";
import { StarIcon } from "../../components/icons";

/** A board's or ticket's chrome setting meaning "ask each time" (server: chromes.rs ASK_CHROME). */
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

/** The default board browser's name (a board with no list uses only this one). */
export function defaultName(state: BrowsersState): string | null {
  return state.boardBrowsers.find((b) => b.default)?.name ?? state.boardBrowsers[0]?.name ?? null;
}

/** How one chosen browser reads in a chip or list: its name, "(your own Chrome)" for an extension Chrome. */
export function pickLabel(p: BrowserPick, state: BrowsersState): string {
  if (p.kind === "any") return "Any board browser";
  if (p.kind === "ask") return "Your own Chrome (ask each time)";
  if (p.kind === "board") return state.boardBrowsers.find((b) => b.id === p.id)?.name ?? `${goneName(p)} (removed)`;
  const c = state.browsers.find((b) => b.deviceId === p.id);
  return c ? `${chromeLabel(c)} (your own Chrome)` : "A removed Chrome";
}

/** "Fatt Interior WhatsApp, Personal WhatsApp" for a list, or null when nothing is chosen. */
export function picksText(picks: BrowserPick[] | null | undefined, state: BrowsersState): string | null {
  return picks?.length ? picks.map((p) => pickLabel(p, state)).join(", ") : null;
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


/** Opens the Browsers window from anywhere (App listens), e.g. the "Need another browser?" link of a ticket's pick. */
export const OPEN_BROWSERS_EVENT = "ckanban:open-browsers";
export const openBrowsers = () => window.dispatchEvent(new CustomEvent(OPEN_BROWSERS_EVENT));

/** A saved list without the old "any board browser" pick (that choice is gone: it reads as no list). */
export function realPicks(list: BrowserPick[] | null | undefined): BrowserPick[] {
  return (list ?? []).filter((p) => p.kind !== "any");
}

/** A picked browser that no longer exists (a removed board browser, a forgotten Chrome). */
export function isGone(p: BrowserPick, state: BrowsersState): boolean {
  if (p.kind === "board") return !state.boardBrowsers.some((b) => b.id === p.id);
  if (p.kind === "chrome") return !state.browsers.some((b) => b.deviceId === p.id);
  return false;
}

/** A removed browser's name, guessed back from its id (a board browser's id is its name as a slug). */
export function goneName(p: BrowserPick): string {
  if (p.kind !== "board" || !p.id) return "A removed Chrome";
  const words = p.id.replace(/-+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "A removed browser";
}

/**
 * The browsers a board can use (server: the same rule): its list, or only the default board browser when it has
 * none. A board with a list gets exactly that list; the default isn't added.
 */
export function boardAllowed(state: BrowsersState, boardList: BrowserPick[] | null | undefined): BrowserPick[] {
  const own = realPicks(boardList);
  if (own.length) return own;
  const def = state.boardBrowsers.find((b) => b.default) ?? state.boardBrowsers[0];
  return def ? [{ kind: "board", id: def.id }] : [];
}

/** "Fatt Interior, Everyday" for a board's list, or "Default only (Everyday)" for a board with none. */
export function allowedText(state: BrowsersState, boardList: BrowserPick[] | null | undefined, format: "standalone" | "inline" = "standalone"): string {
  const own = realPicks(boardList);
  if (!own.length) {
    const name = defaultName(state);
    if (!name) return "Default only";
    return format === "inline" ? name : `Default only (${name})`;
  }
  return own.filter((p) => !isGone(p, state)).map((p) => pickLabel(p, state)).join(", ");
}

/** Which choice is picked: follow the choice above (a ticket, a schedule), the default only (a board), or only these. */
export type ChoiceMode = "follow" | "default" | "only";

/** A choice being edited: the mode and the ticks of "Only these", in order (the first is where tasks start). */
export interface ChoiceDraft { mode: ChoiceMode; only: BrowserPick[] }

/**
 * The draft for a saved list. `follows`: this level follows a choice above (a ticket or schedule the board's); then
 * nothing saved means follow. A board's nothing saved means the default browser only.
 */
export function choiceDraft(value: BrowserPick[] | null | undefined, follows: boolean): ChoiceDraft {
  const only = realPicks(value);
  return { mode: only.length ? "only" : follows ? "follow" : "default", only };
}

/** The list a draft saves (null: nothing, which means follow, or the default only for a board). With `state`, browsers removed since are left out. */
export function choicePicks(d: ChoiceDraft, state?: BrowsersState): BrowserPick[] | null {
  return d.mode === "only" ? cleanPicks(state ? d.only.filter((p) => !isGone(p, state)) : d.only) : null;
}

/** "Personal whatsapp is gone." / "A and B are gone." */
export const goneText = (names: string[]) =>
  `${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} are` : `${names[0]} is`} gone.`;

/**
 * Why a draft can't be saved yet, in plain words, or null. `allowed`: the board's browsers (a ticket's pick).
 * With `state`, browsers removed since don't count (they are left out when it saves).
 */
export function choiceProblem(d: ChoiceDraft, allowed?: BrowserPick[], state?: BrowsersState): string | null {
  if (d.mode !== "only") return null;
  const only = state ? d.only.filter((p) => !isGone(p, state)) : d.only;
  if (!only.length) return "Tick at least one browser.";
  if (allowed && only.some((p) => !allowed.some((a) => samePick(a, p)))) return "Untick the browsers this board can't use.";
  return null;
}

type Opt = { pick: BrowserPick; label: ReactNode; hint?: string; warn?: boolean };

/** Radio rows and tick lists shared by the board's and a ticket's choice. */
function useChoiceParts(draft: ChoiceDraft, onChange: (next: ChoiceDraft) => void) {
  const uid = useId();
  const radio = (m: ChoiceMode, title: string, sub?: ReactNode) => (
    <label className={`bw-opt${draft.mode === m ? " on" : ""}`}>
      <input type="radio" name={`${uid}-mode`} checked={draft.mode === m} onChange={() => onChange({ ...draft, mode: m })} />
      <span className="bw-opt-text">
        <span className="bw-opt-title">{title}</span>
        {sub && <span className="bw-opt-sub">{sub}</span>}
      </span>
    </label>
  );
  const tick = (pick: BrowserPick, on: boolean) =>
    onChange({ ...draft, only: on ? [...draft.only, pick] : draft.only.filter((p) => !samePick(p, pick)) });
  const ticks = (opts: Opt[], group?: string) => (
    <div className="bw-ticks" role="group" aria-label={group}>
      {group && <span className="bw-group">{group}</span>}
      {opts.map(({ pick, label, hint, warn }) => {
        const id = `${uid}-${pick.kind}-${pick.id ?? ""}`;
        return (
          <label key={id} htmlFor={id} className="bw-tick">
            <input id={id} type="checkbox" checked={draft.only.some((p) => samePick(p, pick))} onChange={(e) => tick(pick, e.target.checked)} />
            <span>{label}{hint && <span className={`small ${warn ? "bw-warn-text" : "muted"}`}> · {hint}</span>}</span>
          </label>
        );
      })}
    </div>
  );
  return { radio, ticks };
}

/** The ticks a board's "Only these" offers: its board browsers, then your own Chromes while allowed (or picked). */
function boardOptions(state: BrowsersState, draft: ChoiceDraft): { board: Opt[]; own: Opt[] } {
  const board: Opt[] = state.boardBrowsers.map((b) => ({
    pick: { kind: "board", id: b.id }, label: b.default ? <>{b.name}<StarIcon size={12} className="bw-star" aria-hidden={false} aria-label="Default" role="img" /></> : b.name, hint: b.sharing === "single" ? "One task at a time" : undefined,
  }));
  const own: Opt[] = state.browsers.filter((b) => b.name).map((b) => ({ pick: { kind: "chrome", id: b.deviceId }, label: b.name }));
  // A ticked browser that was removed stays, so it can be unticked.
  for (const p of draft.only) {
    if (!isGone(p, state)) continue;
    (p.kind === "board" ? board : own).push({ pick: p, label: goneName(p), hint: "removed", warn: true });
  }
  const showOwn = state.ownChrome || draft.only.some((p) => p.kind === "chrome" || p.kind === "ask");
  if (showOwn) own.push({ pick: { kind: "ask" }, label: "Ask each time which one" });
  return { board, own: showOwn ? own : [] };
}

/**
 * A board's browsers (mockup a, Change): "Default browser only" (no list) or "Only these", ticks of board browsers
 * and your own Chromes. It is a hard limit: tasks, schedules and AIs on the board can't pick others.
 */
export function BoardBrowsersChoice({ state, draft, onChange }: { state: BrowsersState; draft: ChoiceDraft; onChange: (next: ChoiceDraft) => void }) {
  const def = defaultName(state);
  // Switching to "Only these" with nothing ticked starts from what the board has now: the default browser.
  const change = (next: ChoiceDraft) =>
    onChange(next.mode === "only" && draft.mode !== "only" && !next.only.length ? { ...next, only: boardAllowed(state, null) } : next);
  const { radio, ticks } = useChoiceParts(draft, change);
  const opts = boardOptions(state, draft);
  return (
    <div className="bw-choice" role="radiogroup">
      {radio("default", "Default browser only",
        def ? <>{def}<StarIcon size={12} className="bw-star" aria-hidden={false} aria-label="Default" role="img" />. Changes if you make another browser the default.</> : "No board browsers yet.")}
      {radio("only", "Only these", "The first one ticked is where tasks start.")}
      {draft.mode === "only" && (
        <>
          {opts.board.length ? ticks(opts.board, "Board browsers") : <p className="muted small bw-ticks">No board browsers yet. Add one with New browser.</p>}
          {opts.own.length > 0 && ticks(opts.own, "Your own Chrome (Claude only)")}
        </>
      )}
    </div>
  );
}

/**
 * A ticket's or schedule's browsers (mockup c): follow the board's (or feature's) choice, or only some of the
 * browsers the board can use. Nothing outside the board's list is offered; a saved pick outside it shows, marked,
 * so it can be unticked. Ends with a link to the Browsers window to add one to the board.
 */
export function BrowserChoice({ state, draft, onChange, follow, allowed, onMore }: {
  state: BrowsersState;
  draft: ChoiceDraft;
  onChange: (next: ChoiceDraft) => void;
  /** "Board's choice (Fatt Interior, Everyday)": the first choice. */
  follow: string;
  /** The browsers the board can use (boardAllowed). */
  allowed: BrowserPick[];
  /** Before the Browsers window opens (a picker window closes itself first). */
  onMore?: () => void;
}) {
  const { radio, ticks } = useChoiceParts(draft, onChange);
  // Removed browsers are never offered as ticks; one still saved on this pick shows as a warning line instead.
  const opts: Opt[] = allowed.filter((pick) => !isGone(pick, state)).map((pick) => ({ pick, label: pickLabel(pick, state) }));
  const gone = draft.only.filter((p) => isGone(p, state));
  for (const p of draft.only) {
    if (!isGone(p, state) && !opts.some((o) => samePick(o.pick, p))) opts.push({ pick: p, label: pickLabel(p, state), hint: "not on this board's list", warn: true });
  }
  return (
    <div className="bw-choice" role="radiogroup">
      {radio("follow", follow)}
      {radio("only", "Only these")}
      {draft.mode === "only" && (opts.length ? ticks(opts) : <p className="muted small bw-ticks">This board has no browsers yet.</p>)}
      {draft.mode === "only" && gone.length > 0 && (
        <p className="small bw-warn-text bw-ticks bw-gone">{goneText(gone.map(goneName))} It's left out when you save.</p>
      )}
      <p className="muted small bw-more">
        Need another browser? Add it to this board in{" "}
        <button type="button" className="link-btn" onClick={() => { onMore?.(); openBrowsers(); }}>Browsers</button>.
      </p>
    </div>
  );
}

/** A window to change one level's choice, with Cancel and Save at the bottom; a refusal shows the server's words. */
function ChoiceDialog({ title, intro, value, follows, onSave, onClose, children, problemFor, state }: {
  title: string;
  intro: string;
  value: BrowserPick[] | null;
  follows: boolean;
  onSave: (next: BrowserPick[] | null) => Promise<void>;
  onClose: () => void;
  children: (draft: ChoiceDraft, setDraft: (d: ChoiceDraft) => void) => ReactNode;
  problemFor: (d: ChoiceDraft) => string | null;
  /** A ticket's pick: browsers removed since are left out when it saves (a board's list keeps them as ticks to untick). */
  state?: BrowsersState;
}) {
  const [draft, setDraft] = useState(() => choiceDraft(value, follows));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next = choicePicks(draft, state);
  // Compared without removed browsers too, so a pick that only still names one doesn't count as changed.
  const changed = JSON.stringify(next) !== JSON.stringify(choicePicks(choiceDraft(value, follows), state));
  const problem = problemFor(draft);
  const save = async () => {
    if (!changed) return onClose();
    setBusy(true);
    setError(null);
    try {
      await onSave(next);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={title} onClose={onClose} guard={changed} guardKind="changes" className="bw-choice-modal">
      <div className="bw-choice-body">
        <p className="muted small bw-intro">{intro}</p>
        {children(draft, setDraft)}
        <FormError>{error}</FormError>
        <div className="bw-foot">
          {problem && <span className="why-off">{problem}</span>}
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="button" className="btn primary" disabled={busy || !!problem} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</button>
        </div>
      </div>
    </Modal>
  );
}

/** Change one board's browsers (mockup a). */
export function BoardBrowsersDialog({ state, board, onSave, onClose }: {
  state: BrowsersState;
  board: { name: string; browsers: BrowserPick[] | null; chrome: string | null };
  onSave: (next: BrowserPick[] | null) => Promise<void>;
  onClose: () => void;
}) {
  return (
    <ChoiceDialog title={`Browsers for ${board.name}`} intro="Tasks, schedules and AIs on this board can only use these."
      value={ownPicks(board)} follows={false} onSave={onSave} onClose={onClose} problemFor={(d) => choiceProblem(d)}>
      {(draft, setDraft) => <BoardBrowsersChoice state={state} draft={draft} onChange={setDraft} />}
    </ChoiceDialog>
  );
}

/** Change a ticket's browsers (mockup c): only the board's, or follow the choice above. */
export function BrowserChoiceDialog({ title, intro, state, value, follow, allowed, onSave, onClose }: {
  title: string;
  intro: string;
  state: BrowsersState;
  value: BrowserPick[] | null;
  follow: string;
  allowed: BrowserPick[];
  onSave: (next: BrowserPick[] | null) => Promise<void>;
  onClose: () => void;
}) {
  return (
    <ChoiceDialog title={title} intro={intro} value={value} follows onSave={onSave} onClose={onClose} state={state} problemFor={(d) => choiceProblem(d, allowed, state)}>
      {(draft, setDraft) => <BrowserChoice state={state} draft={draft} onChange={setDraft} follow={follow} allowed={allowed} onMore={onClose} />}
    </ChoiceDialog>
  );
}
