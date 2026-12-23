// Board settings → Where tickets work: in the folder or each in its own copy, and taking turns in the folder. CopySection
// is what the fold "Getting each copy ready" holds (files to copy, setup and cleanup commands); it dims while tickets work
// in the folder.
import { useId } from "react";
import { RefreshIcon } from "../../components/icons";
import { Group, HeadAction, Row, SwitchRow } from "./settingsParts";
import type { BoardForm } from "./useBoardForm";

export function WorkSection({ f }: { f: BoardForm }) {
  const inFolder = f.shownWorkspace === "folder";
  return (
    <Group title="Where tickets work">
      <SwitchRow label="Work in my folder directly" checked={inFolder} disabled={f.noHistory}
        title={f.noHistory ? "Turn on version history above to use copies" : undefined}
        onChange={(on) => f.setWorkspace(on ? "folder" : "worktree")}
        help={f.noHistory
          ? "Copies need version history: turn it on above to give each ticket its own copy."
          : "Off: each ticket works on its own copy. On: tickets change the files in your folder. Affects new tickets only."} />
      <SwitchRow label="One ticket at a time in my folder" checked={f.folderTurns} onChange={f.setFolderTurns}
        help="Off: tickets that work in your folder run at the same time, like several teammates at once. On: they take turns, so two can never change the same file at once." />
    </Group>
  );
}

export function CopySection({ f }: { f: BoardForm }) {
  const id = useId();
  const inFolder = f.shownWorkspace === "folder";
  return (
    <Group title="Files and commands" off={inFolder} offNote="Not used while tickets work in your folder directly."
      action={<HeadAction onClick={f.detectAgain} disabled={f.detecting} icon={<RefreshIcon size={12} aria-hidden />}>{f.detecting ? "Detecting…" : "Detect again"}</HeadAction>}>
      <Row stack label={<>Files to copy {f.filesAuto && <span className="auto-badge">Auto-detected</span>}</>} htmlFor={`${id}-file`}
        help={f.filesAuto
          ? "Found .env* files your version history skips. Missing ones are skipped."
          : "Files your version history skips (like .env) aren't in a copy; add them here. Missing ones are skipped."}>
        {f.copyFiles.length > 0 && (
          <div className="setup-chips">
            {f.copyFiles.map((x) => (
              <span key={x} className="setup-chip">
                {x}
                <button type="button" aria-label={`Remove ${x}`} title="Remove" onClick={() => f.setCopyFiles(f.copyFiles.filter((y) => y !== x))}>×</button>
              </span>
            ))}
          </div>
        )}
        <input id={`${id}-file`} className="mono" value={f.newFile} onChange={(e) => f.setNewFile(e.target.value)} spellCheck={false}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); f.addFile(); } }}
          placeholder="Add a path or glob, then Enter" autoCapitalize="off" autoCorrect="off" />
      </Row>
      <Row stack label={<>Setup command {f.setupAuto && <span className="auto-badge">Auto-detected</span>}</>} htmlFor={`${id}-setup`}
        help={`${f.setupAuto && f.detected?.setupFrom.length ? `From ${f.detected.setupFrom.join(", ")}. ` : ""}Runs when your teammate first needs the project's dependencies.`}>
        <textarea id={`${id}-setup`} className="mono" rows={2} value={f.setupCommand} onChange={(e) => f.setSetupCommand(e.target.value)} spellCheck={false}
          placeholder="e.g. npm ci" autoCapitalize="off" autoCorrect="off" />
      </Row>
      <Row stack label="Cleanup command" htmlFor={`${id}-cleanup`} help="Optional, rarely needed. Runs in the copy before the board removes it.">
        <input id={`${id}-cleanup`} className="mono" value={f.cleanupCommand} onChange={(e) => f.setCleanupCommand(e.target.value)} spellCheck={false}
          placeholder="e.g. docker compose down" autoCapitalize="off" autoCorrect="off" />
      </Row>
    </Group>
  );
}
