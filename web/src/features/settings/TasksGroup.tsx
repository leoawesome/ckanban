// Board settings and Team → Who does tasks: one tappable line per kind of task with the face of who does it ("Follow the
// ticket" or a teammate) and the model and effort it will run on. While every kind follows the ticket they are one closed row. Tapping a line opens a sheet (Modal.tsx, a bottom
// sheet on a phone) with Who and an effort step (Lower / Teammate's / Higher). What a row means and saves: taskWho.ts.
import { useCallback, useEffect, useId, useState } from "react";
import { botNames } from "../../hooks/botNames";
import { api, subscribe, type Profile } from "../../lib/api";
import type { ProviderInfo } from "../../lib/api/types/providers";
import type { BoardTeammate, BoardTeammates } from "../../lib/api/types/teammates";
import { claudeDefaultEffort, pickerLabel, TASK_ROWS, type ProviderId } from "../../lib/models";
import type { TicketKind } from "../family/family";
import { AI_NAMES, aiEfforts, aiModelLabel, defaultAiModel } from "../../lib/aiModels";
import { providerInfo } from "../../hooks/useProviders";
import { useNow } from "../../hooks/useNow";
import { Modal } from "../../components/Modal";
import { ChevronRightIcon, RefreshIcon } from "../../components/icons";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { cantLine, rests } from "../quickchat/floatingAis";
import { aiUsable, type OtherAi } from "./AiSection";
import { FALLBACK_EFFORT, FOLLOW, followMate, rowCounts, rowStep, rowWho, STEPS, stepEffort, type EffortStep } from "./taskWho";
import { Group, HeadAction } from "./settingsParts";
import type { BoardForm } from "./useBoardForm";

const FACE = 32;

/** The board's teammates; null while they load. `failed`: they couldn't be read. */
export function useBoardTeammates(slug: string) {
  const [state, setState] = useState<{ list: BoardTeammates | null; failed: boolean }>({ list: null, failed: false });
  const load = useCallback(async () => {
    try {
      setState({ list: await api.teammates(slug), failed: false });
    } catch {
      setState({ list: null, failed: true });
    }
  }, [slug]);
  useEffect(() => {
    void load();
    // Removing an AI changes who is on the team, also from another device.
    return subscribe((e) => { if (e.type === "ais.updated") void load(); });
  }, [load]);
  const saveDefault = async (core: string | undefined, local: string | undefined) => {
    if (!state.list) throw new Error("Reload the teammates before saving.");
    const list = await api.setDefaultTeammate(slug, core ?? local ?? "", core ? "core" : local ? "board" : "inherit",
      state.list, core && local !== undefined ? local || null : undefined);
    setState({ list, failed: false });
  };
  return { ...state, load, saveDefault };
}

/** "Resting until 17:00", "Signed out"; null when it can work. */
function cant(m: BoardTeammate, info: ProviderInfo | null, now: number): string | null {
  const line = cantLine({ ...m, signedIn: info?.signedIn ?? null }, now);
  return line && line[0].toUpperCase() + line.slice(1);
}

export function TasksGroup({ f, team, list, defaults }: { defaults?: Partial<Profile>; f: BoardForm; team: ReturnType<typeof useBoardTeammates>; list: ProviderInfo[] | null; inUse: OtherAi[] }) {
  const { list: mates, failed, load } = team;
  const saved = useSavedAvatars();
  const now = useNow();
  const [open, setOpen] = useState<TicketKind | null>(null);
  const infoOf = (ai: ProviderId) => providerInfo(list, ai);
  const handle = botNames(mates);
  const follow = followMate(mates);

  const face = (m: BoardTeammate | null, size: number, following = false) => (
    <span className={`bset-tw-face${following ? " follow" : ""}`} aria-hidden="true">
      {m ? <DeskFace mate={deskMate(m.name, { ai: m.runsOn.ai, saved })} state={rests(m) ? "resting" : "plain"} size={size} still />
        : <span className="bset-tw-blank" />}
      {following && <span className="bset-tw-badge"><RefreshIcon size={12} /></span>}
    </span>
  );

  /** "Claude Opus 5.5 · high": the model and effort `m` runs a task on, its effort moved `step`. */
  const runs = (m: BoardTeammate, step: EffortStep): string => {
    const ai = m.runsOn.ai;
    const info = infoOf(ai);
    const board = ai === "claude" ? { model: f.model, effort: f.effort } : f.aiDefaults[ai as OtherAi];
    const model = m.runsOn.model || board?.model || defaultAiModel(info);
    const modelName = m.runsOn.modelLabel || (model ? (ai === "claude" ? pickerLabel(model) : aiModelLabel(ai, model, info)) : AI_NAMES[ai]);
    const base = m.runsOn.effort || board?.effort || info?.models.find((x) => x.id === model)?.defaultEffort
      || (ai === "claude" ? claudeDefaultEffort(f.claude, model) : null) || FALLBACK_EFFORT;
    const effort = stepEffort(aiEfforts(ai, info, model), base, step);
    return `${modelName} · ${effort}${step < 0 ? " (lower)" : step > 0 ? " (higher)" : ""}`;
  };

  const rowOf = (kind: TicketKind) => f.tasks[kind] ?? defaults?.taskModels?.[kind];
  const name = (m: BoardTeammate) => `@${handle(m.name)}`;
  const followLine = (m: BoardTeammate, step: EffortStep) => `now ${name(m)} for new tickets · ${runs(m, step)}`;
  // One closed row while no kind has a choice of its own. A choice (also an old one that needs repair) shows the list at
  // once, and it stays open when an edit takes the last one away: the user may still be choosing.
  const differs = TASK_ROWS.some(({ kind }) => rowCounts(rowOf(kind)));
  const [unfolded, setUnfolded] = useState(differs);
  useEffect(() => { if (differs) setUnfolded(true); }, [differs]);
  const shown = differs || unfolded;
  const id = useId();

  return (
    <Group title="Who does tasks"
      action={shown && <HeadAction onClick={f.resetTasks} disabled={f.tasksDefault}>{defaults ? "Use all-boards settings" : "Reset tasks"}</HeadAction>}
      foot={shown && <>Want a different model for a kind of task? Add a teammate for it in Team, for example a reviewer on Opus. A task keeps
        who it got when it was made, and waits while that teammate rests.</>}>
      {failed && <div className="bset-tasks-err"><span className="field-error">Couldn't load the teammates.</span><HeadAction onClick={load}>Try again</HeadAction></div>}
      {!differs && (
        <button type="button" className="bset-fold-head bset-tw-fold" aria-expanded={shown} aria-controls={shown ? `${id}-in` : undefined}
          aria-labelledby={`${id}-t`} aria-describedby={`${id}-h`} onClick={() => setUnfolded(!shown)}>
          <span className="bset-row-text">
            <span id={`${id}-t`} className="bset-row-label">All tasks follow the ticket</span>
            <span id={`${id}-h`} className="bset-row-help">{follow ? followLine(follow, 0) : mates ? "Nobody yet" : failed ? "Whoever is at its desk" : "Loading…"}</span>
          </span>
          <ChevronRightIcon size={16} className="icon bset-fold-chev" aria-hidden />
        </button>
      )}
      {shown && <div id={`${id}-in`}>
      <p className="bset-tw-intro">Each task goes to a teammate, on that teammate's own model. Tap a task to change it.</p>
      <ul className="bset-tw-list">
        {TASK_ROWS.map(({ kind, label, what }) => {
          const row = rowOf(kind);
          const w = rowWho(row, mates);
          const step = rowStep(row);
          const m = w.value === FOLLOW ? follow : w.mate;
          const inherited = !!defaults && !f.tasks[kind];
          const title = w.value.startsWith("ai:") ? "Choose a teammate" : w.value === FOLLOW ? "Follow the ticket" : w.mate ? name(w.mate) : `@${handle(w.value)}`;
          const line = w.value.startsWith("ai:") ? "Only an agent was saved." : w.gone ? "No longer on this board. Pick someone else."
            : !m ? (mates ? "Nobody yet" : "Loading…")
            : w.value === FOLLOW ? followLine(m, step) : runs(m, step);
          const note = w.mate && cant(w.mate, infoOf(w.mate.runsOn.ai), now);
          return (
            <li key={kind}>
              <button type="button" className="bset-tw-row" onClick={() => setOpen(kind)} aria-haspopup="dialog"
                aria-label={`${label}: ${title}, ${line}${inherited ? ", same as all boards" : ""}`}>
                <span className="bset-tw-name"><b>{label}</b><small>{inherited ? "Same as all boards" : what}</small></span>
                <span className={`bset-tw-who${w.value === FOLLOW ? "" : " set"}`}>
                  {face(m, FACE, w.value === FOLLOW)}
                  <span className="bset-tw-t"><span className="bset-tw-n">{title}</span><small>{line}</small>
                    {note && <small className="bset-tw-warn">{note}</small>}</span>
                </span>
                <ChevronRightIcon size={16} className="icon bset-tw-chev" aria-hidden />
              </button>
            </li>
          );
        })}
      </ul>
      </div>}
      {open && (() => {
        const { label } = TASK_ROWS.find((r) => r.kind === open)!;
        const row = rowOf(open);
        const w = rowWho(row, mates);
        const step = rowStep(row);
        const own = !!defaults && !!f.tasks[open];
        const picks: { value: string; m: BoardTeammate | null; title: string; hint: string; disabled?: boolean }[] = [
          { value: FOLLOW, m: follow, title: "Follow the ticket", hint: follow ? `Whoever is at the desk, now ${name(follow)} for new tickets` : "Whoever is at the desk" },
          ...(mates?.teammates ?? []).map((m) => ({
            value: m.name, m, title: name(m),
            hint: cant(m, infoOf(m.runsOn.ai), now) ?? runs(m, 0),
            disabled: m.name !== w.value && !aiUsable(m.runsOn.ai, infoOf(m.runsOn.ai)),
          })),
          ...(w.value && !w.mate ? [{ value: w.value, m: null, title: w.value.startsWith("ai:") ? "Choose a teammate" : `@${handle(w.value)}`, hint: w.value.startsWith("ai:") ? "Only an agent was saved." : w.gone ? "No longer on this board" : "Loading…", disabled: true }] : []),
        ];
        return (
          <Modal title={label} onClose={() => setOpen(null)} className="bset-tw-sheet"><div className="bset-tw-body">
            <div className="bset-tw-lab" id="bset-tw-who">Who</div>
            <div className="bset-tw-picks" role="radiogroup" aria-labelledby="bset-tw-who">
              {picks.map((p) => (
                <button key={p.value || "follow"} type="button" role="radio" aria-checked={w.value === p.value} disabled={p.disabled}
                  className={`bset-tw-pick${w.value === p.value ? " on" : ""}`} onClick={() => f.setTaskWho(open, p.value, mates)}>
                  {face(p.m, FACE, p.value === FOLLOW)}
                  <span className="bset-tw-t"><span className="bset-tw-n">{p.title}</span><small>{p.hint}</small></span>
                </button>
              ))}
            </div>
            <div className="bset-tw-lab" id="bset-tw-eff">Effort</div>
            <div className="segmented bset-seg wide bset-tw-steps" role="radiogroup" aria-labelledby="bset-tw-eff">
              {STEPS.map((s) => (
                <button key={s.step} disabled={w.value.startsWith("ai:")} type="button" role="radio" aria-checked={step === s.step} className={step === s.step ? "on" : ""}
                  onClick={() => f.setTaskStep(open, s.step, mates)}>{s.label}</button>
              ))}
            </div>
            <p className="bset-tw-hint">One step below or above the teammate's own effort, so it keeps following the teammate.</p>
            <div className="bset-tw-done">
              {own && <HeadAction onClick={() => f.resetTask(open)}>Same as all boards</HeadAction>}
              <button type="button" className="btn primary" onClick={() => setOpen(null)}>Done</button>
            </div>
          </div></Modal>
        );
      })()}
    </Group>
  );
}
