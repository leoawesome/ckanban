// Board settings → General: the board's name and folder (with the version history offer), keeping the computer awake,
// and Delete board (the typed-name confirm lives in BoardSettingsDialog).
import { useId } from "react";
import { hostKind, machine } from "../../lib/host";
import { VersionHistoryOffer } from "../board/VersionHistoryOffer";
import { Group, Row, SwitchRow } from "./settingsParts";
import { PICK_FOLDER_ERROR, type BoardForm } from "./useBoardForm";

export function GeneralSection({ f, ticketCount, onDelete }: { f: BoardForm; ticketCount: number | null; onDelete: () => void }) {
  const id = useId();
  const m = machine();
  const tickets = ticketCount === null ? "all its tickets" : `its ${ticketCount} ticket${ticketCount === 1 ? "" : "s"}`;
  return (
    <>
      <Group title="Board">
        <Row label={<>Name<span className="req" aria-hidden>*</span></>} htmlFor={`${id}-name`}
          error={!f.name.trim() ? "Give the board a name." : null}>
          {(ids) => <input id={`${id}-name`} className="bset-text" aria-required="true" value={f.name} onChange={(e) => f.typeName(e.target.value)} placeholder="My app"
            aria-invalid={!f.name.trim() || undefined} aria-describedby={!f.name.trim() ? ids.help : undefined} />}
        </Row>
        <Row stack label="Folder" htmlFor={`${id}-path`} error={!f.path.trim() ? "Add the folder." : null}
          help="Tickets work in this folder, or in their own copy of it (see Where tickets work).">
          {(ids) => <>
          <div className="path-row bset-path">
            <input id={`${id}-path`} value={f.path} onChange={(e) => f.choose(e.target.value)} spellCheck={false}
              aria-invalid={!f.path.trim() || undefined} aria-describedby={ids.help}
              placeholder={hostKind() === "mac" ? "/Users/you/dev/my-app" : "/home/you/dev/my-app"} autoCapitalize="off" autoCorrect="off" />
            {hostKind() === "mac" && <button type="button" className="btn" onClick={f.browse} disabled={f.picking}>{f.picking ? "Choosing…" : "Browse…"}</button>}
          </div>
          {f.pickErr && <div className="field-error" role="alert">{PICK_FOLDER_ERROR}</div>}
          <VersionHistoryOffer path={f.path} onRepo={f.setRepo} />
          </>}
        </Row>
      </Group>
      <Group title={`This ${m}`}>
        <SwitchRow label={`Keep this ${m} awake while a teammate works`} checked={f.keepAwake} onChange={f.setKeepAwake}
          help={`Only while this board's work runs. The screen can still turn off.`} />
      </Group>
      <Group title="Publishing">
        <SwitchRow label="Artifacts" checked={f.artifacts} onChange={f.setArtifacts}
          help="Claude teammates can publish, read and update artifacts. Messages with an artifact link always can." />
      </Group>
      <Group title="Delete">
        <Row label="Delete this board" help={`Removes ${tickets} with their chats. Your folder and its version history stay as they are.`}>
          <button type="button" className="btn danger outline bset-delete" onClick={onDelete}>Delete board…</button>
        </Row>
      </Group>
    </>
  );
}
