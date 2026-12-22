import { botNames } from "../../hooks/botNames";
// Board settings → AI and models. Each card shows sign-in, usage and the default model and effort.
// Claude also has Ultracode.
import { useState } from "react";
import { api, type Profile } from "../../lib/api";
import type { ProviderInfo } from "../../lib/api/types/providers";
import { EFFORTS, modelOptions, PROVIDERS, type ProviderId } from "../../lib/models";
import { AI_NAMES, boardAiModel, boardAiEffort, aiEfforts, aiModelOptions, defaultAiModel } from "../../lib/aiModels";
import { useAiTools } from "../../hooks/useAiTools";
import { timeAgo } from "../../lib/time";
import { AiVersion } from "./AiVersion";
import { providerInfo, setProviders, useProviders, useWantUsage } from "../../hooks/useProviders";
import { Select } from "../../components/Select";
import { RefreshIcon } from "../../components/icons";
import { hostKind } from "../../lib/host";
import { aiState, aiWindows, planName, usageLine, usageWarning } from "./aiSettingsText";
import { usageTone } from "../usage/usage";
import { Group, HeadAction, Row, SwitchRow } from "./settingsParts";
import type { useBoardTeammates } from "./TasksGroup";
import { jobOff } from "../team/teamPageText";
import { smallJob } from "./WhoRows";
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
/** AIs small jobs can't run on (the server's `outside_refusal`): they read outside text, and Gemini always keeps a tool. */
const NO_OUTSIDE_TEXT: ProviderId[] = ["gemini"];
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

/** A card's head: name, sign-in badge, plan, the "New tickets" tag and the usage. */
function AiHead({ id, info, isDefault }: { id: ProviderId; info: ProviderInfo | null; isDefault: boolean }) {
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
        {!!info?.newModels?.length && <span className="badge bset-ai-new">New: {info.newModels.join(", ")}</span>}
        <AiUsage info={info} />
      </div>
      {warning && <span className="ai-warn bset-ai-line">{warning}</span>}
      {state.hint && <span className="bset-ai-line muted">{state.hint}</span>}
    </div>
  );
}

export function AiSection({ f, team, core, local, onCore, starter, onStarter, shared, defaults, small: job, sharedSmall, setSmall, embedded }: {
  shared: boolean; defaults: Partial<Profile>; small: string; sharedSmall: string | null; setSmall: (s: string) => void; embedded: boolean;
  core: string; local: string; onCore: (name: string) => void;
  starter?: string | null; onStarter: (name: string) => void;
  f: BoardForm; team: ReturnType<typeof useBoardTeammates>;

}) {
  const small = smallJob(team.list);
  const list = useProviders();
  const tools = useAiTools();
  const checkedAt = tools?.map((t) => t.checkedAt ?? "").sort().at(-1);
  useWantUsage();
  const mac = hostKind() === "mac";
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
  // Everyone who could be asked, as in Team's picker: one who can't do it is shown with the reason (and stays when saved).
  const smallMates = team.list?.teammates.filter(m => !shared || m.shared) ?? [];
  const smallOff = (m: (typeof smallMates)[number]) => jobOff(m, { kind: "small", scope: shared ? "global" : "board" });
  const savedMate = smallMates.find(m => m.name === job);
  const savedOff = savedMate && smallOff(savedMate);
  const handle = botNames(team.list);
  const cards = OTHER_AIS;
  const inherit = (value: string | null | undefined, fallback: string) => shared ? fallback : `Same as all boards (${value || fallback})`;
  const eligible = team.list?.teammates.filter(m => m.eligibleDefault !== false) ?? [];
  const canInherit = eligible.some(m => m.name === core && m.shared);
  const defaultChoices = (shared: boolean) => eligible.filter(m => !shared || m.shared)
    .map(m => ({ value: m.name, label: `@${handle(m.name)}`, hint: m.why || m.runsOn.aiName }));
  // The board's default AI: Claude, then every AI on this computer (and the board's own pick, even when it isn't).
  const choices = PROVIDERS.filter((p) => p === "claude" || p === "codex" || !!providerInfo(list, p)?.installed || p === boardAi);
  const setDefaults = (id: OtherAi, patch: Partial<{ model: string; effort: string }>) => f.setAiDefaults({ ...aiDefaults, [id]: { ...aiDefaults[id], ...patch } });
  const claudeInfo = providerInfo(list, "claude");
  // A helper pick lists the same AIs (and its own pick); an AI that can't run now is shown but can't be picked.
  const helperOptions = (key: HelperKey) => PROVIDERS.filter((p) => choices.includes(p) || p === f.helperAis[key]).map((p) => {
    const info = providerInfo(list, p);
    const usable = aiUsable(p, info);
    const blocked = READS_OUTSIDE_TEXT.includes(key) && NO_OUTSIDE_TEXT.includes(p);
    const hint = blocked ? "Can't do this job: Gemini can't turn all its tools off" : usable ? undefined : aiState(info, AI_NAMES[p], mac).label;
    return { value: p, label: info?.name ?? AI_NAMES[p], disabled: (blocked || !usable) && p !== f.helperAis[key], hint };
  });

  return (
    <>
      {team.list && <Group title="New tickets" foot="Existing tickets keep their teammates. Small jobs include summaries and quick checks.">
        <Row label="Default teammate" help={starter ? `New tickets start with @${handle(starter)}.` : undefined}>
          <Select ariaLabel="Default teammate" value={shared ? core : local} onChange={shared ? onCore : onStarter}
            renderValue={option => option?.label ?? `@${handle(shared ? core : local)} (unavailable)`}
            options={[
              ...(!shared && core ? [{ value: "", label: `Same as all boards (@${handle(core)})`, disabled: !canInherit }] :
                !starter ? [{ value: "", label: "Choose a teammate" }] : []),
              ...defaultChoices(shared),
            ]} />
        </Row>
        <Row label="Small jobs" help={(!shared && small?.off) || savedOff || undefined}>
          <Select ariaLabel="Small jobs" value={job} onChange={setSmall}
            renderValue={option => option?.label ?? `@${handle(job)} (unavailable)`}
            options={[{ value: "", label: inherit(sharedSmall && `@${handle(sharedSmall)}`, "Default teammate") },
              ...smallMates.map(m => ({ value: m.name, label: `@${handle(m.name)}`, hint: smallOff(m) ?? m.runsOn.aiName, disabled: !!smallOff(m) }))]} />
        </Row>
      </Group>}
      {!shared && team.list?.defaultProblem && <p role="status">{team.list.defaultProblem}</p>}

      <Group title="Your AIs" plain foot="Used by teammates on that AI that have no model of their own. Changes apply from the next run."
        action={<HeadAction onClick={check} disabled={checking} icon={<RefreshIcon size={12} aria-hidden />}>{checking ? "Checking…" : "Check again"}</HeadAction>}>
        {checkedAt && <p className="bset-ai-checked">Checked {timeAgo(checkedAt)}</p>}
        {checkErr && <span className="field-error bset-check-err">{checkErr}</span>}
        <div className={`bset-ai-card${boardAi === "claude" ? " def" : ""}`}>
          <AiHead id="claude" info={claudeInfo} isDefault={false} />
          <AiVersion tool={tools?.find((t) => t.id === "claude")} />
          <Row label="Model and effort">
            <div className="bset-pair">
              <Select ariaLabel="Claude model" value={f.model} onChange={f.setModel}
                options={[
                  { value: "", label: inherit(defaults.model, f.claudeModel || "Claude default"), hint: "follows ~/.claude/settings.json" },
                  ...modelOptions(f.model || null),
                ]} />
              <Select ariaLabel="Claude effort" className="bset-eff" value={f.effort} onChange={f.setEffort}
                options={[{ value: "", label: inherit(defaults.effort, "Default effort") }, ...EFFORTS.map((e) => ({ value: e, label: e }))]} />
            </div>
          </Row>
          {!embedded && <SwitchRow label={<>Ultracode <span className="badge stopped">Claude only</span></>} checked={f.ultracode} onChange={f.setUltracode}
            help="Extra agents on every big task: more thorough, uses much more of your plan." />}
        </div>
        {cards.map((id) => {
          const info = providerInfo(list, id);
          const name = AI_NAMES[id];
          const v = aiDefaults[id];
          const def = defaultAiModel(info);
          const defLabel = info?.models.find((m) => m.id === def)?.label ?? def;
          return (
            <div key={id} className={`bset-ai-card${boardAi === id ? " def" : ""}`}>
              <AiHead id={id} info={info} isDefault={false} />
              <AiVersion tool={tools?.find((t) => t.id === id)} />
              <Row label="Model and effort">
                <div className="bset-pair">
                  <Select ariaLabel={`${name} model`} value={v.model} onChange={(m) => setDefaults(id, { model: m })}
                    options={[{ value: "", label: inherit(boardAiModel(defaults, id), defLabel || `${name} default`) }, ...aiModelOptions(id, info, v.model || null)]} />
                  <Select ariaLabel={`${name} effort`} className="bset-eff" value={v.effort} onChange={(e) => setDefaults(id, { effort: e })}
                    options={[{ value: "", label: inherit(boardAiEffort(defaults, id), "Default effort") }, ...aiEfforts(id, info, v.model || (!shared && boardAiModel(defaults, id)) || def).map((e) => ({ value: e, label: e }))]} />
                </div>
              </Row>
            </div>
          );
        })}
      </Group>

      {!embedded && <Group title="Meetings" foot={<>
        A teammate with an AI of its own keeps it. One that already started keeps the AI it has. Changes apply from the next run.
        {!small && ` Choose a teammate for Small jobs in Team Defaults.`}
      </>}>
        <Row label={MEETING_LABEL} help="If that AI can't work, the first one that can takes its place.">
          <Select ariaLabel={MEETING_LABEL} value={f.helperAis.huddleProvider} onChange={(p) => f.setHelperAis({ ...f.helperAis, huddleProvider: p })} options={helperOptions("huddleProvider")} />
        </Row>
        {!small && team.list && !("legacyOwners" in team.list) && (
          <Row label="Backup AI for small jobs">
            <Select ariaLabel={SMALL_LABEL} value={f.helperAis.helperProvider} onChange={(p) => f.setHelperAis({ ...f.helperAis, helperProvider: p })} options={helperOptions("helperProvider")} />
          </Row>
        )}
      </Group>}
    </>
  );
}
