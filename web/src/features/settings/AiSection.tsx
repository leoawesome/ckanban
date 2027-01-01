// Team → Defaults: who new tickets start with, who does the small jobs, and "Your AIs" (YourAis.tsx). Ultracode and the AI
// of meetings are set per board: BoardAiGroups.tsx, in Board settings.
import { botNames } from "../../hooks/botNames";
import type { Profile } from "../../lib/api";
import type { ProviderInfo } from "../../lib/api/types/providers";
import type { BoardTeammate } from "../../lib/api/types/teammates";
import { PROVIDERS, type ProviderId } from "../../lib/models";
import { aiRemoved, providerInfo, useProviders } from "../../hooks/useProviders";
import { Select } from "../../components/Select";
import { Group, Row } from "./settingsParts";
import type { useBoardTeammates } from "./TasksGroup";
import { jobOff } from "../team/teamPageText";
import { smallJob } from "./WhoRows";
import { rowWho } from "./taskWho";
import type { BoardForm } from "./useBoardForm";
import { YourAis } from "./YourAis";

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

/** "Codex", "Codex or Gemini", "Codex, Gemini or Grok". */
export const orList = (names: string[]): string => names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0] ?? "";

/** Whether tickets can run on this AI now (Claude always: it can't tell before a run). */
export const aiUsable = (id: ProviderId, info: ProviderInfo | null): boolean => id === "claude" || (!!info?.installed && info.signedIn !== false);

/** The other AIs the board shows in "Who does tasks" and the cap's note: each once it is on this computer, or when the
 *  board already uses it (new tickets or a task row). */
export function aisInUse(list: ProviderInfo[] | null, f: Pick<BoardForm, "boardAi" | "tasks">): OtherAi[] {
  return OTHER_AIS.filter((id) => !aiRemoved(list, id)).filter((id) => !!providerInfo(list, id)?.installed || f.boardAi === id || Object.values(f.tasks).some((p) => p?.provider === id));
}

/** The other AIs the settings name: each in use, picked for meetings or small jobs, or with its own model
 *  or effort on this board. */
export function aiCards(list: ProviderInfo[] | null, f: Pick<BoardForm, "boardAi" | "tasks" | "aiDefaults" | "helperAis">): OtherAi[] {
  const inUse = aisInUse(list, f);
  const helpers: ProviderId[] = Object.values(f.helperAis);
  return OTHER_AIS.filter((id) => !aiRemoved(list, id)).filter((id) => inUse.includes(id) || helpers.includes(id) || !!f.aiDefaults[id].model || !!f.aiDefaults[id].effort);
}

export function AiSection({ f, team, core, local, onCore, starter, onStarter, shared, defaults, small: savedJob, sharedSmall, setSmall, slug, mates, openAccounts, onAddTeammate }: {
  slug: string;
  /** Everyone on the team, also on a page that only offers the shared ones. */
  mates: BoardTeammate[] | null;
  /** Scrolls to Claude's row, with its accounts open. */
  openAccounts?: boolean;
  onAddTeammate?: () => void;
  shared: boolean; defaults: Partial<Profile>; small: string; sharedSmall: string | null; setSmall: (s: string) => void;
  core: string; local: string; onCore: (name: string) => void;
  starter?: string | null; onStarter: (name: string) => void;
  f: BoardForm; team: ReturnType<typeof useBoardTeammates>;
}) {
  const list = useProviders();
  const small = smallJob(team.list);
  // Saved under a teammate's older name: the teammate it means now, as in "Who does tasks".
  const job = rowWho({ teammate: savedJob, model: "", effort: "" }, team.list).value;
  // Everyone who could be asked, as in Team's picker: one who can't do it is shown with the reason (and stays when saved).
  const smallMates = team.list?.teammates.filter(m => !shared || m.shared) ?? [];
  const smallOff = (m: (typeof smallMates)[number]) => jobOff(m, { kind: "small", scope: shared ? "global" : "board" });
  const savedMate = smallMates.find(m => m.name === job);
  const savedOff = savedMate && smallOff(savedMate);
  const handle = botNames(team.list);
  const inherit = (value: string | null | undefined, fallback: string) => shared ? fallback : `Same as all boards (${value || fallback})`;
  const eligible = team.list?.teammates.filter(m => m.eligibleDefault !== false) ?? [];
  const canInherit = eligible.some(m => m.name === core && m.shared);
  const defaultChoices = (shared: boolean) => eligible.filter(m => !shared || m.shared)
    .map(m => ({ value: m.name, label: `@${handle(m.name)}`, hint: m.why || m.runsOn.aiName }));
  return (
    <>
      {team.list && <Group title="New tickets">
        <Row label="Default teammate" help="Existing tickets keep their teammates.">
          <Select ariaLabel="Default teammate" value={shared ? core : local} onChange={shared ? onCore : onStarter}
            renderValue={option => option?.label ?? `@${handle(shared ? core : local)} (unavailable)`}
            options={[
              ...(!shared && core ? [{ value: "", label: `Same as all boards (@${handle(core)})`, disabled: !canInherit }] :
                !starter ? [{ value: "", label: "Choose a teammate" }] : []),
              ...defaultChoices(shared),
            ]} />
        </Row>
        <Row label="Small jobs" help={(!shared && small?.off) || savedOff || "Summaries and quick checks."}>
          <Select ariaLabel="Small jobs" value={job} onChange={v => { if (v !== job) setSmall(v); }}
            renderValue={option => option?.label ?? `@${handle(job)} (unavailable)`}
            options={[{ value: "", label: inherit(sharedSmall && `@${handle(sharedSmall)}`, "Default teammate") },
              ...smallMates.map(m => ({ value: m.name, label: `@${handle(m.name)}`, hint: smallOff(m) ?? m.runsOn.aiName, disabled: !!smallOff(m) }))]} />
        </Row>
      </Group>}
      {!shared && team.list?.defaultProblem && <p role="status">{team.list.defaultProblem}</p>}

      <YourAis slug={slug} f={f} named={aiCards(list, f)} shared={shared} defaults={defaults} mates={mates} openAccounts={openAccounts} onAddTeammate={onAddTeammate} />
    </>
  );
}
