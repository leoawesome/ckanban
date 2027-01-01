// Board settings → Checks and limits: the AI settings only a board has, so Team → Defaults doesn't list them: Ultracode, and
// the AI that meetings (and the small jobs, while no teammate does them) use.
import { hostKind } from "../../lib/host";
import { AI_NAMES } from "../../lib/aiModels";
import { PROVIDERS, type ProviderId } from "../../lib/models";
import { noListYet, offeredAis, providerInfo, reloadProviders, useProviders } from "../../hooks/useProviders";
import { Select } from "../../components/Select";
import { RefreshIcon } from "../../components/icons";
import { aiUsable, type HelperKey } from "./AiSection";
import { aiState } from "./aiSettingsText";
import { smallJob } from "./WhoRows";
import type { BoardTeammates } from "../../lib/api/types/teammates";
import { Group, HeadAction, Row, SwitchRow } from "./settingsParts";
import type { BoardForm } from "./useBoardForm";

const MEETING_LABEL = "In meetings, teammates without their own AI use";
const SMALL_LABEL = "Small jobs use";
/** AIs small jobs can't run on (the server's `outside_refusal`): they read outside text, and Gemini always keeps a tool. */
const NO_OUTSIDE_TEXT: ProviderId[] = ["gemini"];
const READS_OUTSIDE_TEXT: HelperKey[] = ["helperProvider"];

/** Nobody on this (older) board does the small jobs, so an AI is picked for them here. */
export const backupAi = (mates: BoardTeammates | null): boolean => !!mates && !smallJob(mates) && !("legacyOwners" in mates);

export function BoardAiGroups({ f, mates }: { f: BoardForm; mates: BoardTeammates | null }) {
  const list = useProviders();
  const noList = noListYet(list);
  // Claude, then every AI on this computer (and the board's own pick, even when it isn't).
  const choices = offeredAis(list).filter((p) => p === "claude" || p === "codex" || !!providerInfo(list, p)?.installed || p === f.boardAi);
  // A pick lists the same AIs (and its own pick); an AI that can't run now is shown but can't be picked.
  const options = (key: HelperKey) => PROVIDERS.filter((p) => choices.includes(p) || p === f.helperAis[key]).map((p) => {
    const info = providerInfo(list, p);
    const usable = aiUsable(p, info);
    const blocked = READS_OUTSIDE_TEXT.includes(key) && NO_OUTSIDE_TEXT.includes(p);
    const hint = blocked ? "Can't do this job: Gemini can't turn all its tools off" : usable ? undefined : aiState(info, AI_NAMES[p], hostKind() === "mac", noList).label;
    return { value: p, label: info?.name ?? AI_NAMES[p], disabled: (blocked || !usable) && p !== f.helperAis[key], hint };
  });
  return (
    <>
      <Group title="Extra agents">
        <SwitchRow label={<>Ultracode <span className="badge stopped">Claude only</span></>} checked={f.ultracode} onChange={f.setUltracode}
          help="Extra agents on every big task: more thorough, uses much more of your plan." />
      </Group>
      <Group title="Meetings" action={noList === "failed" && <HeadAction onClick={reloadProviders} icon={<RefreshIcon size={12} aria-hidden />}>Check again</HeadAction>} foot={<>
        A teammate with an AI of its own keeps it. One that already started keeps the AI it has. Changes apply from the next run.
        {!smallJob(mates) && ` Choose a teammate for Small jobs in Team Defaults.`}
      </>}>
        <Row label={MEETING_LABEL} help={noList === "failed" ? "Couldn't check which AIs can work here." : "If that AI can't work, the first one that can takes its place."}>
          <Select ariaLabel={MEETING_LABEL} value={f.helperAis.huddleProvider} onChange={(p) => f.setHelperAis({ ...f.helperAis, huddleProvider: p })} options={options("huddleProvider")} />
        </Row>
        {backupAi(mates) && (
          <Row label="Backup AI for small jobs">
            <Select ariaLabel={SMALL_LABEL} value={f.helperAis.helperProvider} onChange={(p) => f.setHelperAis({ ...f.helperAis, helperProvider: p })} options={options("helperProvider")} />
          </Row>
        )}
      </Group>
    </>
  );
}
