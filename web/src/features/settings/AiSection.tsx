// Board settings → AI and models: who new tickets start with (an AI, while the board has no default teammate), one card per AI (sign-in, plan usage, the model and
// effort its tickets use when they don't pick their own; Claude's card also lists the Claude accounts, read only, and
// Ultracode), then who does tasks (TasksGroup.tsx). Every list here comes from PROVIDERS and the server's entries
// (GET /api/providers): a later AI needs no change.
import { useId, useState } from "react";
import { api } from "../../lib/api";
import type { ProviderInfo } from "../../lib/api/types/providers";
import { EFFORTS, MODELS, modelOptions, PROVIDERS, type ProviderId } from "../../lib/models";
import { AI_NAMES, aiEfforts, aiModelOptions, defaultAiModel } from "../../lib/aiModels";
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
import { TasksGroup, type useBoardTeammates } from "./TasksGroup";
import { SmallJobsRow, smallJob, type OpenTeam } from "./WhoRows";
import type { BoardForm } from "./useBoardForm";

/** Every AI but Claude, in the server's order: the ones with their own board model and effort. */
export type OtherAi = Exclude<ProviderId, "claude">;
export const OTHER_AIS = PROVIDERS.filter((p): p is OtherAi => p !== "claude");
/** The board's model and effort per other AI ("" = that AI's own default). */
export type AiDefaults = Record<OtherAi, { model: string; effort: string }>;

/** Which AI runs the board's own helpers (each null on the server for Claude). */
export type HelperAis = { huddleProvider: ProviderId; helperProvider: ProviderId };
export type HelperKey = keyof HelperAis;
/** The board's other AI picks: for teammates in a meeting that have no AI of their own, and for the small jobs while
 *  no teammate does them (a board without a default teammate). */
export const HELPER_PICKS: HelperKey[] = ["huddleProvider", "helperProvider"];
const MEETING_LABEL = "In meetings, teammates without their own AI use";
const SMALL_LABEL = "Small jobs use";
/** AIs small jobs can't run on (the server refuses them): they read outside text, and Codex
 *  runs shell commands with the network on even when read only, Grok without asking. */
export const NO_OUTSIDE_TEXT: ProviderId[] = ["codex", "grok"];
const READS_OUTSIDE_TEXT: HelperKey[] = ["helperProvider"];

/** "Codex", "Codex or Gemini", "Codex, Gemini or Grok". */
export const orList = (names: string[]): string => names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0] ?? "";

/** Whether tickets can run on this AI now (Claude always: it can't tell before a run). */
export const aiUsable = (id: ProviderId, info: ProviderInfo | null): boolean => id === "claude" || (!!info?.installed && info.signedIn !== false);

/** The other AIs the board shows in "Who does tasks" and the cap's note: each once it is on this computer, or when the
 *  board already uses it (new tickets or a task row). */
export function aisInUse(list: ProviderInfo[] | null, f: Pick<BoardForm, "boardAi" | "tasks">): OtherAi[] {
  return OTHER_AIS.filter((id) => !!providerInfo(list, id)?.installed || f.boardAi === id || Object.values(f.tasks).some((p) => p?.provider === id));
}

/** The other AIs with a card in "Your AIs": each in use, picked for meetings or small jobs, or with its own model
 *  or effort on this board. */
export function aiCards(list: ProviderInfo[] | null, f: Pick<BoardForm, "boardAi" | "tasks" | "aiDefaults" | "helperAis">): OtherAi[] {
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

export function AiSection({ f, team, core, local, onCore, starter, onStarter, onManageAccounts, onOpenTeam }: {
  core: string; local: string; onCore: (name: string) => void;
  starter?: string | null; onStarter: (name: string) => void;
  f: BoardForm; team: ReturnType<typeof useBoardTeammates>; onManageAccounts: () => void;
  /** Close the window and open this teammate in Team. */
  onOpenTeam?: OpenTeam;
}) {
  const small = smallJob(team.list);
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
      {!!team.list?.teammates.length && (
        <>
          <Group title="All boards" foot={<>New tickets and Ask use this teammate unless a board has its own default.<br />
            Ask remembers your last pick until you change the core agent.
            {!team.list.coreAgent && <><br />Your first choice replaces existing board defaults for new work.</>}</>}>
            <Row label="Core agent">
              <Select ariaLabel="Core agent" value={core} onChange={onCore}
                options={[
                  ...(!team.list.coreAgent ? [{ value: "", label: "Choose a teammate" }] : []),
                  ...team.list.teammates.filter((m) => m.shared).map((m) => ({ value: m.name, label: `@${m.name}`, hint: m.why || m.runsOn.aiName })),
                ]} />
            </Row>
          </Group>
          <Group title="This board only" foot={<>Existing tickets keep their teammates.
            {starter && <div aria-live="polite">{f.name} will use @{starter}.</div>}</>}>
            <Row label="Default teammate">
              <Select ariaLabel="Default teammate" value={local} onChange={onStarter}
                options={[
                  ...(core ? [{ value: "", label: `Use core agent (@${core})` }] : !team.list.default ? [{ value: "", label: "Use the board AI" }] : []),
                  ...team.list.teammates.map((m) => ({ value: m.name, label: `@${m.name}`, hint: m.why || m.runsOn.aiName })),
                ]} />
            </Row>
          </Group>
        </>
      )}
      {!starter && (team.list || team.failed) && (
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
      )}

      <Group title="Your AIs" plain foot="Used by teammates on that AI that have no model of their own. Changes apply from the next run."
        action={<HeadAction onClick={check} disabled={checking} icon={<RefreshIcon size={12} aria-hidden />}>{checking ? "Checking…" : "Check again"}</HeadAction>}>
        {checkErr && <span className="field-error bset-check-err">{checkErr}</span>}
        <div className={`bset-ai-card${boardAi === "claude" ? " def" : ""}`}>
          <AiHead id="claude" info={claudeInfo} isDefault={!starter && boardAi === "claude"} usage={!accounts} />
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
            help="Extra agents on every big task: more thorough, uses much more of your plan." />
        </div>
        {cards.map((id) => {
          const info = providerInfo(list, id);
          const name = AI_NAMES[id];
          const v = aiDefaults[id];
          const def = defaultAiModel(info);
          const defLabel = info?.models.find((m) => m.id === def)?.label ?? def;
          return (
            <div key={id} className={`bset-ai-card${boardAi === id ? " def" : ""}`}>
              <AiHead id={id} info={info} isDefault={!starter && boardAi === id} />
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

      <TasksGroup f={f} team={team} list={list} inUse={inUse} />

      <Group title="Meetings and small jobs" foot={<>
        A teammate with an AI of its own keeps it. One that already started keeps the AI it has. Changes apply from the next run.
        {!small && ` Small jobs read text from outside, so they run only on Claude or Gemini, and on Gemini they can only read (no secret files, no web) and use the board's tools.`}
      </>}>
        <Row label={MEETING_LABEL} help="If that AI can't work, the first one that can takes its place.">
          <Select ariaLabel={MEETING_LABEL} value={f.helperAis.huddleProvider} onChange={(p) => f.setHelperAis({ ...f.helperAis, huddleProvider: p })} options={helperOptions("huddleProvider")} />
        </Row>
        {small ? <SmallJobsRow job={small} onOpenTeam={onOpenTeam} fallback={team.list?.default ?? null} /> : (team.list || team.failed) && (
          <Row label={SMALL_LABEL}>
            <Select ariaLabel={SMALL_LABEL} value={f.helperAis.helperProvider} onChange={(p) => f.setHelperAis({ ...f.helperAis, helperProvider: p })} options={helperOptions("helperProvider")} />
          </Row>
        )}
      </Group>
    </>
  );
}
