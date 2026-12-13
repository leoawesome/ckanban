import { useEffect, useId, useState } from "react";
import { api, subscribe, type BrowserPick, type BrowsersState, type ChromeBrowser } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { FormError } from "../../components/formParts";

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

/** The default board browser's name ("Any board browser" starts there). */
export function defaultName(state: BrowsersState): string | null {
  return state.boardBrowsers.find((b) => b.default)?.name ?? state.boardBrowsers[0]?.name ?? null;
}

/** How one chosen browser reads in a chip or list: its name, "(your own Chrome)" for an extension Chrome. */
export function pickLabel(p: BrowserPick, state: BrowsersState): string {
  if (p.kind === "any") return "Any board browser";
  if (p.kind === "ask") return "Your own Chrome (ask each time)";
  if (p.kind === "board") return state.boardBrowsers.find((b) => b.id === p.id)?.name ?? "A removed browser";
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

/** Which of the choices is picked: follow the choice above, any board browser, only these, or the user's own Chrome. */
export type ChoiceMode = "follow" | "any" | "only" | "own";

/** A choice being edited: the mode and the ticks of "Only these" and "My own Chrome" (each kept while switching). */
export interface ChoiceDraft { mode: ChoiceMode; only: BrowserPick[]; own: BrowserPick[] }

/**
 * The draft for a saved list. `follows`: this level can follow a choice above (a ticket the board's, a schedule the
 * board's): then nothing saved means follow. Without one, nothing saved means any board browser.
 */
export function choiceDraft(value: BrowserPick[] | null | undefined, follows: boolean): ChoiceDraft {
  const v = value ?? [];
  const only = v.filter((p) => p.kind === "board");
  const own = v.filter((p) => p.kind === "chrome" || p.kind === "ask");
  const mode: ChoiceMode = !v.length ? (follows ? "follow" : "any") : own.length && !only.length ? "own" : only.length ? "only" : "any";
  return { mode, only, own };
}

/** The list a draft saves (null: nothing, which means follow, or any where there is nothing to follow). */
export function choicePicks(d: ChoiceDraft, follows: boolean): BrowserPick[] | null {
  if (d.mode === "follow") return null;
  if (d.mode === "any") return follows ? [{ kind: "any" }] : null;
  return cleanPicks(d.mode === "only" ? d.only : d.own);
}

/** Why a draft can't be saved yet, in plain words, or null. */
export function choiceProblem(d: ChoiceDraft): string | null {
  if (d.mode === "only" && !d.only.length) return "Tick at least one browser.";
  if (d.mode === "own" && !d.own.length) return "Tick one of your Chromes, or Ask each time.";
  return null;
}

/**
 * Board, ticket and schedule browser choice (mockup d): "Any board browser" (the default, starting in the default
 * browser), "Only these" with ticks, and "My own Chrome (Claude only)" only while the own-Chrome opt-in is on (or
 * already picked). With `follow`, a first choice follows the board's (or main ticket's) choice.
 */
export function BrowserChoice({ state, draft, onChange, follow }: {
  state: BrowsersState;
  draft: ChoiceDraft;
  onChange: (next: ChoiceDraft) => void;
  /** "Board's choice (Any board browser)": shown first when this level can follow a choice above. */
  follow?: string | null;
}) {
  const uid = useId();
  const def = defaultName(state);
  const showOwn = state.ownChrome || draft.mode === "own" || draft.own.length > 0;
  const setMode = (mode: ChoiceMode) => onChange({ ...draft, mode });
  // Following with nothing left to follow (the feature was taken off a schedule) is any board browser.
  const mode: ChoiceMode = draft.mode === "follow" && !follow ? "any" : draft.mode;
  const tick = (key: "only" | "own", pick: BrowserPick, on: boolean) =>
    onChange({ ...draft, [key]: on ? [...draft[key], pick] : draft[key].filter((p) => !samePick(p, pick)) });

  // Board browsers to tick, then a ticked one that was removed (so it can be unticked).
  const boardOpts: { pick: BrowserPick; label: string; hint?: string }[] = state.boardBrowsers.map((b) => ({
    pick: { kind: "board", id: b.id }, label: b.name, hint: b.sharing === "single" ? "One task at a time" : undefined,
  }));
  for (const p of draft.only) if (!boardOpts.some((o) => samePick(o.pick, p))) boardOpts.push({ pick: p, label: pickLabel(p, state) });
  const ownOpts: { pick: BrowserPick; label: string }[] = state.browsers.filter((b) => b.name).map((b) => ({ pick: { kind: "chrome", id: b.deviceId }, label: b.name }));
  for (const p of draft.own) if (p.kind !== "ask" && !ownOpts.some((o) => samePick(o.pick, p))) ownOpts.push({ pick: p, label: pickLabel(p, state) });
  ownOpts.push({ pick: { kind: "ask" }, label: "Ask each time which one" });

  const radio = (m: ChoiceMode, title: string, sub?: string) => (
    <label className={`bw-opt${mode === m ? " on" : ""}`}>
      <input type="radio" name={`${uid}-mode`} checked={mode === m} onChange={() => setMode(m)} />
      <span className="bw-opt-text">
        <span className="bw-opt-title">{title}</span>
        {sub && <span className="bw-opt-sub">{sub}</span>}
      </span>
    </label>
  );
  const ticks = (key: "only" | "own", opts: { pick: BrowserPick; label: string; hint?: string }[]) => (
    <div className="bw-ticks" role="group">
      {opts.map(({ pick, label, hint }) => {
        const id = `${uid}-${key}-${pick.kind}-${pick.id ?? ""}`;
        const on = draft[key].some((p) => samePick(p, pick));
        return (
          <label key={id} htmlFor={id} className="bw-tick">
            <input id={id} type="checkbox" checked={on} onChange={(e) => tick(key, pick, e.target.checked)} />
            <span>{label}{hint && <span className="muted small"> · {hint}</span>}</span>
          </label>
        );
      })}
    </div>
  );

  return (
    <div className="bw-choice" role="radiogroup">
      {follow && radio("follow", follow)}
      {radio("any", "Any board browser",
        def ? `Starts in ${def} (the default). The AI may switch to another browser when its note fits the job better.` : "Starts in the default board browser.")}
      {radio("only", "Only these")}
      {mode === "only" && (boardOpts.length ? ticks("only", boardOpts) : <p className="muted small bw-ticks">No board browsers yet. Add one in More, Browsers.</p>)}
      {showOwn && radio("own", "My own Chrome (Claude only)",
        `Uses the Claude extension and the account it is signed in to. Codex, Gemini and Grok fall back to ${def ?? "the default browser"}.${state.ownChrome ? "" : " Turned off in More, Browsers: pick another to keep it working."}`)}
      {showOwn && mode === "own" && ticks("own", ownOpts)}
    </div>
  );
}

/** A window to change one level's choice (a board's or a ticket's), with Cancel and Save at the bottom (mockup d). */
export function BrowserChoiceDialog({ title, intro, state, value, follow, onSave, onClose }: {
  title: string;
  intro: string;
  state: BrowsersState;
  value: BrowserPick[] | null;
  /** The choice above this one, to follow ("Board's choice (…)"); none for a board. */
  follow?: string | null;
  onSave: (next: BrowserPick[] | null) => Promise<void>;
  onClose: () => void;
}) {
  const follows = !!follow;
  const [draft, setDraft] = useState(() => choiceDraft(value, follows));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next = choicePicks(draft, follows);
  const changed = JSON.stringify(next) !== JSON.stringify(value?.length ? value : null);
  const problem = choiceProblem(draft);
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
        <BrowserChoice state={state} draft={draft} onChange={setDraft} follow={follow} />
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
