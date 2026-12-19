import { EFFORTS, MODELS, modelOptions } from "../../lib/models";
import { useEffect, useId, useMemo, useState } from "react";
import { api, type ClaudeProject, type Profile } from "../../lib/api";
import { Modal, ModalCancel } from "../../components/Modal";
import { FormError } from "../../components/formParts";
import { Select } from "../../components/Select";
import { timeAgo } from "../../lib/time";
import { VersionHistoryOffer } from "../board/VersionHistoryOffer";
import { hostKind } from "../../lib/host";
import { unpickedAi, useProviders } from "../../hooks/useProviders";
import { PICK_FOLDER_ERROR, useBoardForm } from "./useBoardForm";

/**
 * The New board window: a folder (recent Claude Code folders, Browse… or a typed path) and a name, the rest under
 * "More options". Its form state and save live in useBoardForm, shared with Board settings (BoardSettingsDialog.tsx).
 */
export function ProfileDialog({ onClose, onSaved }: {
  onClose: () => void;
  onSaved: (p: Profile) => void;
}) {
  const f = useBoardForm(null);
  const { name, path, model, effort, ultracode, saving } = f;
  const claude = unpickedAi(useProviders()) === "claude";
  const [recent, setRecent] = useState<ClaudeProject[] | null>(null);
  const [filter, setFilter] = useState("");
  // A new board asks only for a folder and a name; the rest waits under "More options".
  const [more, setMore] = useState(false);
  // The 4 most recent folders, all of them after "Show all"; the path box only after "Type a path".
  const [showAll, setShowAll] = useState(false);
  const [typing, setTyping] = useState(false);

  useEffect(() => {
    api.claudeProjects().then(setRecent).catch(() => setRecent([]));
  }, []);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = recent ?? [];
    const found = q ? list.filter((p) => p.path.toLowerCase().includes(q)) : list;
    return showAll ? found : found.slice(0, 4);
  }, [recent, filter, showAll]);
  // A folder from Browse (or typed) that isn't one of the rows shows in the path box, so the user sees what was picked.
  const pathShown = typing || f.pickErr || (!!path && !shown.some((p) => p.path === path));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || f.capError) return;
    f.setSaving(true);
    try {
      onSaved(await api.createProfile(f.createBody()));
    } catch (e: any) {
      f.setErr(e.message);
      f.setSaving(false);
    }
  };

  const customModel = model && !MODELS.includes(model) ? model : null;
  // Why Save is off, said next to it.
  const blocker = !path.trim() ? "Pick a folder first." : !name.trim() ? "Give the board a name." : null;
  const ids = useId();

  return (
    <Modal title="New board" onClose={onClose} wide guard={f.dirty} guardKind="changes">
      <form className="form" onSubmit={submit}>
        <div className="field">
          <div className="field-label">Pick a folder</div>
          <div className="picker" role="listbox" aria-label="Recent folders">
            {showAll && recent && recent.length > 6 && (
              <input className="picker-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter…" aria-label="Filter folders" />
            )}
            {recent === null && <div className="picker-empty">Loading…</div>}
            {recent !== null && shown.length === 0 && (
              <div className="picker-empty">{recent.length ? "No match." : `No recent project folders. ${hostKind() === "mac" ? "Browse for one." : "Type its path."}`}</div>
            )}
            {shown.map((p) => (
              <button
                type="button"
                key={p.path}
                role="option"
                aria-selected={path === p.path}
                className={`picker-row ${path === p.path ? "selected" : ""}`}
                onClick={() => f.choose(p.path)}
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
          <div className="picker-links">
            {recent && recent.length > 4 && (
              <button type="button" className="link-btn" onClick={() => { setShowAll((v) => !v); setFilter(""); }}>{showAll ? "Show fewer" : "Show all"}</button>
            )}
            {/* The folder chooser is the Mac's own; on Linux the path is typed. */}
            {hostKind() === "mac" && <button type="button" className="link-btn" onClick={f.browse} disabled={f.picking}>{f.picking ? "Choosing…" : "Browse…"}</button>}
            {!pathShown && <button type="button" className="link-btn" onClick={() => setTyping(true)}>Type a path</button>}
          </div>
          {pathShown && (
            <div className="path-row">
              <input value={path} onChange={(e) => f.choose(e.target.value)} placeholder={hostKind() === "mac" ? "/Users/you/dev/my-app" : "/home/you/dev/my-app"} spellCheck={false}
                aria-label="Folder path" autoFocus={typing && !path} />
            </div>
          )}
          {f.pickErr && <div className="field-error" role="alert">{PICK_FOLDER_ERROR}</div>}
        </div>

        <label>
          <span>Name<span className="req" aria-hidden>*</span></span>
          <input className="new-board-name" aria-required="true" value={name} onChange={(e) => f.typeName(e.target.value)} placeholder="My app" />
        </label>
        <VersionHistoryOffer path={path} onRepo={f.setRepo} />

        <button type="button" className="link-btn more-options" aria-expanded={more} onClick={() => setMore((v) => !v)}>
          {more ? "Fewer options" : "More options"}
        </button>

        {more && <>
        <label className="check-row board-switch ws-check" title={f.noHistory ? "Turn on version history above to use copies" : undefined}>
          <input type="checkbox" checked={f.shownWorkspace === "folder"} disabled={f.noHistory}
            aria-labelledby={`${ids}-ws`} aria-describedby={`${ids}-ws-help`}
            onChange={(e) => f.setWorkspace(e.target.checked ? "folder" : "worktree")} />
          <span>
            <span id={`${ids}-ws`}>Work in my folder directly</span>
            <span id={`${ids}-ws-help`} className="muted small">
              {f.noHistory
                ? "Copies need version history: turn it on above to give each ticket its own copy."
                : "On: tickets change the files in your folder. Off: each ticket works on its own copy."}
            </span>
          </span>
        </label>
        <label className="check-row board-switch">
          <input type="checkbox" checked={f.folderTurns} aria-labelledby={`${ids}-turns`} aria-describedby={`${ids}-turns-help`}
            onChange={(e) => f.setFolderTurns(e.target.checked)} />
          <span>
            <span id={`${ids}-turns`}>One ticket at a time in my folder</span>
            <span id={`${ids}-turns-help`} className="muted small">
              Off: tickets that work in your folder run at the same time, like several people in one folder. On: they take turns, so two can never change the same file at once.
            </span>
          </span>
        </label>

        {/* Claude's own settings: left out where Claude isn't set up. Each teammate has its own model. */}
        {claude && <>
        <div className="row two">
          <label>
            Model
            <Select
              ariaLabel="Model"
              ariaDescribedBy={`${ids}-model-help`}
              value={model}
              onChange={f.setModel}
              options={[
                { value: "", label: f.claudeModel ? `Claude default (${f.claudeModel})` : "Claude default", hint: "follows ~/.claude/settings.json" },
                ...modelOptions(customModel),
              ]}
            />
            <span id={`${ids}-model-help`} className="muted small">Tickets can override it. Changes apply from the next run.</span>
          </label>
        </div>
        <div className="row two">
          <label>
            Reasoning effort
            <Select
              ariaLabel="Reasoning effort"
              value={effort}
              onChange={f.setEffort}
              options={[{ value: "", label: "Claude default" }, ...EFFORTS.map((e) => ({ value: e, label: e }))]}
            />
            <span className="muted small">Tickets can override it.</span>
          </label>
          <label className="check-row board-switch ultracode-row">
            <input type="checkbox" checked={ultracode} onChange={(e) => f.setUltracode(e.target.checked)} />
            <span>
              Ultracode
              <span className="muted small">
                Extra agents on every big task: more thorough, uses much more of your plan.
              </span>
            </span>
          </label>
        </div>
        </>}
        </>}

        <FormError>{f.err}</FormError>
        <div className="form-actions">
          {blocker && !saving ? <span className="why-off board-why">{blocker}</span> : <div className="spacer" />}
          <ModalCancel />
          <button type="submit" className="btn primary" disabled={saving || !!blocker} title={blocker ?? undefined}>
            {saving ? "Creating…" : "Create board"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
