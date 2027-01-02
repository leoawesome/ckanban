// Board settings → the board's name and folder (with the version history offer), keeping the computer awake, publishing,
// and Delete board, the page's last group (the typed-name confirm lives in BoardSettingsDialog).
import { useEffect, useId, useRef } from "react";
import { usePhone } from "../../hooks/usePhone";
import { hostKind, machine } from "../../lib/host";
import { DiskAccessRow } from "../diskaccess/DiskAccessRow";
import { VersionHistoryOffer } from "../board/VersionHistoryOffer";
import { Group, Row, SwitchRow } from "./settingsParts";
import { PICK_FOLDER_ERROR, type BoardForm } from "./useBoardForm";
import { deleteHelp } from "./boardSettingsText";

export function GeneralSection({ f }: { f: BoardForm }) {
  const id = useId();
  const m = machine();
  const phone = usePhone();
  const folder = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  // The server refused the folder on Save: go to the field, which may be scrolled away.
  useEffect(() => { if (f.pathErr) folder.current?.focus(); }, [f.pathErr]);
  const pathError = !f.path.trim() ? "Add the folder." : f.pathErr;
  return (
    <>
      <Group title="Board">
        <Row label={<>Name<span className="req" aria-hidden>*</span></>} htmlFor={`${id}-name`}
          error={!f.name.trim() ? "Give the board a name." : null}>
          {(ids) => <input id={`${id}-name`} className="bset-text" aria-required="true" value={f.name} onChange={(e) => f.typeName(e.target.value)} placeholder="My app"
            aria-invalid={!f.name.trim() || undefined} aria-describedby={!f.name.trim() ? ids.help : undefined} />}
        </Row>
        <Row stack label="Folder" htmlFor={`${id}-path`}
          help="Tickets work in this folder, or in their own copy of it (see Where tickets work).">
          {(ids) => {
            const props = {
              ref: (el: HTMLInputElement | HTMLTextAreaElement | null) => { folder.current = el; },
              id: `${id}-path`, value: f.path, spellCheck: false, autoCapitalize: "off", autoCorrect: "off",
              "aria-invalid": !!pathError || undefined,
              "aria-describedby": pathError ? `${id}-path-err ${ids.help}` : ids.help,
              placeholder: hostKind() === "mac" ? "/Users/you/dev/my-app" : "/home/you/dev/my-app",
            };
            return <>
                <div className="path-row bset-path">
                  {phone ? <textarea {...props} rows={1} enterKeyHint="done"
                    onChange={(e) => f.choose(e.target.value.replace(/[\r\n]/g, ""))}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                      e.preventDefault();
                      e.currentTarget.form?.requestSubmit();
                    }} /> : <input {...props} onChange={(e) => f.choose(e.target.value)} />}
                  {pathError && <div id={`${id}-path-err`} className="field-error" role="alert">{pathError}</div>}
                  {hostKind() === "mac" && <button type="button" className="btn" onClick={f.browse} disabled={f.picking}>{f.picking ? "Choosing…" : "Browse…"}</button>}
                </div>
                {f.pickErr && <div className="field-error" role="alert">{PICK_FOLDER_ERROR}</div>}
                <VersionHistoryOffer path={f.path} onRepo={f.setRepo} />
              </>;
          }}
        </Row>
      </Group>
      <Group title={`This ${m}`}>
        <SwitchRow label={`Keep this ${m} awake while a teammate works`} checked={f.keepAwake} onChange={f.setKeepAwake}
          help={`Only while this board's work runs. The screen can still turn off.`} />
        <DiskAccessRow />
      </Group>
      <Group title="Publishing">
        <SwitchRow label="Artifacts" checked={f.artifacts} onChange={f.setArtifacts}
          help="Claude teammates can publish, read and update artifacts. Messages with an artifact link always can." />
      </Group>
    </>
  );
}

/** The page's last group. */
export function DeleteGroup({ ticketCount, onDelete }: { ticketCount: number | null; onDelete: () => void }) {
  return (
    <Group title="Delete">
      <Row label="Delete this board" help={deleteHelp(ticketCount)}>
        <button type="button" className="btn danger outline bset-delete" onClick={onDelete}>Delete board…</button>
      </Row>
    </Group>
  );
}
