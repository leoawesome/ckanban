import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { DiskAccessSteps } from "./DiskAccessSteps";
import { OPENS_FINDER, READS_ALL, useDiskAccess, useOpenSettings } from "./useDiskAccess";

/** How long "it is on" stays before the notice is gone. */
const DONE_MS = 10_000;

/**
 * Under the header after macOS asked for access to other apps' data: offers Full Disk Access, which ends that popup.
 * On the Mac the board runs on, the button opens the settings there and shows the steps; anywhere else it is text only.
 * It goes by itself once the access is on, and for good (every board) with Don't show again.
 */
export function DiskAccessNotice() {
  const { access, setAccess } = useDiskAccess();
  const { opening, opened, error, open } = useOpenSettings();
  const [hideError, setHideError] = useState<string | null>(null);
  const [justOn, setJustOn] = useState(false);
  const shown = useRef(false);

  useEffect(() => {
    if (access?.notice) {
      shown.current = true;
      setJustOn(false);
    } else if (shown.current && access) {
      shown.current = false;
      setJustOn(access.granted === true);
    }
  }, [access]);
  useEffect(() => {
    if (!justOn) return;
    const t = setTimeout(() => setJustOn(false), DONE_MS);
    return () => clearTimeout(t);
  }, [justOn]);

  if (!access?.supported) return null;
  if (!access.notice) {
    return justOn ? <div className="banner access-banner done" role="status"><span>Full Disk Access is on. The popup won't come back.</span></div> : null;
  }
  const dismiss = async () => {
    setHideError(null);
    try {
      setAccess(await api.dismissDiskAccess());
    } catch (e) {
      setHideError(`Couldn't turn it off: ${(e as Error).message || "the board didn't answer."}`);
    }
  };
  const wrong = error ?? hideError;
  return (
    <>
      <div className="banner access-banner" role="status">
        <span>
          {access.here
            ? "macOS asked for access to other apps' data. Full Disk Access stops this popup."
            : "macOS asked for access to other apps' data. Turn on Full Disk Access at your Mac to stop this popup."}
          <span className="access-help">{READS_ALL(access.here ? "this Mac" : "it")}{access.here && !opened && ` ${OPENS_FINDER}`}</span>
          {wrong && <span className="field-error" role="alert">{wrong}</span>}
        </span>
        {access.here && !opened && <button className="btn primary" disabled={opening} onClick={() => void open()}>Turn on Full Disk Access</button>}
        <button className={access.here ? "btn ghost" : "btn"} onClick={() => void dismiss()}>Don't show again</button>
      </div>
      {access.here && opened && (
        <div className="access-open" role="status">
          <DiskAccessSteps then="This notice then goes away by itself." />
          <button className="btn" disabled={opening} onClick={() => void open()}>Open both windows again</button>
        </div>
      )}
    </>
  );
}
