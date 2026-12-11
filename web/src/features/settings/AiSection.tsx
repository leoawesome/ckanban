// Board settings, AI section: each AI's sign-in state and plan usage (GET /api/providers), Check again, the board's
// default AI for new tickets and, per other AI (Codex, Gemini, Grok), the model and effort its tickets use when they
// don't pick their own. Every list here comes from PROVIDERS and the server's entries: a later AI needs no change.
import { useId, useState } from "react";
import { api } from "../../lib/api";
import type { ProviderInfo } from "../../lib/api/types/providers";
import { PROVIDERS, type ProviderId } from "../../lib/models";

/** Every AI but Claude, in the server's order: the ones with their own board model and effort. */
export type OtherAi = Exclude<ProviderId, "claude">;
export const OTHER_AIS = PROVIDERS.filter((p): p is OtherAi => p !== "claude");
/** The board's model and effort per other AI ("" = that AI's own default). */
export type AiDefaults = Record<OtherAi, { model: string; effort: string }>;

/** "Codex", "Codex or Gemini", "Codex, Gemini or Grok". */
export const orList = (names: string[]): string => names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0] ?? "";
import { AI_NAMES, aiEfforts, aiModelOptions, defaultAiModel } from "../../lib/aiModels";
import { providerInfo, setProviders, useProviders, useWantUsage } from "../../hooks/useProviders";
import { Select } from "../../components/Select";
import { hostKind } from "../../lib/host";
import { aiState, aiWindows, otherWindowsLine, usageLine, usageWarning } from "./aiSettingsText";

/** Whether tickets can run on this AI now (Claude always: it can't tell before a run). */
export const aiUsable = (id: ProviderId, info: ProviderInfo | null): boolean => id === "claude" || (!!info?.installed && info.signedIn !== false);

function AiRow({ id, info, onCheck, checking }: { id: ProviderId; info: ProviderInfo | null; onCheck?: () => void; checking: boolean }) {
  const name = info?.name ?? AI_NAMES[id];
  const state = aiState(info, AI_NAMES[id], hostKind() === "mac");
  const line = usageLine(info);
  const [main] = aiWindows(info);
  const other = otherWindowsLine(info);
  const warning = usageWarning(info);
  return (
    <div className="ai-row">
      <div className="ai-row-main">
        <div className="ai-row-head">
          <b>{name}</b>
          <span className={`badge ai-state ${state.tone}`}>{state.label}</span>
        </div>
        {line && <span className="muted small">{line}</span>}
        {main && (
          <div className={`ai-bar ${main.warn ? "warn" : ""}`} role="progressbar" aria-label={`${name}: ${main.label} limit used`}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={main.percent}>
            <i style={{ width: `${Math.min(100, main.percent)}%` }} />
          </div>
        )}
        {other && <span className="muted small">{other}</span>}
        {warning && <span className="ai-warn small">{warning}</span>}
        {state.hint && <span className="muted small">{state.hint}</span>}
        {id !== "claude" && info?.installed && info.signedIn !== false && <span className="muted small">The board's dollar cap doesn't apply to {name} tickets.</span>}
      </div>
      {onCheck && (
        <button type="button" className="btn ai-check" onClick={onCheck} disabled={checking}>{checking ? "Checking…" : "Check again"}</button>
      )}
    </div>
  );
}

export function AiSection({ provider, onProvider, defaults, onDefaults }: {
  provider: ProviderId;
  onProvider: (p: ProviderId) => void;
  defaults: AiDefaults;
  onDefaults: (d: AiDefaults) => void;
}) {
  const ids = useId();
  const list = useProviders();
  useWantUsage();
  const [checking, setChecking] = useState(false);
  const [checkErr, setCheckErr] = useState<string | null>(null);
  const check = async () => {
    setChecking(true);
    setCheckErr(null);
    try {
      setProviders(await api.refreshProviders());
    } catch (e: any) {
      setCheckErr(e.message || "Couldn't check right now.");
    } finally {
      setChecking(false);
    }
  };
  // Each other AI shows once it is on this computer, or when the board already uses it. Codex keeps its row even
  // before the list loads, as before Gemini came; a later AI shows once the server says it is installed.
  const used = (id: OtherAi) => provider === id || !!defaults[id].model || !!defaults[id].effort;
  const rows = OTHER_AIS.filter((id) => id === "codex" || !!providerInfo(list, id)?.installed || used(id));
  const withDefaults = OTHER_AIS.filter((id) => !!providerInfo(list, id)?.installed || used(id));
  const set = (id: OtherAi, patch: Partial<{ model: string; effort: string }>) => onDefaults({ ...defaults, [id]: { ...defaults[id], ...patch } });
  const mac = hostKind() === "mac";
  // The board's default AI: Claude, then every AI on this computer (and the board's own pick, even when it isn't).
  const choices = PROVIDERS.filter((p) => p === "claude" || p === "codex" || !!providerInfo(list, p)?.installed || p === provider);
  return (
    <div className="field ai-section">
      <div className="form-section"><span>AI</span></div>
      <AiRow id="claude" info={providerInfo(list, "claude")} checking={checking} />
      {rows.map((id) => <AiRow key={id} id={id} info={providerInfo(list, id)} onCheck={check} checking={checking} />)}
      {checkErr && <span className="field-error">{checkErr}</span>}
      <div className="row two">
        <label>
          <span id={`${ids}-ai`}>New tickets use</span>
          <Select ariaLabel="New tickets use" ariaDescribedBy={`${ids}-ai-help`} value={provider} onChange={onProvider}
            options={choices.map((p) => {
              const info = providerInfo(list, p);
              const usable = aiUsable(p, info);
              return { value: p, label: info?.name ?? AI_NAMES[p], disabled: !usable && p !== provider, hint: usable ? undefined : aiState(info, AI_NAMES[p], mac).label };
            })} />
          <span id={`${ids}-ai-help`} className="muted small">Each ticket can pick another. A ticket keeps its AI once its chat starts.</span>
        </label>
      </div>
      {withDefaults.map((id) => <AiDefaultsRow key={id} id={id} info={providerInfo(list, id)} value={defaults[id]} onChange={(patch) => set(id, patch)} />)}
      {withDefaults.length > 0 && (
        <span className="muted small">For {orList(withDefaults.map((id) => AI_NAMES[id]))} tickets that don't pick their own. Changes apply from the next run.</span>
      )}
    </div>
  );
}

/** "Codex model" and "Codex effort" (each other AI's): "" is the AI's own default, named when its list says. */
function AiDefaultsRow({ id, info, value, onChange }: {
  id: OtherAi;
  info: ProviderInfo | null;
  value: { model: string; effort: string };
  onChange: (patch: Partial<{ model: string; effort: string }>) => void;
}) {
  const name = AI_NAMES[id];
  const def = defaultAiModel(info);
  const defLabel = info?.models.find((m) => m.id === def)?.label ?? def;
  return (
    <div className="row two">
      <label>
        {name} model
        <Select ariaLabel={`${name} model`} value={value.model} onChange={(m) => onChange({ model: m })}
          options={[{ value: "", label: defLabel ? `${name} default (${defLabel})` : `${name} default` }, ...aiModelOptions(id, info, value.model || null)]} />
      </label>
      <label>
        {name} effort
        <Select ariaLabel={`${name} effort`} value={value.effort} onChange={(e) => onChange({ effort: e })}
          options={[{ value: "", label: `${name} default` }, ...aiEfforts(id, info, value.model || def).map((e) => ({ value: e, label: e }))]} />
      </label>
    </div>
  );
}
