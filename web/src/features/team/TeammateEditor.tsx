// The teammate editor: the big face (tap for its look), one name (the @handle), the Runs on card, "Who it is and what it
// does" (the prompt) and plain rows for files, when it joins, lead, where it is used and what it learned (LearnedSheet). Save sits in the dock at the
// bottom. The Team tab opens it for a teammate, for a new one, and filled in from the gallery (TeamGallery.tsx).
// On a phone Runs on opens a sheet (RunsOnSheet); on a desktop it opens in place as three columns.
import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { api, type HuddlePreset, type Level } from "../../lib/api";
import { Select } from "../../components/Select";
import { FormError } from "../../components/formParts";
import { usePhone } from "../../hooks/usePhone";
import { MODELS, isProviderId, type ProviderId } from "../../lib/models";
import { TeammateAvatar } from "./Team";
import { moveLook } from "../avatar/AvatarFace";
import { RunsOnCard, RunsOnPicker, RunsOnSheet } from "./RunsOnSheet";
import { AccountRow, type AccountChoice } from "./RunsOnSheet";
import { aiOf, choiceProblem, goneModel, severalAccounts, teammateAccountHint, teammateAccountWords, type RunsOn, type RunsOnAi } from "./runsOn";
import { useClaudeAccounts } from "../claudeAccounts/useClaudeAccounts";
import type { TeammateDraft } from "./teammateText";
import { editorBlocker, savedNameOf } from "./teamText";

export const MAIN = "main";

/** What the editor holds: the teammate's own fields. */
export interface EditorDraft {
  name: string;
  prompt: string;
  /** null only for @main (the host ticket's own session). */
  provider: ProviderId | null;
  model: string | null;
  effort: string | null;
  /** Claude only: the Claude account its runs use (null: any with usage left). */
  account: string | null;
  mode: "tagged" | "monitor";
  lead: boolean;
  canEdit: boolean;
  workspace: "shared" | "own";
  /** The gallery entry it comes from (a new teammate filled in from the gallery). */
  gallery?: string | null;
}

/** A saved teammate as the editor starts it. */
export const draftOf = (p: HuddlePreset): EditorDraft => ({
  name: p.name, prompt: p.prompt, provider: p.name === MAIN ? null : p.provider ?? "claude", model: p.model ?? null, effort: p.effort ?? null,
  account: p.name !== MAIN && (p.provider ?? "claude") === "claude" ? p.account ?? null : null, mode: p.mode, lead: p.lead, canEdit: p.canEdit, workspace: p.workspace, gallery: p.gallery ?? null,
});

/** A proposal card's teammate (Edit first): a Claude model keeps it on Claude, else it starts on the board's default AI. */
export function draftFromProposal(d: TeammateDraft, fallback: RunsOn): EditorDraft {
  const claude = !!d.model && (MODELS.includes(d.model.toLowerCase()) || d.model.startsWith("claude-"));
  const own = d.provider && isProviderId(d.provider) ? d.provider : null;
  const runs: RunsOn = own ? { provider: own, model: d.model ?? null, effort: d.effort ?? null } : claude ? { provider: "claude", model: d.model, effort: d.effort ?? null } : fallback;
  const account = runs.provider === "claude" ? d.account ?? null : null;
  return { name: d.name, prompt: d.prompt, ...runs, account, mode: d.mode, lead: d.lead, canEdit: d.canEdit, workspace: d.workspace };
}

/** Enter in a field must not submit anything around it. */
const noSubmit = (e: KeyboardEvent) => {
  if (e.key === "Enter" && !(e.target instanceof HTMLTextAreaElement)) e.preventDefault();
};

const runsOf = (d: EditorDraft): RunsOn | null => (d.provider ? { provider: d.provider, model: d.model, effort: d.effort } : null);
const sameRuns = (a: EditorDraft, b: EditorDraft) => a.provider === b.provider && a.model === b.model && a.effort === b.effort;

export function TeammateEditor({ slug, boardName, initial, isNew, scope: initialScope, current, ais, taken = [], from, saveLabel, onSaved, onDelete, onDirty, onAvatar, learned, children }: {
  slug: string;
  boardName: string;
  initial: EditorDraft;
  isNew: boolean;
  scope: Level;
  /** The teammate as saved now (null: a new one). */
  current: HuddlePreset | null;
  /** GET /teammate-gallery's AIs (null while loading). */
  ais: RunsOnAi[] | null;
  /** The names the user's teammates (and @main) have: a new teammate or a rename can't take one. */
  taken?: string[];
  /** "From the gallery's Designer": the line over a teammate filled in from the gallery. */
  from?: string;
  /** The dock's main button ("Save", or "Add @designer" from the name typed). */
  saveLabel?: (d: EditorDraft) => string;
  onSaved: (p: HuddlePreset, scope: Level) => void;
  /** Delete (or Reset, when another level stays) in the dock. */
  onDelete?: () => void;
  /** Whether the form differs from what it opened with. */
  onDirty?: (dirty: boolean) => void;
  onAvatar?: () => void;
  /** The last plain row: what it has learned (LearnedSheet's LearnedRow); a saved teammate only. */
  learned?: ReactNode;
  /** More under the fields (notes, recent huddles), above the dock. */
  children?: ReactNode;
}) {
  const phone = usePhone();
  const [draft, setDraft] = useState(initial);
  const [scope, setScope] = useState<Level>(initialScope);
  const [runsOpen, setRunsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Its name on the server: a rename that went through while the save after it failed isn't sent again.
  const [savedName, setSavedName] = useState(initial.name);
  const set = (patch: Partial<EditorDraft>) => {
    // Off Claude, an account means nothing: switching the AI away from Claude clears it.
    setDraft((d) => { const n = { ...d, ...patch }; return n.provider === "claude" ? n : { ...n, account: null }; });
    setErr(null);
  };
  const accountsState = useClaudeAccounts();
  const accountList = accountsState?.accounts?.map(({ id, name }) => ({ id, name })) ?? null;
  const dirty = isNew || scope !== initialScope || JSON.stringify(draft) !== JSON.stringify(initial);
  useEffect(() => { onDirty?.(!isNew && dirty); }, [dirty, isNew]);
  const main = !isNew && initial.name === MAIN;
  const runs = runsOf(draft);
  const runsChanged = isNew || !sameRuns(draft, initial);
  // A choice the AI would refuse can't be saved (the server's check_choice). An unchanged choice isn't sent: the server
  // keeps it, or runs a gone model on the AI's default.
  const problem = runs && runsChanged ? choiceProblem(aiOf(ais, runs.provider), runs) : null;
  const blocker = editorBlocker(draft, { isNew, from: savedName, taken, problem });

  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const { provider, model, effort, account, gallery, ...fields } = draft;
      const rest = { ...fields, name: savedNameOf(fields.name) };
      // A new name: rename first (the squads naming it follow, the look moves with it), then save the rest under it.
      const from = savedName;
      if (!isNew && rest.name !== from) {
        await api.renameHuddlePreset(slug, from, rest.name, initialScope);
        setSavedName(rest.name);
        await moveLook(from, rest.name).catch(() => {});
      }
      const sendRuns = !main && runs && runsChanged;
      // The account goes with Claude only; null (any with usage left) clears a pick. Unchanged, it isn't sent.
      const sendAccount = !main && (isNew || account !== initial.account);
      // A gone model the user didn't touch isn't sent back: the server puts the AI's default in its place.
      const body = {
        ...rest,
        ...(sendRuns ? { provider, model: goneModel(aiOf(ais, provider), model) ? null : model, effort } : {}),
        ...(sendAccount ? { account: provider === "claude" ? account : null } : {}),
        ...(gallery ? { gallery } : {}),
      };
      onSaved(await api.saveHuddlePreset(slug, body, scope), scope);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const face = (
    <div className="tme-face">
      {onAvatar ? (
        <button type="button" className="tm-face-btn" onClick={onAvatar} aria-label={`Change @${draft.name || "new teammate"}'s look`}>
          <TeammateAvatar name={draft.name || "new"} size={phone ? 96 : 120} ai={draft.provider} />
        </button>
      ) : <TeammateAvatar name={draft.name || "new"} size={phone ? 96 : 120} ai={draft.provider} />}
      {onAvatar && <span className="tme-face-hint">Tap the face to change its look</span>}
    </div>
  );

  const rows = (
    <div className="tme-rows">
      {!main && (
        <SetRow label="Files" value={draft.canEdit ? "change" : "read"}
          onChange={(v) => set(v === "change" ? { canEdit: true, workspace: "own" } : { canEdit: false, workspace: "shared" })}
          options={[
            { value: "read", label: "Looks only", hint: "for reviews: reads, never changes" },
            { value: "change", label: "Can change files", hint: "in its own copy of the folder; hands the changes in" },
          ]} />
      )}
      <SetRow label="Joins" value={draft.mode} onChange={(v) => set({ mode: v })}
        options={[{ value: "tagged", label: "Joins when called", hint: "sleeps until someone @mentions it" }, { value: "monitor", label: "Reads everything", hint: "gets every message" }]} />
      {!main && (
        <SetRow label="Lead" value={draft.lead ? "yes" : "no"} onChange={(v) => set({ lead: v === "yes" })}
          options={[{ value: "no", label: "Not a lead" }, { value: "yes", label: "Can add teammates", hint: "and asks to close the huddle" }]} />
      )}
      <SetRow label="Use on" value={scope} onChange={setScope}
        options={[
          { value: "global", label: "All boards", hint: current?.source === "board" ? "replaces this board's own version" : "unless a board has its own version" },
          { value: "board", label: "This board", hint: `only ${boardName}` },
        ]} />
      {learned}
    </div>
  );

  const runsCard = main ? (
    <div className="ro-card static">
      <TeammateAvatar name="claude" size={40} />
      <span className="ro-card-text"><span className="ro-card-k">Runs on</span><span className="ro-card-v">The ticket's own AI</span></span>
    </div>
  ) : runs && (() => {
    const accountChoice: AccountChoice = {
      list: accountList, value: draft.account, anyLabel: "Any with usage left", label: true,
      hint: (id) => teammateAccountHint(draft.name, id, accountList, accountsState?.chrome),
    };
    const accountRow = severalAccounts(accountList) && runs.provider === "claude"
      ? { claude: <AccountRow choice={accountChoice} list={accountList} value={draft.account} onPick={(id) => set({ account: id })} /> }
      : undefined;
    return (
    <div className={`tme-runs${runsOpen && !phone ? " open" : ""}`}>
      <RunsOnCard ais={ais} value={runs} open={runsOpen} onOpen={() => setRunsOpen(true)}
        account={runs.provider === "claude" ? teammateAccountWords(draft.account, accountList) : null}
        action={runsOpen && !phone ? <button type="button" className="btn small" onClick={() => setRunsOpen(false)}>Done</button> : undefined} />
      {runsOpen && !phone && (
        <div className="tme-runs-pick">
          <RunsOnPicker ais={ais} value={runs} onChange={(v) => set(v)} columns aiExtra={accountRow} />
          {problem && <p className="form-error" role="alert">{problem}</p>}
        </div>
      )}
      {runsOpen && phone && (
        <RunsOnSheet title={`@${draft.name || "new teammate"} runs on`} ais={ais} value={runs} onClose={() => setRunsOpen(false)}
          accounts={accountChoice} onDone={(v, more) => { set({ ...v, account: more.account }); setRunsOpen(false); }} />
      )}
    </div>
    );
  })();

  const fields = (
    <div className="tme-main">
      <label className="tme-field">
        <span className="tme-label">Name</span>
        <span className="tme-handle">
          <span className="tme-at" aria-hidden>@</span>
          <input className="mono" value={draft.name} onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/\s+/g, "-") })} disabled={main && !isNew}
            placeholder="designer" spellCheck={false} autoFocus={isNew && !draft.name} aria-required="true" autoCapitalize="off" autoCorrect="off" autoComplete="off"
            title={main ? "@main is the ticket's own AI: its name stays" : undefined} />
        </span>
      </label>
      {runsCard}
      <label className="tme-field">
        <span className="tme-label">Who it is and what it does</span>
        <textarea aria-required="true" rows={phone ? 5 : 6} value={draft.prompt} onChange={(e) => set({ prompt: e.target.value })}
          placeholder="A product designer who draws 2 or 3 mockups of the screens a ticket changes. Compares them and posts the one it recommends." />
        <span className="tme-help">The first sentence shows under its name in lists and huddles.</span>
      </label>
    </div>
  );

  return (
    <div className="tme" onKeyDown={noSubmit}>
      {from && <div className="tme-from">{from}</div>}
      {phone ? (
        <div className="tme-body">{face}{fields}{rows}</div>
      ) : (
        <div className="tme-body tme-grid">
          <div className="tme-side">{face}{rows}</div>
          {fields}
        </div>
      )}
      {children}
      <div className="tme-dock">
        <FormError>{err}</FormError>
        {blocker && !busy && dirty && <span className="tme-why">{blocker}</span>}
        <span className="spacer" />
        {onDelete && <button type="button" className="btn ghost danger" onClick={onDelete} disabled={busy}>{current?.name === MAIN ? "Reset" : "Delete"}</button>}
        <button type="button" className="btn primary" onClick={save} disabled={busy || !!blocker || !dirty} title={blocker ?? undefined}>
          {busy ? "Saving…" : saveLabel?.(draft) ?? "Save"}
        </button>
      </div>
    </div>
  );
}

/** One plain row: its label on the left, its choice (a Select) on the right. */
function SetRow<T extends string>({ label, value, onChange, options }: { label: string; value: T; onChange: (v: T) => void; options: { value: T; label: string; hint?: string }[] }) {
  return (
    <div className="tme-row">
      <span className="tme-row-k">{label}</span>
      <Select ariaLabel={label} className="tme-select" value={value} onChange={onChange} options={options} />
    </div>
  );
}
