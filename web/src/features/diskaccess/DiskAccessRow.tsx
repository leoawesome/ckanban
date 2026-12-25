import { Row } from "../settings/settingsParts";
import { DiskAccessSteps } from "./DiskAccessSteps";
import { OPENS_FINDER, READS_ALL, useDiskAccess, useOpenSettings } from "./useDiskAccess";

/** Board settings, "This Mac": whether Full Disk Access is on, and the way to it. It works without the notice. */
export function DiskAccessRow() {
  const { access } = useDiskAccess();
  const { opening, opened, error, open } = useOpenSettings();
  if (!access?.supported) return null;
  const on = access.granted === true;
  return (
    <Row label={<>Full Disk Access <span className={`badge access-state${on ? " on" : ""}`}>{on ? "On" : access.granted === false ? "Off" : "Can't tell"}</span></>}
      error={error}
      help={<>
        Stops the "access data from other apps" popup, for all boards. {READS_ALL("this Mac")}
        {!access.here && <> Change it in System Settings on the Mac itself.</>}
        {access.here && !opened && !on && <> {OPENS_FINDER}</>}
        {access.here && opened && !on && <DiskAccessSteps then="This row then says On." />}
      </>}>
      {access.here && <button type="button" className="btn" disabled={opening} onClick={() => void open()}>Open Mac settings</button>}
    </Row>
  );
}
