// Board settings → AI and models: the rows that name a teammate instead of picking an AI. Who new tickets start with and
// who does the small jobs are picked in Team, so Settings only says who it is and opens it there.
import type { BoardTeammate, BoardTeammates } from "../../lib/api/types/teammates";
import { AI_NAMES } from "../../lib/aiModels";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { HeadAction, Row } from "./settingsParts";
import type { TeamLine } from "./boardSettingsText";

export type OpenTeam = (name: string) => void;

/** Board settings' one row about its teammates: who new tickets start with, and what this board sets itself. */
export function TeamRow({ line, mate, problem, onChange }: { line: TeamLine; mate: BoardTeammate | null; problem?: string | null; onChange?: () => void }) {
  const saved = useSavedAvatars();
  return (
    <Row help={(line.also || problem) && <>{line.also}{problem && <span className="bset-why">{problem}</span>}</>}
      label={<span className="bset-mate">{mate && <DeskFace mate={deskMate(mate.name, { ai: mate.runsOn.ai, saved })} size={36} still />}
        <span className="bset-mate-t"><b>Teammates and models</b><small>{line.who}</small></span></span>}>
      {onChange && <button type="button" className="btn" onClick={onChange}>Change in Team</button>}
    </Row>
  );
}

/** A teammate's face, name and what it runs on, with "Change in Team". */
export function MateRow({ mate, label, help, onOpenTeam }: { mate: BoardTeammate; label?: string; help?: string; onOpenTeam?: OpenTeam }) {
  const saved = useSavedAvatars();
  const r = mate.runsOn;
  const on = [...new Set([AI_NAMES[r.ai] ?? r.aiName, r.modelLabel])].filter(Boolean).join(" · ");
  return (
    <Row label={<span className="bset-mate"><DeskFace mate={deskMate(mate.name, { ai: r.ai, saved })} size={36} still />
      <span className="bset-mate-t"><b>{label ? `${label}: @${mate.handle ?? mate.name}` : `@${mate.handle ?? mate.name}`}</b><small>{on}</small></span></span>} help={help}>
      {onOpenTeam && <HeadAction onClick={() => onOpenTeam(mate.name)}>Change in Team</HeadAction>}
    </Row>
  );
}

const SMALL_HELP = "Names for tickets, simpler words, explanations and other quick checks.";

/** Who does the board's small jobs; null when the older setting still decides (no default teammate and nobody picked). */
export function smallJob(list: BoardTeammates | null): { mate: BoardTeammate | null; off: string | null } | null {
  const job = list?.jobs?.find((j) => j.kind === "small");
  const mate = list?.teammates.find((m) => m.name === job?.who) ?? null;
  return job && (mate || list?.default) ? { mate, off: job.off } : null;
}

export function SmallJobsRow({ job, onOpenTeam, fallback }: { job: NonNullable<ReturnType<typeof smallJob>>; onOpenTeam?: OpenTeam; fallback: string | null }) {
  if (job.mate) return <MateRow mate={job.mate} label="Small jobs" help={job.off ?? SMALL_HELP} onOpenTeam={onOpenTeam} />;
  return (
    <Row label="Small jobs: nobody" help={job.off ?? SMALL_HELP}>
      {onOpenTeam && fallback && <HeadAction onClick={() => onOpenTeam(fallback)}>Change in Team</HeadAction>}
    </Row>
  );
}
