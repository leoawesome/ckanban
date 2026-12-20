// The board form both windows share: New board (ProfileDialog.tsx, a few fields, createBody) and Board settings
// (BoardSettingsDialog.tsx, every field, updateBody). It holds each setting's state as typed, says which fields need
// fixing, and which settings differ from the form as opened or last saved. updateBody is the one place the Board
// settings save is built: it sends the same fields, with the same "only when changed" rules, as the old one-column form.
import { useEffect, useState } from "react";
import { setLearnedVersions, type ProviderId, type TaskModels } from "../../lib/models";
import type { TicketKind } from "../family/family";
import { boardAiEffort, boardAiModel } from "../../lib/aiModels";
import { api, type Profile, type RepoKind, type SetupDetection, type Workspace } from "../../lib/api";
import { capInputText, parseCap } from "../usage/capText";
import { HELPER_PICKS, NO_OUTSIDE_TEXT, OTHER_AIS, type AiDefaults, type HelperAis, type HelperKey } from "./AiSection";
import { boardFields, changes, type FieldProblem } from "./boardSettingsText";
import { meaningful, setStep, setWho, type EffortStep } from "./taskWho";
import type { BoardTeammates } from "../../lib/api/types/teammates";

/** Under the folder field when Browse… couldn't open the Mac's folder chooser. */
export const PICK_FOLDER_ERROR = "Couldn't open the folder picker. Type the folder's path instead.";

export const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export function folderName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() ?? "";
}

export type BoardForm = ReturnType<typeof useBoardForm>;

export function useBoardForm(profile: Profile | null, inherited?: TaskModels | null) {
  const isNew = !profile;
  const [name, setName] = useState(profile?.name ?? "");
  const [nameTouched, setNameTouched] = useState(!isNew);
  const [path, setPath] = useState(profile?.path ?? "");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [model, setModel] = useState(profile?.model ?? "");
  // Who does tasks: the rows as saved, changed one at a time (taskWho.ts), so a row nobody touched is sent as it was.
  // Rows that say nothing (an older row with only a model or effort) are left out, so the all-boards row shows.
  const [tasks, setTasks] = useState<TaskModels>(() => meaningful(profile?.taskModels ?? {}));
  const tasksDefault = !Object.keys(tasks).length;
  // An edit starts from the visible row. Only that kind becomes a board exception.
  const editTask = (kind: TicketKind, edit: (rows: TaskModels) => TaskModels) => setTasks(t => {
    if (!inherited?.[kind]) return edit(t);
    const next = edit({ ...t, [kind]: t[kind] ?? inherited[kind] });
    return next[kind] ? next : { ...next, [kind]: { model: "", effort: "", copy: true } };
  });
  const setTaskWho = (kind: TicketKind, value: string, list: BoardTeammates | null) => editTask(kind, t => setWho(t, kind, value, list));
  const setTaskStep = (kind: TicketKind, step: EffortStep, list: BoardTeammates | null) => editTask(kind, t => setStep(t, kind, step, list));
  const resetTask = (kind: TicketKind) => setTasks(({ [kind]: _, ...rest }) => rest);
  const resetTasks = () => setTasks({});
  // The board's AI settings: its default AI and, per other AI, the model and effort its tickets use without their own.
  const [boardAi, setBoardAi] = useState<ProviderId>(profile?.provider ?? "claude");
  const [aiDefaults, setAiDefaults] = useState<AiDefaults>(() => Object.fromEntries(OTHER_AIS.map((id) =>
    [id, { model: boardAiModel(profile, id) ?? "", effort: boardAiEffort(profile, id) ?? "" }])) as AiDefaults);
  // A saved pick the server no longer allows (Codex or Grok for short answers) runs as Claude: show
  // Claude, so the screen says what runs and Save clears it.
  const [helperAis, setHelperAis] = useState<HelperAis>(() => {
    const pick = (key: HelperKey): ProviderId => {
      const v = profile?.[key] ?? "claude";
      return key !== "huddleProvider" && NO_OUTSIDE_TEXT.includes(v) ? "claude" : v;
    };
    return { huddleProvider: pick("huddleProvider"), helperProvider: pick("helperProvider") };
  });
  const [freshText, setFreshText] = useState(profile?.freshChatTokens ? String(Math.round(profile.freshChatTokens / 1000)) : "");
  const freshK = freshText.trim() ? Number(freshText) : null;
  const freshError = freshK !== null && !(freshK > 0 && freshK <= 10_000) ? "Enter a chat size in thousands, like 150, or leave it empty." : null;
  // "ultracode" saved as the effort (the first version): xhigh with the Ultracode switch on.
  const [effort, setEffort] = useState(profile?.effort === "ultracode" ? "xhigh" : profile?.effort ?? "");
  const [ultracode, setUltracode] = useState(!!profile?.ultracode || profile?.effort === "ultracode");
  const [keepAwake, setKeepAwake] = useState(profile?.keepAwake !== false);
  const [folderTurns, setFolderTurns] = useState(!!profile?.folderTurns);
  const [capText, setCapText] = useState(capInputText(profile?.runCapUsd));
  const cap = parseCap(capText);
  const capError = cap === undefined ? "An amount in $, e.g. 5 (empty: no cap)" : null;
  const [artifacts, setArtifacts] = useState(profile?.artifacts !== false);
  const [workspace, setWorkspace] = useState<Workspace>(profile?.workspace ?? "worktree");
  // The folder's version history (VersionHistoryOffer checks it): without commits there is nothing to make copies from.
  const [repo, setRepo] = useState<RepoKind | null>(null);
  const noHistory = repo === "plain" || repo === "empty";
  const shownWorkspace: Workspace = noHistory ? "folder" : workspace;
  const [stallText, setStallText] = useState(String(profile?.stallMinutes ?? 20));
  const stallMinutes = Number(stallText);
  const stallError = /^\d+$/.test(stallText.trim()) && stallMinutes <= 1440 ? null : "Minutes from 0 (off) to 1440";
  // Review size: "N lines to review" on a card past this many changed lines (0: off).
  const [reviewText, setReviewText] = useState(String(profile?.reviewLimit ?? 400));
  const reviewLimit = Number(reviewText);
  const reviewError = /^\d+$/.test(reviewText.trim()) && reviewLimit <= 1_000_000 ? null : "Lines from 0 (off) to 1000000";
  /** The Claude model Claude Code uses by itself (~/.claude/settings.json), for "Claude default (opus)". */
  const [claudeModel, setClaudeModel] = useState<string | null>(null);
  /** Claude Code's own effort setting, where a task's effort step starts when nothing else names one. */
  const [claudeEffort, setClaudeEffort] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  // Set when the Mac's folder chooser couldn't open (not on Cancel): the page asks for a typed path instead.
  const [pickErr, setPickErr] = useState(false);
  // Worktree setup (existing boards; new ones are detected when created).
  const [copyFiles, setCopyFiles] = useState<string[]>(profile?.copyFiles ?? []);
  const [newFile, setNewFile] = useState("");
  const [setupCommand, setSetupCommand] = useState(profile?.setupCommand ?? "");
  const [cleanupCommand, setCleanupCommand] = useState(profile?.cleanupCommand ?? "");
  // Done check: one command the board runs before a ticket can end as done (empty: off).
  const [doneCheck, setDoneCheck] = useState(profile?.doneCheck ?? "");
  const [detected, setDetected] = useState<SetupDetection | null>(profile?.setupDetected ?? null);
  const [detecting, setDetecting] = useState(false);
  const filesAuto = !!detected && detected.copyFiles.length > 0 && sameList(copyFiles, detected.copyFiles);
  const setupAuto = !!detected && !!detected.setupCommand && setupCommand.trim() === detected.setupCommand;
  // A file typed but not yet added with Enter still counts.
  const copyFilesNow = newFile.trim() && !copyFiles.includes(newFile.trim()) ? [...copyFiles, newFile.trim()] : copyFiles;

  useEffect(() => {
    api.claudeDefaults().then((d) => {
      setLearnedVersions(d.versions);
      setClaudeModel(d.model);
      setClaudeEffort(d.effort ?? null);
    }).catch(() => {});
  }, []);

  const choose = (p: string) => {
    setPath(p);
    setErr(null);
    setPickErr(false);
    if (!nameTouched) setName(folderName(p));
  };
  const typeName = (v: string) => { setName(v); setNameTouched(true); };

  const browse = async () => {
    setPicking(true);
    setPickErr(false);
    try {
      const r = await api.pickFolder();
      if (r.path) choose(r.path);
      else if (r.error) setPickErr(true);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setPicking(false);
    }
  };

  const addFile = () => {
    const f = newFile.trim();
    if (f && !copyFiles.includes(f)) setCopyFiles([...copyFiles, f]);
    setNewFile("");
  };

  const detectAgain = async () => {
    if (!profile) return;
    setDetecting(true);
    try {
      const d = await api.detectSetup(profile.slug);
      setDetected(d);
      setCopyFiles(d.copyFiles);
      setSetupCommand(d.setupCommand);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setDetecting(false);
    }
  };

  /** Board settings' save: every field, as the one-column form sent it. */
  const updateBody = (p: Profile): Partial<Profile> => ({
    name, path, model: model || null, effort: effort || null, ultracode, keepAwake, folderTurns, runCapUsd: cap || null, artifacts, stallMinutes, workspace,
    taskModels: tasksDefault ? null : tasks,
    // Sent only when changed: Team changes these too (the default teammate, who does small jobs) while this is open.
    ...(boardAi !== (p.provider ?? "claude") ? { provider: boardAi === "claude" ? null : boardAi } : {}),
    ...Object.fromEntries(HELPER_PICKS.filter((key) => helperAis[key] !== (p[key] ?? "claude")).map((key) => [key, helperAis[key] === "claude" ? null : helperAis[key]])),
    ...Object.fromEntries(OTHER_AIS.flatMap((id) => [[`${id}Model`, aiDefaults[id].model || null], [`${id}Effort`, aiDefaults[id].effort || null]])),
    freshChatTokens: freshK === null ? null : Math.round(freshK * 1000),
    copyFiles: copyFilesNow,
    setupCommand: setupCommand.trim(), cleanupCommand: cleanupCommand.trim(), setupDetected: detected,
    // Sent only when changed: a board saved by an older page keeps its check.
    ...(doneCheck.trim() !== (p.doneCheck ?? "") ? { doneCheck: doneCheck.trim() } : {}),
    ...(reviewLimit !== (p.reviewLimit ?? 400) ? { reviewLimit } : {}),
  } as Partial<Profile>);

  /** New board's create: the few fields it asks for. */
  const createBody = () => ({ name, path, model: model || undefined, effort: effort || undefined, ultracode: ultracode || undefined, workspace, folderTurns: folderTurns || undefined });

  /** Fields to fix before saving, in the side list's order (New board only checks the folder and name). */
  const problems: FieldProblem[] = [
    ...(!path.trim() ? [{ section: "general" as const, text: isNew ? "Pick a folder" : "Add the folder" }] : []),
    ...(!name.trim() ? [{ section: "general" as const, text: "Give the board a name" }] : []),
    ...(capError ? [{ section: "checks" as const, text: "Fix the spending cap" }] : []),
    ...(!isNew && stallError ? [{ section: "checks" as const, text: "Fix the stalled-run minutes" }] : []),
    ...(!isNew && freshError ? [{ section: "checks" as const, text: "Fix the chat size" }] : []),
    ...(!isNew && reviewError ? [{ section: "checks" as const, text: "Fix the big-change lines" }] : []),
  ];

  const fieldsFor = (tasks: TaskModels) => boardFields({
    name, path, keepAwake, boardAi, model, effort, ultracode, aiDefaults, helperAis, tasks, workspace, folderTurns,
    copyFiles: copyFilesNow, setupCommand, cleanupCommand, detected, doneCheck, reviewText, capText, stallText,
    freshText, artifacts,
  });
  const fields = fieldsFor(tasks);
  const [opened, setOpened] = useState(fields);
  const changed = changes(opened, fields);
  /** After a save: what is in the form now is what is saved. A file typed but not added was saved (copyFilesNow), so
   *  it moves into the list as a chip. */
  const markSaved = (savedTasks: TaskModels) => {
    setTasks(meaningful(savedTasks));
    setOpened(fieldsFor(meaningful(savedTasks)));
    if (newFile.trim()) addFile();
  };
  /** Changes whenever any setting in the form changes (Board settings clears a save error then). */
  const formKey = JSON.stringify(Object.values(fields).map((x) => x.value));
  const dirty = !saving && changed.count > 0;

  return {
    isNew, name, typeName, nameTouched, path, choose, browse, picking, pickErr, saving, setSaving, err, setErr,
    model, setModel, effort, setEffort, ultracode, setUltracode, claudeModel, claudeEffort,
    tasks, tasksDefault, setTaskWho, setTaskStep, resetTasks, resetTask,
    boardAi, setBoardAi, aiDefaults, setAiDefaults, helperAis, setHelperAis,
    freshText, setFreshText, freshError, keepAwake, setKeepAwake, folderTurns, setFolderTurns,
    capText, setCapText, cap, capError, artifacts, setArtifacts,
    workspace, setWorkspace, repo, setRepo, noHistory, shownWorkspace,
    stallText, setStallText, stallError, reviewText, setReviewText, reviewError,
    copyFiles, setCopyFiles, newFile, setNewFile, addFile, setupCommand, setSetupCommand, cleanupCommand, setCleanupCommand,
    doneCheck, setDoneCheck, detected, detecting, detectAgain, filesAuto, setupAuto,
    updateBody, createBody, problems, changed, dirty, markSaved, formKey,
  };
}
