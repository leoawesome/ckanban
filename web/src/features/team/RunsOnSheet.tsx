// "Runs on": a teammate's AI, model and effort. RunsOnCard is the one row that shows it (amber when its AI can't run or
// its model is gone); RunsOnPicker is the choice itself (every AI with its state, its models under it, then efforts in
// that AI's own names); RunsOnSheet puts the picker in a Modal (a bottom sheet on a phone). The Team editor and the
// start-huddle screen both use them. The rules (closest effort, refusals) are in runsOn.ts.
import { useState, type ReactNode } from "react";
import { Modal } from "../../components/Modal";
import { ChevronRightIcon } from "../../components/icons";
import { providerInfo, useProviders } from "../../hooks/useProviders";
import { aiState } from "../settings/aiSettingsText";
import { clockTime } from "../usage/limitText";
import { hostKind } from "../../lib/host";
import { AI_NAMES, type ProviderId } from "../../lib/models";
import { useBotName } from "../avatar/AvatarFace";
import { TeammateAvatar } from "./Team";
import {
  aiOf, aiStateText, choiceProblem, defaultModel, effortsFor, goneModel, modelName, pickModel, runsOnText, runsOnWarning, standInFor, switchAi,
  type RunsOn, type RunsOnAi,
  accountName, teammateRuns, type AccountName, type TeammateOption,
} from "./runsOn";

const clock = (iso: string) => clockTime(iso);

/** The Runs on row: the AI's face, "Codex · GPT-6.3 Astra · high effort", and what happens when it can't run. */
export function RunsOnCard({ ais, value, open, onOpen, label = "Runs on", action, who, warning, account }: {
  ais: RunsOnAi[] | null;
  value: RunsOn;
  /** The picker is open in place under it (desktop). */
  open?: boolean;
  onOpen: () => void;
  label?: string;
  /** Shown instead of the chevron (e.g. the in-place picker's Done). */
  action?: ReactNode;
  /** Two lines, as a schedule shows it: a teammate ("@reviewer", its AI under it, `value` being the teammate's own) or the
   *  AI with words after its name ("Claude · either account", the model and effort under it). */
  who?: { teammate?: string | null; account?: string | null };
  /** The line under it when it can't run as set; leave out for the teammate editor's (huddle stand-in) words. */
  warning?: string | null;
  /** Words after the AI's name ("only B": the teammate's Claude account); null: none. */
  account?: string | null;
}) {
  const ai = aiOf(ais, value.provider);
  const standIn = standInFor(ais, value.provider);
  const warn = warning !== undefined ? warning : runsOnWarning(ai, value, standIn ? AI_NAMES[standIn] : null, clock);
  const [lead, ...words] = runsOnText(ai, value).split(" · ");
  const rest = account && !who ? [account, ...words] : words;
  const mate = who?.teammate;
  const body = (
    <>
      {mate ? <TeammateAvatar name={mate} ai={value.provider} size={40} /> : <TeammateAvatar name={value.provider} size={40} />}
      <span className="ro-card-text">
        <span className="ro-card-k">{label}</span>
        {!who && <span className="ro-card-v"><b>{lead}</b>{rest.length > 0 && <span className="muted"> · {rest.join(" · ")}</span>}</span>}
        {who && (mate
          ? <><span className="ro-card-v"><b>@{mate}</b></span><span className="ro-card-sub">{lead} · {rest.join(" · ")}</span></>
          : <><span className="ro-card-v"><b>{lead}</b>{who.account && <span className="muted"> · {who.account}</span>}</span>
            <span className="ro-card-sub">{rest.join(" · ")}</span></>)}
        {warn && <span className="ro-card-warn">{warn}</span>}
      </span>
    </>
  );
  if (action) return <div className={`ro-card${warn ? " warn" : ""}${open ? " open" : ""}`}>{body}{action}</div>;
  return (
    <button type="button" className={`ro-card${warn ? " warn" : ""}${open ? " open" : ""}`} onClick={onOpen} aria-expanded={open}>
      {body}
      <ChevronRightIcon size={16} />
    </button>
  );
}

/** The choice: on a phone one list (each AI, its models under it: one tap picks both), on a desktop three columns
 *  (AI, that AI's models, efforts). Effort uses the picked AI's own names. */
export function RunsOnPicker({ ais, value, onChange, columns, unpicked, aiExtra }: {
  ais: RunsOnAi[] | null;
  value: RunsOn;
  onChange: (v: RunsOn) => void;
  columns?: boolean;
  /** Something else is picked (a schedule's teammate): no model is marked and effort is hidden until one is tapped. */
  unpicked?: boolean;
  /** A row under an AI's name (the Claude account choice); in columns, on top of the picked AI's model column. */
  aiExtra?: Partial<Record<ProviderId, ReactNode>>;
}) {
  const list = ais ?? [];
  const ai = aiOf(list, value.provider);
  const efforts = effortsFor(ai, goneModel(ai, value.model) ? null : value.model);
  if (!list.length) return <p className="muted small">Loading the AIs…</p>;
  const effort = (
    <div className="ro-effort">
      <div className="ro-step" id="ro-effort-label">Effort <span className="muted">{AI_NAMES[value.provider]}'s levels</span></div>
      <div className={`segmented ro-seg${columns ? " vertical" : ""}`} role="radiogroup" aria-labelledby="ro-effort-label">
        {[null, ...efforts].map((e) => {
          const on = (value.effort ?? null) === e;
          const label = e ?? "Default";
          return <button key={label} type="button" role="radio" aria-checked={on} className={on ? "on" : undefined} onClick={() => onChange({ ...value, effort: e })}>{label}</button>;
        })}
      </div>
    </div>
  );
  if (columns) {
    return (
      <div className="ro-cols">
        <div role="radiogroup" aria-label="AI">
          <div className="ro-step">AI</div>
          {list.map((a) => <AiRow key={a.id} ai={a} on={a.id === value.provider} onPick={() => a.id !== value.provider && onChange(switchAi(a, value.effort))} />)}
        </div>
        <div role="radiogroup" aria-label={`${AI_NAMES[value.provider]} model`}>
          {aiExtra?.[value.provider]}
          <div className="ro-step">{AI_NAMES[value.provider]} model</div>
          {ai && <ModelRows ai={ai} value={value} onChange={onChange} />}
        </div>
        {effort}
      </div>
    );
  }
  return (
    <div className="ro-list">
      <div role="radiogroup" aria-label="AI and model">
        {list.map((a) => (
          <div key={a.id} className="ro-group">
            <AiHead ai={a} />
            {aiExtra?.[a.id]}
            {(a.ready || a.id === value.provider) && <ModelRows ai={a} value={value} onChange={onChange} unpicked={unpicked} />}
          </div>
        ))}
      </div>
      {!unpicked && effort}
    </div>
  );
}

/** An AI's state in words, with how to set it up when it can't run ("Not installed", "Not signed in", "At limit till 14:20"). */
function useAiState(ai: RunsOnAi) {
  const p = providerInfo(useProviders(), ai.id);
  const st = aiStateText(ai, p, clock);
  const name = useBotName(ai.id);
  const hint = !ai.ready && p ? aiState(p, AI_NAMES[ai.id], hostKind() === "mac").hint : null;
  return { st, hint, name };
}

function AiHead({ ai }: { ai: RunsOnAi }) {
  const { st, hint } = useAiState(ai);
  return (
    <div className={`ro-ai${ai.ready ? "" : " off"}`}>
      <TeammateAvatar name={ai.id} size={24} />
      <span className="ro-ai-name">{AI_NAMES[ai.id]}</span>
      <span className={`ro-state ${st.tone}`}>{st.label}</span>
      {hint && <span className="ro-hint">{hint}</span>}
    </div>
  );
}

function AiRow({ ai, on, onPick }: { ai: RunsOnAi; on: boolean; onPick: () => void }) {
  const { st, hint } = useAiState(ai);
  return (
    <button type="button" role="radio" aria-checked={on} className={`ro-airow${on ? " on" : ""}${ai.ready ? "" : " off"}`} onClick={onPick}
      title={hint ?? undefined}>
      <TeammateAvatar name={ai.id} size={26} />
      <span className="ro-airow-text">{AI_NAMES[ai.id]}<span className={`ro-state ${st.tone}`}>{st.label}</span></span>
    </button>
  );
}

/** The AI's models as radio rows; its default marked. An AI that marks no default (or lists none) gets a "default" row. */
function ModelRows({ ai, value, onChange, unpicked }: { ai: RunsOnAi; value: RunsOn; onChange: (v: RunsOn) => void; unpicked?: boolean }) {
  const here = !unpicked && value.provider === ai.id;
  const def = defaultModel(ai);
  const gone = here && goneModel(ai, value.model);
  const picked = here ? (gone ? null : value.model ?? def?.id ?? null) : undefined;
  const rows: { id: string | null; label: string; hint?: string }[] = [
    ...(!def ? [{ id: null, label: `${AI_NAMES[ai.id]}'s default`, hint: "it picks" }] : []),
    ...ai.models.map((m) => ({ id: m.id, label: modelName(ai, m.id), hint: m.default ? `${AI_NAMES[ai.id]}'s default` : undefined })),
  ];
  return (
    <>
      {rows.map((r) => {
        const on = picked !== undefined && (r.id ?? null) === (picked ?? null) && !(r.id === null && def);
        return (
          <button key={r.id ?? "default"} type="button" role="radio" aria-checked={on} className={`ro-model${on ? " on" : ""}`}
            onClick={() => onChange(pickModel(value, ai, r.id))}>
            <span className="ro-dot" aria-hidden />
            <span className="ro-model-text">
              <span className="ro-model-name">{r.label}</span>
              {r.hint && <span className="ro-model-hint">{r.hint}</span>}
            </span>
          </button>
        );
      })}
      {gone && <p className="ro-gone">{modelName(ai, value.model)} is gone, runs on {modelName(ai, null)} until you pick one.</p>}
    </>
  );
}

/**
 * The Runs on sheet: a Modal (bottom sheet on a phone) with the picker and Done. `note`: a line above it (the
 * start-huddle screen: "Changes @qa on every board it's used on"). `doneLabel` (default "Done") and `secondary` (e.g.
 * "Open teammate") set the foot. A choice the AI would refuse can't be confirmed.
 * A schedule adds `teammates` (an "A teammate" list above "An AI"; picking one wins over the AI) and `accounts` (under
 * Claude: either account, only A, only B); Done then also passes which teammate and account were picked.
 */
export function RunsOnSheet({ title, ais, value, onDone, onClose, note, doneLabel = "Done", secondary, busy, head, remove, error, invalid, stackedBack, teammates, accounts }: {
  title: string;
  ais: RunsOnAi[] | null;
  value: RunsOn;
  onDone: (v: RunsOn, more: { teammate: string | null; account: string | null }) => void;
  onClose: () => void;
  note?: ReactNode;
  doneLabel?: string;
  secondary?: { label: string; onClick: () => void };
  /** The parent is saving: Done shows it and waits. */
  busy?: boolean;
  /** Above the note (the start form: who sits in the seat). */
  head?: ReactNode;
  /** A quiet destructive action at the start of the foot (the start form: Remove from this huddle). */
  remove?: { label: string; onClick: () => void };
  /** The parent's save failed. */
  error?: string | null;
  invalid?: string;
  stackedBack?: boolean;
  /** The teammates to pick from (null while loading) and the one picked (null: the AI below). */
  teammates?: { list: TeammateOption[] | null; value: string | null; note?: ReactNode };
  /** Claude's accounts and the one picked (null: either account); shown only with two or more. A teammate names the
   *  "any" choice "Any with usage left", adds the "Account" label and a hint for the picked account. */
  accounts?: AccountChoice;
}) {
  const [v, setV] = useState(value);
  const [mate, setMate] = useState(teammates?.value ?? null);
  const [account, setAccount] = useState(accounts?.value ?? null);
  const problem = mate ? null : choiceProblem(aiOf(ais, v.provider), v);
  const same = v.provider === value.provider && v.model === value.model && v.effort === value.effort
    && mate === (teammates?.value ?? null) && account === (accounts?.value ?? null);
  const pickAi = (x: RunsOn) => { setMate(null); setV(x); };
  const claude = aiOf(ais, "claude");
  const accountList = accounts?.list ?? [];
  const accountRow = accounts && accountList.length > 1 && (
    <AccountRow choice={accounts} list={accountList} value={!mate && v.provider === "claude" ? account : undefined}
      onPick={(id) => { setAccount(id); if (mate || v.provider !== "claude") pickAi(claude ? switchAi(claude, v.effort) : { provider: "claude", model: null, effort: v.effort }); }} />
  );
  return (
    <Modal stackedBack={stackedBack} title={title} onClose={onClose} className="ro-sheet" guard={!same} guardKind="changes">
      <div className="ro-body">
        {head}
        {invalid && <p className="form-error" role="alert">{invalid}</p>}
        {note && <p className="ro-note">{note}</p>}
        {teammates && (
          <section className="ro-section" aria-labelledby="ro-mates">
            <div className="ro-step" id="ro-mates">A teammate</div>
            <TeammateRows ais={ais} list={teammates.list} value={mate} onPick={setMate} />
            {teammates.note && <p className="ro-note">{teammates.note}</p>}
          </section>
        )}
        {teammates ? (
          <section className="ro-section" aria-labelledby="ro-ais">
            <div className="ro-step" id="ro-ais">An AI</div>
            <RunsOnPicker ais={ais} value={v} onChange={pickAi} unpicked={!!mate} aiExtra={accountRow ? { claude: accountRow } : undefined} />
          </section>
        ) : <RunsOnPicker ais={ais} value={v} onChange={pickAi} aiExtra={accountRow ? { claude: accountRow } : undefined} />}
        {!invalid && (problem || error) && <p className="form-error" role="alert">{problem || error}</p>}
      </div>
      <div className="ro-foot">
        {remove && <button type="button" className="btn ghost danger ro-remove" onClick={remove.onClick} disabled={busy}>{remove.label}</button>}
        {secondary && <button type="button" className="btn" onClick={secondary.onClick} disabled={busy}>{secondary.label}</button>}
        <button type="button" className="btn primary" disabled={!!invalid || !!problem || busy}
          onClick={() => onDone(v, { teammate: mate, account: mate || v.provider !== "claude" ? null : account })}>{busy ? "Saving…" : doneLabel}</button>
      </div>
    </Modal>
  );
}

/** The Claude account choice as the sheet and the teammate editor show it. */
export interface AccountChoice {
  list: AccountName[] | null;
  value: string | null;
  /** The "any" choice's words (default "Either account", as a schedule says it). */
  anyLabel?: string;
  /** "Account" over the row (the teammate editor). */
  label?: boolean;
  /** The line under the row for the picked account (null: none). */
  hint?: (account: string | null) => string | null;
}

/** "Any with usage left / Only A / Only B" as one segmented row (with two or more accounts; the caller checks).
 *  `value` undefined: nothing is marked (Claude isn't picked). */
export function AccountRow({ choice, list, value, onPick }: { choice: AccountChoice; list: AccountName[]; value: string | null | undefined; onPick: (id: string | null) => void }) {
  const hint = value !== undefined ? choice.hint?.(value) ?? null : null;
  const row = (
    <div className="segmented ro-seg ro-acct" role="radiogroup" aria-label="Claude account">
      {[null, ...list.map((a) => a.id)].map((id) => {
        const on = value === id;
        const label = id ? `Only ${accountName(id, list)}` : choice.anyLabel ?? "Either account";
        return (
          <button key={id ?? "either"} type="button" role="radio" aria-checked={on} className={on ? "on" : undefined} onClick={() => onPick(id)}>
            {label}
          </button>
        );
      })}
    </div>
  );
  if (!choice.label && !hint) return row;
  return (
    <div className="ro-acct-block">
      {choice.label && <div className="ro-step ro-acct-k">Account</div>}
      {row}
      {hint && <p className="ro-note ro-acct-hint">{hint}</p>}
    </div>
  );
}

/** The teammates as radio rows: face with its AI's badge, @handle, what it does and what it runs on. */
function TeammateRows({ ais, list, value, onPick }: { ais: RunsOnAi[] | null; list: TeammateOption[] | null; value: string | null; onPick: (name: string) => void }) {
  if (!list) return <p className="muted small">Loading the teammates…</p>;
  if (!list.length) return <p className="muted small">No teammates yet. Make one on the Team tab.</p>;
  return (
    <div role="radiogroup" aria-label="Teammate">
      {list.map((t) => {
        const runs = teammateRuns(t);
        const on = value === t.name;
        return (
          <button key={t.name} type="button" role="radio" aria-checked={on} className={`ro-model ro-mate${on ? " on" : ""}`} onClick={() => onPick(t.name)}>
            <TeammateAvatar name={t.name} ai={runs.provider} size={36} />
            <span className="ro-mate-text">
              <b>@{t.name}</b>
              <small>{[t.about, runsOnText(aiOf(ais, runs.provider), runs, true)].filter(Boolean).join(" · ")}</small>
            </span>
            <span className="ro-dot" aria-hidden />
          </button>
        );
      })}
    </div>
  );
}

export type { RunsOn, RunsOnAi, ProviderId };
