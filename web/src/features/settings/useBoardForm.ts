// The board form both windows share: New board (ProfileDialog.tsx, a few fields, createBody) and Board settings
// (BoardSettingsDialog.tsx, every field, updateBody). It holds each setting's state as typed, says which fields need
// fixing, and which settings differ from the form as opened or last saved. updateBody is the one place the Board
// settings save is built: it sends the same fields, with the same "only when changed" rules, as the old one-column form.
import { useEffect, useState } from "react";
import { KIND_DEFAULTS, setLearnedVersions, taskModel, TASK_ROWS, type ModelPick, type ProviderId, type TaskModels } from "../../lib/models";
import type { TicketKind } from "../family/family";
import { boardAiEffort, boardAiModel } from "../../lib/aiModels";
import { api, type Profile, type RepoKind, type SetupDetection, type Workspace } from "../../lib/api";
import { capInputText, parseCap } from "../usage/capText";
import { HELPER_PICKS, NO_OUTSIDE_TEXT, OTHER_AIS, type AiDefaults, type HelperAis, type HelperKey } from "./AiSection";
import { boardFields, changes, type FieldProblem } from "./boardSettingsText";

/** The table's picks as the board's setting: every kind of each row (the server keeps only the ones off their default). */
/** Under the folder field when Browse… couldn't open the Mac's folder chooser. */
export const PICK_FOLDER_ERROR = "Couldn't open the folder picker. Type the folder's path instead.";

export function taskModelsOf(picks: ModelPick[]): TaskModels {
  const out: TaskModels = {};
  TASK_ROWS.forEach((r, i) => r.kinds.forEach((k) => { out[k] = picks[i]; }));
  return out;
}

/** A row's pick as saved: a row that picks another AI than Claude keeps that AI's names ("" = the board's settings for
 *  it); any other row holds Claude names (taskModel), with its AI ("" = the ticket's). */
export function rowPick(kind: TicketKind, overrides?: TaskModels | null): ModelPick {
  const o = overrides?.[kind];
  if (o?.provider && o.provider !== "claude") return { provider: o.provider, model: o.model ?? "", effort: o.effort ?? "" };
  return { ...taskModel(kind, overrides), provider: o?.provider === "claude" ? "claude" : "" };
}

export const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export function folderName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() ?? "";
}

export type BoardForm = ReturnType<typeof useBoardForm>;

export function useBoardForm(profile: Profile | null) {
  const isNew = !profile;
  const [name, setName] = useState(profile?.name ?? "");
  const [nameTouched, setNameTouched] = useState(!isNew);
  const [path, setPath] = useState(profile?.path ?? "");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [model, setModel] = useState(profile?.model ?? "");
  const [mainModel, setMainModel] = useState(profile?.mainModel ?? "");
  // Task models: one pick per row of the table (a row's first kind; saving sets every kind of the row).
  const [taskPicks, setTaskPicks] = useState<ModelPick[]>(() => TASK_ROWS.map((r) => rowPick(r.kinds[0], profile?.taskModels)));
  const taskPicksDefault = TASK_ROWS.every((r, i) => !taskPicks[i].provider && taskPicks[i].model === KIND_DEFAULTS[r.kinds[0]].model && taskPicks[i].effort === KIND_DEFAULTS[r.kinds[0]].effort);
  // A row's AI: another AI than Claude starts on the board's settings for it, Claude or "same as ticket" on the kind's
  // Claude default.
  const setTaskAi = (i: number, ai: ProviderId | "") => setTaskPicks((ps) => ps.map((p, j) => {
    if (j !== i || (p.provider ?? "") === ai) return p;
    if (ai && ai !== "claude") return { provider: ai, model: "", effort: "" };
    return p.provider && p.provider !== "claude" ? { ...KIND_DEFAULTS[TASK_ROWS[i].kinds[0]], provider: ai } : { ...p, provider: ai };
  }));
  const setTaskPick = (i: number, patch: Partial<ModelPick>) => setTaskPicks((ps) => ps.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const resetTaskPicks = () => setTaskPicks(TASK_ROWS.map((r) => KIND_DEFAULTS[r.kinds[0]]));
  // The board's AI settings: its default AI and, per other AI, the model and effort its tickets use without their own.
  const [boardAi, setBoardAi] = useState<ProviderId>(profile?.provider ?? "claude");
  const [aiDefaults, setAiDefaults] = useState<AiDefaults>(() => Object.fromEntries(OTHER_AIS.map((id) =>
    [id, { model: boardAiModel(profile, id) ?? "", effort: boardAiEffort(profile, id) ?? "" }])) as AiDefaults);
  // A saved pick the server no longer allows (Codex or Grok for the front desk or short answers) runs as Claude: show
  // Claude, so the screen says what runs and Save clears it.
  const [helperAis, setHelperAis] = useState<HelperAis>(() => {
    const pick = (key: HelperKey): ProviderId => {
      const v = profile?.[key] ?? "claude";
      return key !== "huddleProvider" && NO_OUTSIDE_TEXT.includes(v) ? "claude" : v;
    };
    return { huddleProvider: pick("huddleProvider"), frontDeskProvider: pick("frontDeskProvider"), helperProvider: pick("helperProvider") };
  });
  const [freshText, setFreshText] = useState(profile?.freshChatTokens ? String(Math.round(profile.freshChatTokens / 1000)) : "");
  const freshK = freshText.trim() ? Number(freshText) : null;
  const freshError = freshK !== null && !(freshK > 0 && freshK <= 10_000) ? "Enter a chat size in thousands, like 150, or leave it empty." : null;
  // "ultracode" saved as the effort (the first version): xhigh with the Ultracode switch on.
  const [effort, setEffort] = useState(profile?.effort === "ultracode" ? "xhigh" : profile?.effort ?? "");
  const [ultracode, setUltracode] = useState(!!profile?.ultracode || profile?.effort === "ultracode");
  const [autoHuddles, setAutoHuddles] = useState(profile?.autoHuddles !== false);
  const [twinReviewers, setTwinReviewers] = useState(profile?.twinReviewers === true);
  const [keepAwake, setKeepAwake] = useState(profile?.keepAwake !== false);
  const [folderTurns, setFolderTurns] = useState(!!profile?.folderTurns);
  const [capText, setCapText] = useState(capInputText(profile?.runCapUsd));
  const cap = parseCap(capText);
  const capError = cap === undefined ? "An amount in $, e.g. 5 (empty: no cap)" : null;
  const [artifacts, setArtifacts] = useState(profile?.artifacts !== false);
  const savedConnectors = profile?.claudeAiConnectors;
  const [connectorMode, setConnectorMode] = useState<"all" | "none" | "some">(
    Array.isArray(savedConnectors) ? "some" : savedConnectors === "none" ? "none" : "all");
  const [keepConnectors, setKeepConnectors] = useState<string[]>(Array.isArray(savedConnectors) ? savedConnectors : []);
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
    name, path, model: model || null, effort: effort || null, ultracode, autoHuddles, twinReviewers, keepAwake, folderTurns, runCapUsd: cap || null, artifacts, stallMinutes, workspace,
    mainModel: mainModel || null, taskModels: taskModelsOf(taskPicks),
    provider: boardAi === "claude" ? null : boardAi,
    ...Object.fromEntries(HELPER_PICKS.map(({ key }) => [key, helperAis[key] === "claude" ? null : helperAis[key]])),
    ...Object.fromEntries(OTHER_AIS.flatMap((id) => [[`${id}Model`, aiDefaults[id].model || null], [`${id}Effort`, aiDefaults[id].effort || null]])),
    freshChatTokens: freshK === null ? null : Math.round(freshK * 1000),
    claudeAiConnectors: connectorMode === "some" ? keepConnectors : connectorMode,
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

  const fields = boardFields({
    name, path, keepAwake, boardAi, model, effort, ultracode, mainModel, aiDefaults, helperAis, taskPicks, workspace, folderTurns,
    copyFiles: copyFilesNow, setupCommand, cleanupCommand, detected, doneCheck, autoHuddles, twinReviewers, reviewText, capText, stallText,
    freshText, artifacts, connectorMode, keepConnectors,
  });
  const [opened, setOpened] = useState(fields);
  const changed = changes(opened, fields);
  /** After a save: what is in the form now is what is saved. A file typed but not added was saved (copyFilesNow), so
   *  it moves into the list as a chip. */
  const markSaved = () => {
    setOpened(fields);
    if (newFile.trim()) addFile();
  };
  /** Changes whenever any setting in the form changes (Board settings clears a save error then). */
  const formKey = JSON.stringify(Object.values(fields).map((x) => x.value));
  const dirty = !saving && changed.count > 0;

  return {
    isNew, name, typeName, nameTouched, path, choose, browse, picking, pickErr, saving, setSaving, err, setErr,
    model, setModel, effort, setEffort, ultracode, setUltracode, claudeModel, mainModel, setMainModel,
    taskPicks, taskPicksDefault, setTaskAi, setTaskPick, resetTaskPicks,
    boardAi, setBoardAi, aiDefaults, setAiDefaults, helperAis, setHelperAis,
    freshText, setFreshText, freshError, autoHuddles, setAutoHuddles, twinReviewers, setTwinReviewers, keepAwake, setKeepAwake, folderTurns, setFolderTurns,
    capText, setCapText, cap, capError, artifacts, setArtifacts, connectorMode, setConnectorMode, keepConnectors, setKeepConnectors,
    workspace, setWorkspace, repo, setRepo, noHistory, shownWorkspace,
    stallText, setStallText, stallError, reviewText, setReviewText, reviewError,
    copyFiles, setCopyFiles, newFile, setNewFile, addFile, setupCommand, setSetupCommand, cleanupCommand, setCleanupCommand,
    doneCheck, setDoneCheck, detected, detecting, detectAgain, filesAuto, setupAuto,
    updateBody, createBody, problems, changed, dirty, markSaved, formKey,
  };
}
