import { AI_NAMES, EFFORTS, KIND_DEFAULTS, MODELS, modelOptions, PROVIDERS, setLearnedVersions, taskModel, TASK_ROWS, type ModelPick, type ProviderId, type TaskModels } from "../../lib/models";
import type { TicketKind } from "../family/family";
import { aiEfforts, aiModelLabel, aiModelOptions, boardAiEffort, boardAiModel, defaultAiModel } from "../../lib/aiModels";
import { providerInfo, useProviders } from "../../hooks/useProviders";
import { AiSection, aiUsable, HELPER_PICKS, NO_OUTSIDE_TEXT, OTHER_AIS, orList, type AiDefaults, type HelperAis, type HelperKey, type OtherAi } from "./AiSection";
import { useEffect, useId, useMemo, useState } from "react";
import { api, type ClaudeProject, type Profile, type RepoKind, type SetupDetection, type Workspace } from "../../lib/api";
import { capInputText, parseCap } from "../usage/capText";
import { aboutPct, limitDollars, pctAndDollars } from "../../lib/plan";
import { DEFAULT_BUDGET } from "../huddle/huddleText";
import { usePlanRate } from "../../hooks/usePlanTotals";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Modal, ModalCancel } from "../../components/Modal";
import { FormError } from "../../components/formParts";
import { Select } from "../../components/Select";
import { timeAgo } from "../../lib/time";
import { VersionHistoryOffer } from "../board/VersionHistoryOffer";
import { hostKind, machine } from "../../lib/host";


/** The table's picks as the board's setting: every kind of each row (the server keeps only the ones off their default). */
function taskModelsOf(picks: ModelPick[]): TaskModels {
  const out: TaskModels = {};
  TASK_ROWS.forEach((r, i) => r.kinds.forEach((k) => { out[k] = picks[i]; }));
  return out;
}

/** A row's pick as saved: a row that picks another AI than Claude keeps that AI's names ("" = the board's settings for
 *  it); any other row holds Claude names (taskModel), with its AI ("" = the ticket's). */
function rowPick(kind: TicketKind, overrides?: TaskModels | null): ModelPick {
  const o = overrides?.[kind];
  if (o?.provider && o.provider !== "claude") return { provider: o.provider, model: o.model ?? "", effort: o.effort ?? "" };
  return { ...taskModel(kind, overrides), provider: o?.provider === "claude" ? "claude" : "" };
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

function folderName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() ?? "";
}

export function ProfileDialog({ profile, onClose, onSaved, onDeleted, onOpenTeam }: {
  profile: Profile | null;
  onClose: () => void;
  /** Close and open the dock's Team tab (teammates and squads live there). */
  onOpenTeam?: () => void;
  onSaved: (p: Profile) => void;
  onDeleted: () => void;
}) {
  const isNew = !profile;
  const [name, setName] = useState(profile?.name ?? "");
  const [nameTouched, setNameTouched] = useState(!isNew);
  const [path, setPath] = useState(profile?.path ?? "");
  const [saving, setSaving] = useState(false);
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
  const providers = useProviders();
  // What a task row on another AI left on "Board's" really uses: that AI's model and effort above, else its own
  // defaults. Named in the row (closed picker) as the mockup does, so the row says what runs.
  const rowBoardModel = (id: OtherAi) => aiDefaults[id].model || defaultAiModel(providerInfo(providers, id));
  const rowBoardEffort = (id: OtherAi, rowModel: string): string | null => aiDefaults[id].effort
    || providerInfo(providers, id)?.models.find((m) => m.id === (rowModel || rowBoardModel(id)))?.defaultEffort || null;
  // The other AIs this board shows: each once it is on this computer, or when the board already uses it.
  const aisInUse = OTHER_AIS.filter((id) => !!providerInfo(providers, id)?.installed || boardAi === id || taskPicks.some((p) => p.provider === id));
  // The AI column and the cap's note show once any other AI is in use.
  const codexInUse = aisInUse.length > 0;
  const otherNames = orList(aisInUse.map((id) => AI_NAMES[id]));
  // The AI column's choices: the ticket's, Claude, then every other AI in use, in the server's order.
  const aiColumn: { value: ProviderId | ""; label: string }[] = [
    { value: "", label: "Same as ticket" },
    ...PROVIDERS.filter((id) => id === "claude" || aisInUse.includes(id as OtherAi)).map((id) => ({ value: id, label: AI_NAMES[id] })),
  ];
  const setTaskPick = (i: number, patch: Partial<ModelPick>) => setTaskPicks((ps) => ps.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const [freshText, setFreshText] = useState(profile?.freshChatTokens ? String(Math.round(profile.freshChatTokens / 1000)) : "");
  const freshK = freshText.trim() ? Number(freshText) : null;
  const freshError = freshK !== null && !(freshK > 0 && freshK <= 10_000) ? "Enter a chat size in thousands, like 150, or leave it empty." : null;
  // "ultracode" saved as the effort (the first version): xhigh with the Ultracode switch on.
  const [effort, setEffort] = useState(profile?.effort === "ultracode" ? "xhigh" : profile?.effort ?? "");
  const [ultracode, setUltracode] = useState(!!profile?.ultracode || profile?.effort === "ultracode");
  const [autoHuddles, setAutoHuddles] = useState(profile?.autoHuddles !== false);
  const [keepAwake, setKeepAwake] = useState(profile?.keepAwake !== false);
  const [folderTurns, setFolderTurns] = useState(!!profile?.folderTurns);
  const [capText, setCapText] = useState(capInputText(profile?.runCapUsd));
  const cap = parseCap(capText);
  const planRate = usePlanRate();
  const capError = cap === undefined ? "An amount in $, e.g. 5 (empty: no cap)" : null;
  const [artifacts, setArtifacts] = useState(profile?.artifacts !== false);
  const savedConnectors = profile?.claudeAiConnectors;
  const [connectorMode, setConnectorMode] = useState<"all" | "none" | "some">(
    Array.isArray(savedConnectors) ? "some" : savedConnectors === "none" ? "none" : "all");
  const [keepConnectors, setKeepConnectors] = useState<string[]>(Array.isArray(savedConnectors) ? savedConnectors : []);
  // Signed-in claude.ai connectors the board sees now (Connections list); null while loading.
  const [connectors, setConnectors] = useState<string[] | null>(null);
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
  const [claudeModel, setClaudeModel] = useState<string | null>(null);
  const [recent, setRecent] = useState<ClaudeProject[] | null>(null);
  const [filter, setFilter] = useState("");
  const [picking, setPicking] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // A new board asks only for a folder and a name; the rest waits under "More options". Board settings keep Folder, Name,
  // Workspace and Model at the top and the rest under a closed "More options".
  const [more, setMore] = useState(!isNew);
  const [advanced, setAdvanced] = useState(false);
  // New board: the 4 most recent folders, all of them after "Show all"; the path box only after "Type a path".
  const [showAll, setShowAll] = useState(false);
  const [typing, setTyping] = useState(false);
  const [ticketCount, setTicketCount] = useState<number | null>(null);
  // Worktree setup (existing boards; new ones are detected when created).
  const [copyFiles, setCopyFiles] = useState<string[]>(profile?.copyFiles ?? []);
  const [newFile, setNewFile] = useState("");
  const [setupCommand, setSetupCommand] = useState(profile?.setupCommand ?? "");
  const [cleanupCommand, setCleanupCommand] = useState(profile?.cleanupCommand ?? "");
  // Done check: one command the board runs before a ticket can end as done (empty: off), and the one it found.
  const [doneCheck, setDoneCheck] = useState(profile?.doneCheck ?? "");
  const [checkFound, setCheckFound] = useState<{ command: string; from: string | null } | null>(null);
  const [detected, setDetected] = useState<SetupDetection | null>(profile?.setupDetected ?? null);
  const [detecting, setDetecting] = useState(false);
  const filesAuto = !!detected && detected.copyFiles.length > 0 && sameList(copyFiles, detected.copyFiles);
  const setupAuto = !!detected && !!detected.setupCommand && setupCommand.trim() === detected.setupCommand;

  useEffect(() => {
    api.claudeDefaults().then((d) => {
      setLearnedVersions(d.versions);
      setClaudeModel(d.model);
    }).catch(() => {});
    if (isNew) api.claudeProjects().then(setRecent).catch(() => setRecent([]));
    else api.ticketCount(profile!.slug).then((n) => setTicketCount(n.total)).catch(() => {});
    if (!isNew) api.mcp().then((s) => setConnectors(s.servers
      .filter((x) => x.scope === "claude.ai" && x.status === "connected")
      .map((x) => x.name.replace(/^claude\.ai /, ""))
      .sort((a, b) => a.localeCompare(b)))).catch(() => setConnectors([]));
  }, [isNew]);

  // The suggestion is looked up once the advanced options open (it reads a few files in the board's folder).
  useEffect(() => {
    if (!advanced || !profile || checkFound) return;
    api.detectCheck(profile.slug).then(setCheckFound).catch(() => setCheckFound({ command: "", from: null }));
  }, [advanced]);

  const choose = (p: string) => {
    setPath(p);
    setErr(null);
    if (!nameTouched) setName(folderName(p));
  };

  const browse = async () => {
    setPicking(true);
    try {
      const r = await api.pickFolder();
      if (r.path) choose(r.path);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setPicking(false);
    }
  };

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = recent ?? [];
    const found = q ? list.filter((p) => p.path.toLowerCase().includes(q)) : list;
    return showAll ? found : found.slice(0, 4);
  }, [recent, filter, showAll]);
  // A folder from Browse (or typed) that isn't one of the rows shows in the path box, so the user sees what was picked.
  const pathShown = !isNew || typing || (!!path && !shown.some((p) => p.path === path));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || capError || (profile && (stallError || freshError || reviewError))) return;
    setSaving(true);
    try {
      const p = profile
        ? await api.updateProfile(profile.slug, {
          name, path, model: model || null, effort: effort || null, ultracode, autoHuddles, keepAwake, folderTurns, runCapUsd: cap || null, artifacts, stallMinutes, workspace,
          mainModel: mainModel || null, taskModels: taskModelsOf(taskPicks),
          provider: boardAi === "claude" ? null : boardAi,
          ...Object.fromEntries(HELPER_PICKS.map(({ key }) => [key, helperAis[key] === "claude" ? null : helperAis[key]])),
          ...Object.fromEntries(OTHER_AIS.flatMap((id) => [[`${id}Model`, aiDefaults[id].model || null], [`${id}Effort`, aiDefaults[id].effort || null]])),
          freshChatTokens: freshK === null ? null : Math.round(freshK * 1000),
          claudeAiConnectors: connectorMode === "some" ? keepConnectors : connectorMode,
          // A file typed but not yet added with Enter still counts.
          copyFiles: newFile.trim() && !copyFiles.includes(newFile.trim()) ? [...copyFiles, newFile.trim()] : copyFiles,
          setupCommand: setupCommand.trim(), cleanupCommand: cleanupCommand.trim(), setupDetected: detected,
          // Sent only when changed: a board saved by an older page keeps its check.
          ...(doneCheck.trim() !== (profile.doneCheck ?? "") ? { doneCheck: doneCheck.trim() } : {}),
          ...(reviewLimit !== (profile.reviewLimit ?? 400) ? { reviewLimit } : {}),
        })
        : await api.createProfile({ name, path, model: model || undefined, effort: effort || undefined, ultracode: ultracode || undefined, workspace, folderTurns: folderTurns || undefined });
      onSaved(p);
    } catch (e: any) {
      setErr(e.message);
      setSaving(false);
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

  const remove = async () => {
    if (!profile) return;
    await api.deleteProfile(profile.slug);
    onDeleted();
  };

  const customModel = model && !MODELS.includes(model) ? model : null;

  // Unsaved changes: the form now vs as it opened (× , Esc, swipe, Back and Cancel ask before dropping them).
  const formNow = JSON.stringify([name, path, model, mainModel, taskPicks, freshText, effort, ultracode, autoHuddles, keepAwake, folderTurns, capText, artifacts,
    connectorMode, keepConnectors, workspace, stallText, copyFiles, newFile, setupCommand, cleanupCommand, doneCheck, reviewText,
    boardAi, aiDefaults]);
  const [formOpened] = useState(formNow);
  const dirty = !saving && formNow !== formOpened;
  // Why Save is off, said next to it (the field's own error may be folded away under More options).
  const blocker = !path.trim() ? (isNew ? "Pick a folder first." : "Add the folder.") : !name.trim() ? "Give the board a name."
    : capError ? "Fix the spending cap under More options." : profile && stallError ? "Fix the stalled-run minutes under More options."
    : profile && freshError ? "Fix the chat size under More options."
    : profile && reviewError ? "Fix the review size under More options." : null;
  const ids = useId();
  const [deleteName, setDeleteName] = useState("");


  return (
    <Modal title={profile ? `Board settings · ${profile.name}` : "New board"} onClose={onClose} wide={isNew} focusDialog={!isNew} guard={dirty} guardKind="changes">
      <form className="form" onSubmit={submit}>
        <div className="field">
          <div className="field-label">{isNew ? "Pick a folder" : "Folder"}</div>
          {isNew && (
            <div className="picker" role="listbox" aria-label="Recent folders">
              {showAll && recent && recent.length > 6 && (
                <input className="picker-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter…" aria-label="Filter folders" />
              )}
              {recent === null && <div className="picker-empty">Loading…</div>}
              {recent !== null && shown.length === 0 && (
                <div className="picker-empty">{recent.length ? "No match." : `No recent Claude Code folders. ${hostKind() === "mac" ? "Browse for one." : "Type its path."}`}</div>
              )}
              {shown.map((p) => (
                <button
                  type="button"
                  key={p.path}
                  role="option"
                  aria-selected={path === p.path}
                  className={`picker-row ${path === p.path ? "selected" : ""}`}
                  onClick={() => choose(p.path)}
                >
                  <span className="picker-name">{p.name}</span>
                  <span className="picker-path" title={p.path}>{p.path}</span>
                  <span className="picker-meta">
                    {p.hasProfile && <span className="badge stopped">has board</span>}
                    {p.lastUsed && <span className="muted small" title={new Date(p.lastUsed).toLocaleString()}>{timeAgo(p.lastUsed)}</span>}
                  </span>
                </button>
              ))}
            </div>
          )}
          {isNew && (
            <div className="picker-links">
              {recent && recent.length > 4 && (
                <button type="button" className="link-btn" onClick={() => { setShowAll((v) => !v); setFilter(""); }}>{showAll ? "Show fewer" : "Show all"}</button>
              )}
              {/* The folder chooser is the Mac's own; on Linux the path is typed. */}
              {hostKind() === "mac" && <button type="button" className="link-btn" onClick={browse} disabled={picking}>{picking ? "Choosing…" : "Browse…"}</button>}
              {!pathShown && <button type="button" className="link-btn" onClick={() => setTyping(true)}>Type a path</button>}
            </div>
          )}
          {pathShown && (
            <div className="path-row">
              <input value={path} onChange={(e) => choose(e.target.value)} placeholder={hostKind() === "mac" ? "/Users/you/dev/my-app" : "/home/you/dev/my-app"} spellCheck={false}
                aria-label="Folder path" autoFocus={isNew && typing && !path} />
              {!isNew && hostKind() === "mac" && <button type="button" className="btn" onClick={browse} disabled={picking}>{picking ? "Choosing…" : "Browse…"}</button>}
            </div>
          )}
        </div>

        <label>
          <span>Name<span className="req" aria-hidden>*</span></span>
          <input aria-required="true" value={name} onChange={(e) => { setName(e.target.value); setNameTouched(true); }} placeholder="My app" />
        </label>
        <VersionHistoryOffer path={path} onRepo={setRepo} />

        {isNew && (
          <button type="button" className="link-btn more-options" aria-expanded={more} onClick={() => setMore((v) => !v)}>
            {more ? "Fewer options" : "More options"}
          </button>
        )}

        {more && <>
        <label className="check-row board-switch ws-check" title={noHistory ? "Turn on version history above to use copies" : undefined}>
          <input type="checkbox" checked={shownWorkspace === "folder"} disabled={noHistory}
            aria-labelledby={`${ids}-ws`} aria-describedby={`${ids}-ws-help`}
            onChange={(e) => setWorkspace(e.target.checked ? "folder" : "worktree")} />
          <span>
            <span id={`${ids}-ws`}>Work in my folder directly</span>
            <span id={`${ids}-ws-help`} className="muted small">
              {noHistory
                ? "Copies need version history: turn it on above to give each ticket its own copy."
                : `On: tickets change the files in your folder. Off: each ticket works on its own copy.${profile ? " Affects new tickets only." : ""}`}
            </span>
          </span>
        </label>
        <label className="check-row board-switch">
          <input type="checkbox" checked={folderTurns} aria-labelledby={`${ids}-turns`} aria-describedby={`${ids}-turns-help`}
            onChange={(e) => setFolderTurns(e.target.checked)} />
          <span>
            <span id={`${ids}-turns`}>One ticket at a time in my folder</span>
            <span id={`${ids}-turns-help`} className="muted small">
              Off: tickets that work in your folder run at the same time, like several Claude Code windows. On: they take turns, so two can never change the same file at once.
            </span>
          </span>
        </label>

        <div className="row two">
          <label>
            {profile && codexInUse ? "Claude model" : "Model"}
            <Select
              ariaLabel={profile && codexInUse ? "Claude model" : "Model"}
              ariaDescribedBy={`${ids}-model-help`}
              value={model}
              onChange={setModel}
              options={[
                { value: "", label: claudeModel ? `Claude default (${claudeModel})` : "Claude default", hint: "follows ~/.claude/settings.json" },
                ...modelOptions(customModel),
              ]}
            />
            <span id={`${ids}-model-help`} className="muted small">Tickets can override it. Changes apply from the next run.</span>
          </label>
        </div>
        {profile && (
          <button type="button" className="link-btn more-options" aria-expanded={advanced} onClick={() => setAdvanced((v) => !v)}>
            {advanced ? "Fewer options" : "More options"} <span aria-hidden>{advanced ? "▴" : "▾"}</span>
          </button>
        )}
        {(isNew || advanced) && <div className="row two">
          <label>
            Reasoning effort
            <Select
              ariaLabel="Reasoning effort"
              value={effort}
              onChange={setEffort}
              options={[{ value: "", label: "Claude default" }, ...EFFORTS.map((e) => ({ value: e, label: e }))]}
            />
            <span className="muted small">Tickets can override it.</span>
          </label>
          <label className="check-row board-switch ultracode-row">
            <input type="checkbox" checked={ultracode} onChange={(e) => setUltracode(e.target.checked)} />
            <span>
              Ultracode
              <span className="muted small">
                Helper agents on every big task: more thorough, uses much more of your plan.
              </span>
            </span>
          </label>
        </div>}
        </>}
        {profile && <AiSection provider={boardAi} onProvider={setBoardAi} defaults={aiDefaults} onDefaults={setAiDefaults} helpers={helperAis} onHelpers={setHelperAis} />}

        {profile && advanced && (
          <>
            <label className="check-row board-switch">
              <input type="checkbox" checked={autoHuddles} onChange={(e) => setAutoHuddles(e.target.checked)} />
              <span>
                Auto huddles
                <span className="muted small">
                  While you're away, ⭐ important or risky work gets a review huddle before it lands (budget {pctAndDollars(DEFAULT_BUDGET, planRate)}).
                </span>
              </span>
            </label>
            <label className="check-row board-switch">
              <input type="checkbox" checked={keepAwake} onChange={(e) => setKeepAwake(e.target.checked)} />
              <span>
                Keep this {machine()} awake while Claude is working
                <span className="muted small">
                  The {machine()} stays awake while this board's work runs; the screen can still turn off.
                </span>
              </span>
            </label>
            <label className="check-row board-switch">
              <input type="checkbox" checked={artifacts} onChange={(e) => setArtifacts(e.target.checked)} />
              <span>
                claude.ai artifacts
                <span className="muted small">
                  Claude can publish, read and update claude.ai artifacts (always, for messages with an artifact link).
                </span>
              </span>
            </label>
            <div className="field connectors-field">
              <span className="field-label">claude.ai connectors for this board's runs</span>
              <div className="segmented" role="group" aria-label="claude.ai connectors for this board's runs">
                {(["all", "none", "some"] as const).map((m) => (
                  <button key={m} type="button" className={connectorMode === m ? "on" : ""} aria-pressed={connectorMode === m} onClick={() => setConnectorMode(m)}>
                    {m === "all" ? "All" : m === "none" ? "None" : "Only these"}
                  </button>
                ))}
              </div>
              {connectorMode === "some" && (connectors === null
                ? <span className="muted small">Looking for your connectors…</span>
                : connectors.length === 0
                  ? <div className="connectors-empty">No claude.ai connectors found right now. Your saved choice stays as it is.</div>
                  : <div className="connectors-grid">
                    {connectors.map((c) => (
                      <label key={c} className="check-row">
                        <input type="checkbox" checked={keepConnectors.includes(c)}
                          onChange={(e) => setKeepConnectors(e.target.checked ? [...keepConnectors, c] : keepConnectors.filter((k) => k !== c))} />
                        <span>{c}</span>
                      </label>
                    ))}
                  </div>)}
              <span className="muted small">Fewer connectors make every run cheaper.</span>
            </div>
            <label className="cap-field">
              <span id={`${ids}-cap`}>Spending cap per run</span>
              <span id={`${ids}-cap-help`} className="muted small">
                A run pauses in the Inbox once it uses this much, set in dollars. Empty: no cap.
                {codexInUse && ` Doesn't apply to ${otherNames} tickets: they stop at their plan's limit.`}
              </span>
              <input inputMode="decimal" value={capText} onChange={(e) => setCapText(e.target.value)} placeholder="No cap, e.g. 5"
                aria-labelledby={`${ids}-cap`} aria-invalid={!!capError} aria-describedby={capError ? "cap-error" : `${ids}-cap-help`} />
              {capError ? <span id="cap-error" className="field-error">{capError}</span>
                : cap && aboutPct(cap, planRate) ? <span className="muted small">{limitDollars(cap)} is {aboutPct(cap, planRate)} of your 5-hour window</span> : null}
            </label>
            <label>
              Main ticket model
              <Select
                ariaLabel="Main ticket model"
                value={mainModel}
                onChange={setMainModel}
                options={[
                  { value: "", label: "Same as the board's model" },
                  ...modelOptions(mainModel),
                ]}
              />
              <span className="muted small">The ticket you talk to; its tasks use Task models below.</span>
            </label>
            <div className="field task-models">
              <span className="field-label">Task models</span>
              <span className="muted small">
                {codexInUse
                  ? "Which AI and model each kind of task uses on this board. Same as ticket: the task's main ticket's AI, with these Claude models when that is Claude."
                  : "Which Claude model each kind of task uses on this board. Names always mean the newest version."}
              </span>
              <table className={`task-models-table ${codexInUse ? "with-ai" : ""}`}>
                <thead><tr><th>Task</th>{codexInUse && <th>AI</th>}<th>Model</th><th>Effort</th></tr></thead>
                <tbody>
                  {TASK_ROWS.map((r, i) => {
                    const pick = taskPicks[i];
                    // A row on another AI than Claude: that AI's models and efforts, "Board's" naming what it uses.
                    const rowAi = pick.provider && pick.provider !== "claude" ? pick.provider : null;
                    const rowInfo = rowAi ? providerInfo(providers, rowAi) : null;
                    return (
                      <tr key={r.label}>
                        <td className="task-name">{r.label}<span className="muted small task-what">{r.what}</span></td>
                        {codexInUse && (
                          <td className="task-ai">
                            <Select ariaLabel={`${r.label} AI`} className="roster-select" value={pick.provider ?? ""}
                              onChange={(v) => setTaskAi(i, v)}
                              options={aiColumn.map((o) => ({ ...o, disabled: o.value !== "" && o.value !== pick.provider && !aiUsable(o.value, providerInfo(providers, o.value)) }))} />
                          </td>
                        )}
                        <td className="task-model">
                          <Select ariaLabel={`${r.label} model`} className="roster-select" value={pick.model}
                            onChange={(v) => setTaskPick(i, { model: v })}
                            options={rowAi ? [{ value: "", label: "Board's model", hint: rowBoardModel(rowAi) ? aiModelLabel(rowAi, rowBoardModel(rowAi)!, rowInfo) : undefined }, ...aiModelOptions(rowAi, rowInfo, pick.model || null)] : modelOptions(pick.model)}
                            renderValue={rowAi ? (o) => (o?.value === "" && rowBoardModel(rowAi) ? aiModelLabel(rowAi, rowBoardModel(rowAi)!, rowInfo) : o?.label) : undefined} />
                        </td>
                        <td className="task-effort">
                          <Select ariaLabel={`${r.label} effort`} className="roster-select" value={pick.effort}
                            onChange={(v) => setTaskPick(i, { effort: v })}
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
              <div className="task-models-foot">
                <button type="button" className="btn small" disabled={taskPicksDefault}
                  onClick={() => setTaskPicks(TASK_ROWS.map((r) => KIND_DEFAULTS[r.kinds[0]]))}>Reset to defaults</button>
                <span className="muted small">
                  A model the main ticket picks for one task still wins. Applies to new tasks.
                  {codexInUse && ` The dollar cap doesn't apply to ${otherNames} tasks.`}
                </span>
              </div>
            </div>
            <label>
              <span id={`${ids}-fresh`}>Start an old chat fresh above this chat size (thousands)</span>
              <input inputMode="numeric" value={freshText} onChange={(e) => setFreshText(e.target.value)} placeholder="150" aria-invalid={!!freshError}
                aria-labelledby={`${ids}-fresh`} aria-describedby={`${ids}-fresh-help`} />
              {freshError
                ? <span id={`${ids}-fresh-help`} className="field-error">{freshError}</span>
                : <span id={`${ids}-fresh-help`} className="muted small">A main ticket's old chat bigger than this starts its next turn fresh from the status.</span>}
            </label>
            <label>
              <span id={`${ids}-stall`}>Flag a run as stalled after (minutes without output)</span>
              <input type="number" min={0} max={1440} step={1} value={stallText} onChange={(e) => setStallText(e.target.value)}
                aria-labelledby={`${ids}-stall`} aria-invalid={!!stallError} aria-describedby={stallError ? "stall-error" : "stall-hint"} />
              {stallError
                ? <span id="stall-error" className="field-error">{stallError}</span>
                : <span id="stall-hint" className="muted small">A silent run shows in the Inbox; nothing is stopped. 0: off.</span>}
            </label>
            <label>
              <span id={`${ids}-review`}>Warn when a ticket's change passes (lines)</span>
              <input type="number" min={0} max={1000000} step={1} value={reviewText} onChange={(e) => setReviewText(e.target.value)}
                aria-labelledby={`${ids}-review`} aria-invalid={!!reviewError} aria-describedby={`${ids}-review-help`} />
              {reviewError
                ? <span id={`${ids}-review-help`} className="field-error">{reviewError}</span>
                : <span id={`${ids}-review-help`} className="muted small">The card shows how many lines you'd have to review, with a button to split the rest into tasks. Lock files and generated files aren't counted. 0: off.</span>}
            </label>
            <div className="form-section"><span>Done check</span></div>
            <label>
              <span>Check the work with this command before a ticket ends as done</span>
              <input className="mono" value={doneCheck} onChange={(e) => setDoneCheck(e.target.value)} spellCheck={false}
                placeholder="Off. e.g. npm test" aria-describedby={`${ids}-check-help`} autoCapitalize="off" autoCorrect="off" />
              <span id={`${ids}-check-help`} className="muted small setup-hint">
                Runs in the ticket's copy when a run changed files and says it's done. If it fails, Claude fixes it; after 2 failed
                tries the ticket comes back to you. Empty: off.
              </span>
            </label>
            {!doneCheck.trim() && checkFound?.command && (
              <div className="check-suggest">
                <span>Found in {checkFound.from ?? "your folder"}:</span>
                <code>{checkFound.command}</code>
                <button type="button" className="btn small" onClick={() => setDoneCheck(checkFound.command)}>Use it</button>
              </div>
            )}
            <div className="form-section">
              <span>Preparing each ticket's copy</span>
              <button type="button" className="btn small ghost link" onClick={detectAgain} disabled={detecting}>
                {detecting ? "Detecting…" : "↺ Detect again"}
              </button>
            </div>
            <span className="muted small">Files your version history skips (like <code>.env</code>) aren't in a ticket's copy; add them here.</span>
            <div className="field">
              <div className="field-label setup-label">Files to copy {filesAuto && <span className="auto-badge">Auto-detected</span>}</div>
              {copyFiles.length > 0 && (
                <div className="setup-chips">
                  {copyFiles.map((f) => (
                    <span key={f} className="setup-chip">
                      {f}
                      <button type="button" aria-label={`Remove ${f}`} title="Remove" onClick={() => setCopyFiles(copyFiles.filter((x) => x !== f))}>×</button>
                    </span>
                  ))}
                </div>
              )}
              <input className="mono" value={newFile} onChange={(e) => setNewFile(e.target.value)} spellCheck={false}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addFile(); } }}
                placeholder="Add a path or glob, then Enter" aria-label="Add a file to copy" />
              <span className="muted small">
                {filesAuto ? "Found .env* files your version history skips." : "Copied from your folder into each new copy; missing ones are skipped."}
              </span>
            </div>
            <label>
              <span className="setup-label">Setup command {setupAuto && <span className="auto-badge">Auto-detected</span>}</span>
              <textarea className="mono" rows={2} value={setupCommand} onChange={(e) => setSetupCommand(e.target.value)} spellCheck={false}
                placeholder="e.g. npm ci" aria-label="Setup command" aria-describedby={`${ids}-setup-help`} autoCapitalize="off" autoCorrect="off" />
              <span id={`${ids}-setup-help`} className="muted small setup-hint">
                {setupAuto && detected?.setupFrom.length ? `From ${detected.setupFrom.join(", ")}. ` : ""}
                Runs when Claude first needs the project's dependencies.
              </span>
            </label>
            <label>
              <span>Cleanup command <span className="muted small setup-hint">(optional, rarely needed)</span></span>
              <input className="mono" value={cleanupCommand} onChange={(e) => setCleanupCommand(e.target.value)} spellCheck={false}
                placeholder="e.g. docker compose down" aria-label="Cleanup command" aria-describedby={`${ids}-cleanup-help`} autoCapitalize="off" autoCorrect="off" />
              <span id={`${ids}-cleanup-help`} className="muted small setup-hint">Runs in the ticket's copy before the board removes it.</span>
            </label>
            <span className="muted small">
              Teammates and squads moved to the Team tab{onOpenTeam && <> · <button type="button" className="link-btn" onClick={onOpenTeam}>Open Team</button></>}
            </span>
          </>
        )}

        <FormError>{err}</FormError>
        <div className="form-actions">
          {blocker && !saving ? <span className="why-off board-why">{blocker}</span> : <div className="spacer" />}
          <ModalCancel />
          <button type="submit" className="btn primary" disabled={saving || !!blocker} title={blocker ?? undefined}>
            {saving ? (profile ? "Saving…" : "Creating…") : profile ? "Save" : "Create board"}
          </button>
        </div>
        {/* Away from Save, so a thumb can't hit it by mistake. */}
        {profile && (
          <div className="form-danger">
            <button type="button" className="btn ghost danger" onClick={() => setConfirmDelete(true)}>Delete board</button>
          </div>
        )}
      </form>
      {confirmDelete && profile && (
        <ConfirmDialog
          title={`Delete board "${profile.name}"?`}
          confirmLabel="Delete board"
          busyLabel="Deleting…"
          onCancel={() => { setConfirmDelete(false); setDeleteName(""); }}
          onConfirm={remove}
          confirmDisabled={deleteName.trim() !== profile.name.trim()}
        >
          <p>
            Removes {ticketCount === null ? "all" : ticketCount} ticket{ticketCount === 1 ? "" : "s"} with their comments and transcripts
            from <code>~/.claude-kanban</code>. This cannot be undone.
          </p>
          <p className="muted">Your folder <code>{profile.path}</code>, its version history and your Claude Code chats are not touched.</p>
          <label className="confirm-type">
            <span>Type <b>{profile.name}</b> to delete it</span>
            <input value={deleteName} onChange={(e) => setDeleteName(e.target.value)} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              aria-label={`Type ${profile.name} to confirm`} />
          </label>
        </ConfirmDialog>
      )}
    </Modal>
  );
}
