// Board settings → AI and models: which AI new tickets start on, one card per AI (sign-in, plan usage, the model and
// effort its tickets use when they don't pick their own; Claude's card also lists the Claude accounts, read only, and
// Ultracode), then the main ticket and task models table. Every list here comes from PROVIDERS and the server's entries
// (GET /api/providers): a later AI needs no change.
import { useId, useState } from "react";
import { api } from "../../lib/api";
import type { ProviderInfo } from "../../lib/api/types/providers";
import { EFFORTS, MODELS, modelOptions, PROVIDERS, TASK_ROWS, type ProviderId } from "../../lib/models";
import { AI_NAMES, aiEfforts, aiModelLabel, aiModelOptions, defaultAiModel } from "../../lib/aiModels";
import { providerInfo, setProviders, useProviders, useWantUsage } from "../../hooks/useProviders";
import { useNow } from "../../hooks/useNow";
import { Select } from "../../components/Select";
import { RefreshIcon } from "../../components/icons";
import { hostKind } from "../../lib/host";
import { aiState, aiWindows, planName, usageLine, usageWarning } from "./aiSettingsText";
import { useClaudeAccounts } from "../claudeAccounts/useClaudeAccounts";
import { topPercent, usageLine as accountUsageLine, usageOf } from "../claudeAccounts/accountsText";
import { usageTone, type UsageResult } from "../usage/usage";
import { accountsNote, accountWarning, accountWindowsLine } from "./boardSettingsText";
import { Group, HeadAction, Row, SwitchRow } from "./settingsParts";
import type { BoardForm } from "./useBoardForm";

/** Every AI but Claude, in the server's order: the ones with their own board model and effort. */
export type OtherAi = Exclude<ProviderId, "claude">;
export const OTHER_AIS = PROVIDERS.filter((p): p is OtherAi => p !== "claude");
/** The board's model and effort per other AI ("" = that AI's own default). */
export type AiDefaults = Record<OtherAi, { model: string; effort: string }>;

/** Which AI runs the board's own helpers (each null on the server for Claude). */
export type HelperAis = { huddleProvider: ProviderId; frontDeskProvider: ProviderId; helperProvider: ProviderId };
export type HelperKey = keyof HelperAis;
/** The picks in the order Settings shows them, with their labels. */
export const HELPER_PICKS: { key: HelperKey; label: string }[] = [
  { key: "huddleProvider", label: "Huddle helpers use" },
  { key: "frontDeskProvider", label: "Telegram front desk uses" },
  { key: "helperProvider", label: "Short answers use" },
];
/** AIs the front desk and short answers can't run on (the server refuses them): both read outside text, and Codex
 *  runs shell commands with the network on even when read only, Grok without asking. */
export const NO_OUTSIDE_TEXT: ProviderId[] = ["codex", "grok"];
const READS_OUTSIDE_TEXT: HelperKey[] = ["frontDeskProvider", "helperProvider"];

/** "Codex", "Codex or Gemini", "Codex, Gemini or Grok". */
export const orList = (names: string[]): string => names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0] ?? "";

/** Whether tickets can run on this AI now (Claude always: it can't tell before a run). */
export const aiUsable = (id: ProviderId, info: ProviderInfo | null): boolean => id === "claude" || (!!info?.installed && info.signedIn !== false);

/** The other AIs the board shows in the task table and the cap's note: each once it is on this computer, or when the
 *  board already uses it (new tickets or a task row). */
export function aisInUse(list: ProviderInfo[] | null, f: Pick<BoardForm, "boardAi" | "taskPicks">): OtherAi[] {
  return OTHER_AIS.filter((id) => !!providerInfo(list, id)?.installed || f.boardAi === id || f.taskPicks.some((p) => p.provider === id));
}

/** The other AIs with a card in "Your AIs": each in use, picked for one of the board's helpers, or with its own model
 *  or effort on this board. */
export function aiCards(list: ProviderInfo[] | null, f: Pick<BoardForm, "boardAi" | "taskPicks" | "aiDefaults" | "helperAis">): OtherAi[] {
  const inUse = aisInUse(list, f);
  const helpers: ProviderId[] = Object.values(f.helperAis);
  return OTHER_AIS.filter((id) => inUse.includes(id) || helpers.includes(id) || !!f.aiDefaults[id].model || !!f.aiDefaults[id].effort);
}

/** The usage under an AI's name: the fullest-first bar and "5 hour 12% · weekly 30%", or the line saying why not. */
function AiUsage({ info }: { info: ProviderInfo | null }) {
  const windows = aiWindows(info);
  if (!windows.length) {
    const line = usageLine(info);
    return line ? <span className="bset-ai-use">{line}</span> : null;
  }
  const [main] = windows;
  return (
    <span className="bset-ai-use">
      <span className="usage-bar bset-bar" role="progressbar" aria-label={`${info?.name}: ${main.label} limit used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={main.percent}>
        <i className={usageTone(main.percent)} style={{ width: `${Math.min(100, main.percent)}%` }} />
      </span>
      {windows.map((w) => `${w.label} ${w.percent}%`).join(" · ")}
    </span>
  );
}

/** A card's head: name, sign-in badge, plan, the "New tickets" tag and (when asked) the usage. */
function AiHead({ id, info, isDefault, usage = true }: { id: ProviderId; info: ProviderInfo | null; isDefault: boolean; usage?: boolean }) {
  const state = aiState(info, AI_NAMES[id], hostKind() === "mac");
  const plan = aiWindows(info).length ? planName(info) : null;
  const warning = usageWarning(info);
  return (
    <div className="bset-ai-top">
      <div className="bset-ai-head">
        <b>{info?.name ?? AI_NAMES[id]}</b>
        <span className={`badge ai-state ${state.tone}`}>{state.label}</span>
        {plan && <span className="bset-ai-plan">{plan}</span>}
        {isDefault && <span className="badge plan">New tickets</span>}
        {usage && <AiUsage info={info} />}
      </div>
      {usage && warning && <span className="ai-warn bset-ai-line">{warning}</span>}
      {state.hint && <span className="bset-ai-line muted">{state.hint}</span>}
    </div>
  );
}

/** Claude's accounts, read only: letter, usage, In use / Chrome tags and the used-up line. Switching is in the usage panel. */
function ClaudeAccounts({ aUsage, onManage }: { aUsage: UsageResult | null; onManage: () => void }) {
  const s = useClaudeAccounts();
  const now = useNow();
  if (!s) return null;
  return (
    <div className="bset-ai-block">
      <div className="bset-ai-block-head"><span id="bset-acct-h">Accounts</span><HeadAction onClick={onManage}>Manage accounts</HeadAction></div>
      <ul className="bset-accts" aria-labelledby="bset-acct-h">
        {s.accounts.map((a) => {
          const u = usageOf(a, aUsage);
          const pct = topPercent(u);
          const on = a.id === s.active;
          const warn = accountWarning(u, now);
          return (
            <li key={a.id} className="bset-acct">
              <span className={`bset-letter${on ? " on" : ""}`} aria-hidden>{a.name}</span>
              <span className="bset-acct-main">
                <span className="bset-acct-name">
                  Account {a.name}
                  {on && <span className="badge running">In use</span>}
                  {a.id === s.chrome && <span className="badge stopped">Chrome</span>}
                </span>
                <span className="bset-ai-use">
                  {pct !== null && <span className="usage-bar bset-bar" aria-hidden><i className={usageTone(pct)} style={{ width: `${Math.min(100, pct)}%` }} /></span>}
                  {(a.signedIn !== false && accountWindowsLine(u)) || accountUsageLine(a, u, now)}
                </span>
                {warn && <span className="bset-acct-warn">{warn}</span>}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="bset-ai-note">{accountsNote(s)}</p>
    </div>
  );
}

export function AiSection({ f, onManageAccounts }: { f: BoardForm; onManageAccounts: () => void }) {
  const list = useProviders();
  useWantUsage();
  const accounts = useClaudeAccounts();
  const mac = hostKind() === "mac";
  const ids = useId();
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
  const { boardAi, aiDefaults } = f;
  const inUse = aisInUse(list, f);
  const cards = aiCards(list, f);
  // The board's default AI: Claude, then every AI on this computer (and the board's own pick, even when it isn't).
  const choices = PROVIDERS.filter((p) => p === "claude" || p === "codex" || !!providerInfo(list, p)?.installed || p === boardAi);
  const blocked = choices.filter((p) => p !== boardAi && !aiUsable(p, providerInfo(list, p)));
  const setDefaults = (id: OtherAi, patch: Partial<{ model: string; effort: string }>) => f.setAiDefaults({ ...aiDefaults, [id]: { ...aiDefaults[id], ...patch } });
  const claudeInfo = providerInfo(list, "claude");
  // A helper pick lists the same AIs (and its own pick); an AI that can't run now is shown but can't be picked.
  const helperOptions = (key: HelperKey) => PROVIDERS.filter((p) => choices.includes(p) || p === f.helperAis[key]).map((p) => {
    const info = providerInfo(list, p);
    const usable = aiUsable(p, info);
    const blocked = READS_OUTSIDE_TEXT.includes(key) && NO_OUTSIDE_TEXT.includes(p);
    const hint = blocked ? "Runs commands: not allowed here" : usable ? undefined : aiState(info, AI_NAMES[p], mac).label;
    return { value: p, label: info?.name ?? AI_NAMES[p], disabled: (blocked || !usable) && p !== f.helperAis[key], hint };
  });
  const customModel = f.model && !MODELS.includes(f.model) ? f.model : null;

  return (
    <>
      <Group title="New tickets use">
        <div className="bset-row stack">
          <div className="segmented bset-seg wide" role="radiogroup" aria-label="New tickets use" aria-describedby={`${ids}-ai-help`}>
            {choices.map((p) => {
              const info = providerInfo(list, p);
              const off = p !== boardAi && !aiUsable(p, info);
              return (
                <button key={p} type="button" role="radio" aria-checked={boardAi === p} className={boardAi === p ? "on" : ""} disabled={off}
                  title={off ? aiState(info, AI_NAMES[p], mac).label : undefined} onClick={() => f.setBoardAi(p)}>
                  {info?.name ?? AI_NAMES[p]}
                </button>
              );
            })}
          </div>
          <span id={`${ids}-ai-help`} className="bset-row-help">
            A ticket keeps its AI once its chat starts.
            {blocked.map((p) => <span key={p} className="bset-why">{AI_NAMES[p]} can't be picked now: {aiState(providerInfo(list, p), AI_NAMES[p], mac).label.toLowerCase()}.</span>)}
          </span>
        </div>
      </Group>

      <Group title="Your AIs" plain foot="Used by tickets on that AI that don't pick their own. Changes apply from the next run."
        action={<HeadAction onClick={check} disabled={checking} icon={<RefreshIcon size={12} aria-hidden />}>{checking ? "Checking…" : "Check again"}</HeadAction>}>
        {checkErr && <span className="field-error bset-check-err">{checkErr}</span>}
        <div className={`bset-ai-card${boardAi === "claude" ? " def" : ""}`}>
          <AiHead id="claude" info={claudeInfo} isDefault={boardAi === "claude"} usage={!accounts} />
          {accounts && <ClaudeAccounts aUsage={(claudeInfo?.usage as UsageResult | null) ?? null} onManage={onManageAccounts} />}
          <Row label="Model and effort">
            <div className="bset-pair">
              <Select ariaLabel="Claude model" value={f.model} onChange={f.setModel}
                options={[
                  { value: "", label: f.claudeModel ? `Claude default (${f.claudeModel})` : "Claude default", hint: "follows ~/.claude/settings.json" },
                  ...modelOptions(customModel),
                ]} />
              <Select ariaLabel="Claude effort" className="bset-eff" value={f.effort} onChange={f.setEffort}
                options={[{ value: "", label: "Default effort" }, ...EFFORTS.map((e) => ({ value: e, label: e }))]} />
            </div>
          </Row>
          <SwitchRow label={<>Ultracode <span className="badge stopped">Claude only</span></>} checked={f.ultracode} onChange={f.setUltracode}
            help="Helper agents on every big task: more thorough, uses much more of your plan." />
        </div>
        {cards.map((id) => {
          const info = providerInfo(list, id);
          const name = AI_NAMES[id];
          const v = aiDefaults[id];
          const def = defaultAiModel(info);
          const defLabel = info?.models.find((m) => m.id === def)?.label ?? def;
          return (
            <div key={id} className={`bset-ai-card${boardAi === id ? " def" : ""}`}>
              <AiHead id={id} info={info} isDefault={boardAi === id} />
              <Row label="Model and effort">
                <div className="bset-pair">
                  <Select ariaLabel={`${name} model`} value={v.model} onChange={(m) => setDefaults(id, { model: m })}
                    options={[{ value: "", label: defLabel ? `${name} default (${defLabel})` : `${name} default` }, ...aiModelOptions(id, info, v.model || null)]} />
                  <Select ariaLabel={`${name} effort`} className="bset-eff" value={v.effort} onChange={(e) => setDefaults(id, { effort: e })}
                    options={[{ value: "", label: "Default effort" }, ...aiEfforts(id, info, v.model || def).map((e) => ({ value: e, label: e }))]} />
                </div>
              </Row>
            </div>
          );
        })}
      </Group>

      <TaskTable f={f} list={list} inUse={inUse} />

      <Group title="The board's helpers" foot={<>
        Short answers are names for tickets, Say it simpler, Help me understand and the board's other quick checks. Another
        AI than Claude uses its model above. The front desk and short answers read text from outside, so they run only on
        Claude or Gemini, and on Gemini they can only read (no secret files, no web) and use the board's tools. A huddle
        helper that already started keeps its AI. Changes apply from the next run.
      </>}>
        {HELPER_PICKS.map(({ key, label }) => (
          <Row key={key} label={label}>
            <Select ariaLabel={label} value={f.helperAis[key]} onChange={(p) => f.setHelperAis({ ...f.helperAis, [key]: p })} options={helperOptions(key)} />
          </Row>
        ))}
      </Group>
    </>
  );
}

/** Main ticket and tasks: which AI, model and effort each kind of task uses on this board. The AI column shows once
 *  another AI than Claude is in use. On a phone each row is a block (styles.css). */
function TaskTable({ f, list, inUse }: { f: BoardForm; list: ProviderInfo[] | null; inUse: OtherAi[] }) {
  const withAi = inUse.length > 0;
  const otherNames = orList(inUse.map((id) => AI_NAMES[id]));
  // The AI column's choices: the ticket's, Claude, then every other AI in use, in the server's order.
  const aiColumn: { value: ProviderId | ""; label: string }[] = [
    { value: "", label: "Same as ticket" },
    ...PROVIDERS.filter((id) => id === "claude" || inUse.includes(id as OtherAi)).map((id) => ({ value: id, label: AI_NAMES[id] })),
  ];
  // What a task row on another AI left on "Board's" really uses: that AI's model and effort above, else its own
  // defaults. Named in the row (closed picker), so the row says what runs.
  const rowBoardModel = (id: OtherAi) => f.aiDefaults[id].model || defaultAiModel(providerInfo(list, id));
  const rowBoardEffort = (id: OtherAi, rowModel: string): string | null => f.aiDefaults[id].effort
    || providerInfo(list, id)?.models.find((m) => m.id === (rowModel || rowBoardModel(id)))?.defaultEffort || null;
  return (
    <Group title="Main ticket and tasks"
      action={<HeadAction onClick={f.resetTaskPicks} disabled={f.taskPicksDefault}>Reset to defaults</HeadAction>}
      foot={<>
        A model the main ticket picks for one task still wins. Applies to new tasks.
        {withAi && ` Same as ticket: the main ticket's AI, with these Claude models when that is Claude. The dollar cap doesn't apply to ${otherNames} tasks.`}
      </>}>
      <table className={`bset-tasks${withAi ? " with-ai" : ""}`}>
        <thead><tr><th>Who</th>{withAi && <th>AI</th>}<th>Model</th><th>Effort</th></tr></thead>
        <tbody>
          <tr className="main-row">
            <td className="bset-task-name"><b>Main ticket</b><small>The ticket you talk to</small></td>
            {withAi && <td className="note-only" data-l="AI"><span className="bset-cell-note">Ticket's AI</span></td>}
            <td className="bset-task-model" data-l="Model">
              <Select ariaLabel="Main ticket model" className="roster-select" value={f.mainModel} onChange={f.setMainModel}
                options={[{ value: "", label: "Same as the board's" }, ...modelOptions(f.mainModel)]} />
            </td>
            <td className="note-only" data-l="Effort"><span className="bset-cell-note">Board's</span></td>
          </tr>
          {TASK_ROWS.map((r, i) => {
            const pick = f.taskPicks[i];
            // A row on another AI than Claude: that AI's models and efforts, "Board's" naming what it uses.
            const rowAi = pick.provider && pick.provider !== "claude" ? pick.provider : null;
            const rowInfo = rowAi ? providerInfo(list, rowAi) : null;
            return (
              <tr key={r.label}>
                <td className="bset-task-name"><b>{r.label}</b><small>{r.what}</small></td>
                {withAi && (
                  <td className="bset-task-ai" data-l="AI">
                    <Select ariaLabel={`${r.label} AI`} className="roster-select" value={pick.provider ?? ""}
                      onChange={(v) => f.setTaskAi(i, v)}
                      options={aiColumn.map((o) => ({ ...o, disabled: o.value !== "" && o.value !== pick.provider && !aiUsable(o.value, providerInfo(list, o.value)) }))} />
                  </td>
                )}
                <td className="bset-task-model" data-l="Model">
                  <Select ariaLabel={`${r.label} model`} className="roster-select" value={pick.model}
                    onChange={(v) => f.setTaskPick(i, { model: v })}
                    options={rowAi ? [{ value: "", label: "Board's model", hint: rowBoardModel(rowAi) ? aiModelLabel(rowAi, rowBoardModel(rowAi)!, rowInfo) : undefined }, ...aiModelOptions(rowAi, rowInfo, pick.model || null)] : modelOptions(pick.model)}
                    renderValue={rowAi ? (o) => (o?.value === "" && rowBoardModel(rowAi) ? aiModelLabel(rowAi, rowBoardModel(rowAi)!, rowInfo) : o?.label) : undefined} />
                </td>
                <td className="bset-task-effort" data-l="Effort">
                  <Select ariaLabel={`${r.label} effort`} className="roster-select" value={pick.effort}
                    onChange={(v) => f.setTaskPick(i, { effort: v })}
                    options={rowAi
                      ? [{ value: "", label: "Board's", hint: rowBoardEffort(rowAi, pick.model) ?? undefined }, ...aiEfforts(rowAi, rowInfo, pick.model || rowBoardModel(rowAi)).map((e) => ({ value: e, label: e }))]
                      : EFFORTS.map((e) => ({ value: e, label: e }))}
                    renderValue={rowAi ? (o) => (o?.value === "" ? rowBoardEffort(rowAi, pick.model) ?? o.label : o?.label) : undefined} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Group>
  );
}
