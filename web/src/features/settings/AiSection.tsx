// Board settings, AI section: each AI's sign-in state and plan usage (GET /api/providers), Check again, the board's
// default AI for new tickets and the Codex model and effort Codex tickets use when they don't pick their own.
import { useId, useState } from "react";
import { api } from "../../lib/api";
import type { ProviderInfo } from "../../lib/api/types/providers";
import { PROVIDERS, type ProviderId } from "../../lib/models";
import { AI_NAMES, aiEfforts, aiModelOptions, defaultAiModel } from "../../lib/aiModels";
import { providerInfo, setProviders, useProviders } from "../../hooks/useProviders";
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
        {id === "codex" && info?.installed && info.signedIn !== false && <span className="muted small">The board's dollar cap doesn't apply to Codex tickets.</span>}
      </div>
      {onCheck && (
        <button type="button" className="btn ai-check" onClick={onCheck} disabled={checking}>{checking ? "Checking…" : "Check again"}</button>
      )}
    </div>
  );
}

export function AiSection({ provider, onProvider, codexModel, onCodexModel, codexEffort, onCodexEffort }: {
  provider: ProviderId;
  onProvider: (p: ProviderId) => void;
  codexModel: string;
  onCodexModel: (m: string) => void;
  codexEffort: string;
  onCodexEffort: (e: string) => void;
}) {
  const ids = useId();
  const list = useProviders();
  const [checking, setChecking] = useState(false);
  const [checkErr, setCheckErr] = useState<string | null>(null);
  const codex = providerInfo(list, "codex");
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
  // Codex's defaults show once Codex is on this computer, or when the board already uses it.
  const showCodex = !!codex?.installed || provider === "codex" || !!codexModel || !!codexEffort;
  const codexDefault = defaultAiModel(codex);
  const codexDefaultLabel = codex?.models.find((m) => m.id === codexDefault)?.label ?? codexDefault;
  return (
    <div className="field ai-section">
      <div className="form-section"><span>AI</span></div>
      <AiRow id="claude" info={providerInfo(list, "claude")} checking={checking} />
      <AiRow id="codex" info={codex} onCheck={check} checking={checking} />
      {checkErr && <span className="field-error">{checkErr}</span>}
      <div className="row two">
        <label>
          <span id={`${ids}-ai`}>New tickets use</span>
          <Select ariaLabel="New tickets use" ariaDescribedBy={`${ids}-ai-help`} value={provider} onChange={onProvider}
            options={PROVIDERS.map((p) => {
              const info = providerInfo(list, p);
              const usable = aiUsable(p, info);
              return { value: p, label: info?.name ?? AI_NAMES[p], disabled: !usable && p !== provider, hint: usable ? undefined : aiState(info, AI_NAMES[p], hostKind() === "mac").label };
            })} />
          <span id={`${ids}-ai-help`} className="muted small">Each ticket can pick another. A ticket keeps its AI once its chat starts.</span>
        </label>
      </div>
      {showCodex && (
        <div className="row two">
          <label>
            Codex model
            <Select ariaLabel="Codex model" value={codexModel} onChange={onCodexModel}
              options={[{ value: "", label: codexDefaultLabel ? `Codex default (${codexDefaultLabel})` : "Codex default" }, ...aiModelOptions("codex", codex, codexModel || null)]} />
          </label>
          <label>
            Codex effort
            <Select ariaLabel="Codex effort" value={codexEffort} onChange={onCodexEffort}
              options={[{ value: "", label: "Codex default" }, ...aiEfforts("codex", codex, codexModel || codexDefault).map((e) => ({ value: e, label: e }))]} />
          </label>
        </div>
      )}
      {showCodex && <span className="muted small">For Codex tickets that don't pick their own. Changes apply from the next run.</span>}
    </div>
  );
}
