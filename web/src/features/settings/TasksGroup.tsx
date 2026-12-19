import { botNames } from "../../hooks/botNames";
// Board settings → Who does tasks: the main ticket's model, then one row per kind of task with who does
// it (a copy of whoever is at the desk, or a teammate), its model and its effort. On a phone each row is a block
// (styles.css .bset-tasks). What a row means and saves: taskWho.ts.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, type Profile } from "../../lib/api";
import type { ProviderInfo } from "../../lib/api/types/providers";
import type { BoardTeammate, BoardTeammates } from "../../lib/api/types/teammates";
import { EFFORTS, modelOptions, pickerLabel, PROVIDERS, TASK_ROWS, type ProviderId } from "../../lib/models";
import { AI_NAMES, aiEfforts, aiModelLabel, aiModelOptions, defaultAiModel } from "../../lib/aiModels";
import { providerInfo } from "../../hooks/useProviders";
import { useNow } from "../../hooks/useNow";
import { Select, type SelectOption } from "../../components/Select";
import { CopyIcon, TeamIcon } from "../../components/icons";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { cantLine, rests } from "../quickchat/floatingAis";
import { aiUsable, orList, type OtherAi } from "./AiSection";
import { COPY, loneAis, ownModelKind, rowPick, rowWho, usualMate, usualPick, type TaskWho } from "./taskWho";
import { Group, HeadAction } from "./settingsParts";
import type { BoardForm } from "./useBoardForm";

const FACE = 24;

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
  useEffect(() => { void load(); }, [load]);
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

export function TasksGroup({ f, team, list, inUse, defaults }: { defaults?: Partial<Profile>; f: BoardForm; team: ReturnType<typeof useBoardTeammates>; list: ProviderInfo[] | null; inUse: OtherAi[] }) {
  const { list: mates, failed, load } = team;
  const saved = useSavedAvatars();
  const now = useNow();
  const infoOf = (ai: ProviderId) => providerInfo(list, ai);
  const ais = PROVIDERS.filter((id) => id === "claude" || inUse.includes(id as OtherAi));
  const others = orList(inUse.map((id) => AI_NAMES[id]));
  const copyMate = usualMate(mates, f.boardAi);

  const face = (handle: string, ai: ProviderId | null, resting = false) =>
    <DeskFace mate={deskMate(handle, { ai, saved })} state={resting ? "resting" : "plain"} size={FACE} still />;
  const who = (icon: ReactNode, name: string) => <span className="bset-who">{icon}<span className="bset-who-n">{name}</span></span>;

  const handle = botNames(mates);
  const options = (w: TaskWho, review: boolean): SelectOption<string>[] => [
    review
      ? { value: COPY, label: who(<span className="bset-who-any" aria-hidden="true"><TeamIcon size={14} /></span>, "Another teammate than the builder"), hint: "A reviewer first. If nobody else can work: a copy of whoever is at the desk" }
      : { value: COPY, label: who(<span className="bset-who-any" aria-hidden="true"><CopyIcon size={14} /></span>, "A copy of whoever is at the desk") },
    ...(mates?.teammates ?? []).map((m, i) => {
      const info = infoOf(m.runsOn.ai);
      // Its plain name only where it says more than the handle ("Momo"), its AI only where that isn't the handle.
      const plain = m.label.toLowerCase().replace(/[^a-z0-9]+/g, "-") === handle(m.name) ? "" : m.label;
      const runs = m.aiOf === m.name ? "" : `${plain ? "runs" : "Runs"} on ${m.runsOn.aiName}`;
      const hint = cant(m, info, now) ?? ([plain, runs].filter(Boolean).join(" · ") || undefined);
      return {
        value: m.name, label: who(face(m.name, m.runsOn.ai, rests(m)), `@${handle(m.name)}`), hint,
        disabled: m.name !== w.value && !aiUsable(m.runsOn.ai, info), dividerBefore: i === 0,
      };
    }),
    ...loneAis(ais, w, mates).filter(o => o.value === w.value).map(({ value, ai }) => ({ value, label: who(face(ai, ai), AI_NAMES[ai]), disabled: true })),
    // Saved, but the list doesn't have it: still loading, or deleted since.
    ...(w.value && !w.mate && !w.value.startsWith("ai:") ? [{ value: w.value, label: who(face(w.value, w.ai), `@${handle(w.value)}`), disabled: true, hint: w.gone ? "No longer on this board" : undefined }] : []),
  ];

  return (
    <Group title="Who does tasks"
      action={<HeadAction onClick={f.resetTasks} disabled={f.tasksDefault}>{defaults ? "Use Team for all tasks" : "Reset tasks"}</HeadAction>}
      foot={<>
        A task gets a copy of its teammate when it is made, so later changes leave it alone. It waits while its teammate
        rests. What the main ticket picks for one task still wins.
        {inUse.length > 0 && ` On rows that copy whoever is at the desk, the models are for Claude: another AI uses its model from AI and models. The dollar cap doesn't apply to ${others} tasks.`}
      </>}>
      {failed && <div className="bset-tasks-err"><span className="field-error">Couldn't load the teammates.</span><HeadAction onClick={load}>Try again</HeadAction></div>}
      <table className="bset-tasks">
        <thead><tr><th>Task</th><th>Who</th><th>Model</th><th>Effort</th></tr></thead>
        <tbody>
          <tr className="main-row">
            <td className="bset-task-name"><b>Main ticket</b><small>The ticket you talk to</small></td>
            <td className="note-only"><span className="bset-cell-note">Whoever is at the desk</span></td>
            <td className="bset-task-model" data-l="Model">
              <Select ariaLabel="Main ticket model" className="roster-select" value={f.mainModel} onChange={f.setMainModel}
                options={[{ value: "", label: defaults?.mainModel ? `Team default (${defaults.mainModel})` : "Use provider model" }, ...modelOptions(f.mainModel)]} />
            </td>
            <td className="note-only"><span className="bset-cell-note">Board's</span></td>
          </tr>
          {TASK_ROWS.map(({ kind, label, what }) => {
            const row = f.tasks[kind] ?? defaults?.taskModels?.[kind];
            const w = rowWho(row, mates);
            const pick = rowPick(row, w);
            const review = kind === "review";
            // What an open model or effort comes to: this row's teammate, else whoever new tickets start with.
            const mate = w.value === COPY ? copyMate : w.mate;
            const ai = w.ai ?? copyMate?.runsOn.ai ?? f.boardAi;
            const info = infoOf(ai);
            const usual = usualPick(kind, ai, mate, ai === "claude" ? null : f.aiDefaults[ai as OtherAi]);
            const model = usual.model ?? defaultAiModel(info);
            const effort = usual.effort ?? info?.models.find((m) => m.id === (pick.model || model))?.defaultEffort ?? null;
            const modelName = model && (ai === "claude" ? pickerLabel(model) : aiModelLabel(ai, model, info));
            // A copy's model depends on who is at the desk, a review's on who can do it: no promise in the closed box.
            const open = w.value === COPY && (ownModelKind(kind) || review) ? (review ? "Usual" : "Its own") : null;
            const forWho = open && AI_NAMES[ai];
            const listAi = w.ai ?? "claude";
            const note = w.gone ? "Unavailable. Choose a bot for new tasks." : w.mate ? cant(w.mate, infoOf(w.mate.runsOn.ai), now) : null;
            return (
              <tr key={kind}>
                <td className="bset-task-name"><b>{label}</b><small>{what}</small>
                  {defaults && (f.tasks[kind] ? <HeadAction onClick={() => f.resetTask(kind)}>Use Team default</HeadAction> : <small>Team default</small>)}</td>
                <td className="bset-task-who">
                  <Select ariaLabel={`Who does: ${label}`} className="roster-select" menuClassName="bset-who-menu" value={w.value} onChange={(v) => f.setTaskWho(kind, v, mates)}
                    options={options(w, review)}
                    renderValue={(o) => <>{o?.label}{note && <small className="bset-who-note">{note}</small>}</>} />
                </td>
                <td className="bset-task-model" data-l="Model">
                  <Select ariaLabel={`${label} model`} className="roster-select" value={pick.model} onChange={(v) => f.setTaskPick(kind, { model: v }, mates)}
                    options={[{ value: "", label: open ?? "Usual", hint: modelName ? (forWho ? `${forWho}: ${modelName}` : modelName) : undefined }, ...aiModelOptions(listAi, infoOf(listAi), pick.model || null)]}
                    renderValue={(o) => (o?.value === "" ? open ?? modelName ?? o.label : o?.label)} />
                </td>
                <td className="bset-task-effort" data-l="Effort">
                  <Select ariaLabel={`${label} effort`} className="roster-select" value={pick.effort} onChange={(v) => f.setTaskPick(kind, { effort: v }, mates)}
                    options={[{ value: "", label: open ?? "Usual", hint: effort ? (forWho ? `${forWho}: ${effort}` : effort) : undefined },
                      ...(listAi === "claude" ? EFFORTS : aiEfforts(listAi, infoOf(listAi), pick.model || model)).map((e) => ({ value: e, label: e }))]}
                    renderValue={(o) => (o?.value === "" ? open ?? effort ?? o.label : o?.label)} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Group>
  );
}
