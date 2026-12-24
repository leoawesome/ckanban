import { useEffect, useState } from "react";
import { CloseIcon } from "../../components/icons";
import { askedUpdate } from "../../app/newVersion";
import { toast } from "../../components/toast";
import { api, onReconnect, safeHref } from "../../lib/api";
import type { RestartState, UpdateInstall, VersionInfo } from "../../lib/api/types/disk";
import { AiUpdateBanner } from "./AiUpdateBanner";
import { RestartNote } from "./RestartNote";
import { failReason, restartPill, updateView, waitingText } from "./updateText";

/** The `at` of the last "You're on vX" this browser has shown: it shows once per update. */
const SEEN = "ckanban.updateSeen";
const seenAt = () => {
  try { return localStorage.getItem(SEEN); } catch { return null; }
};

/**
 * Under the header on a released board: a new version with Update now, its download and checks, the wait for running
 * work (Restart now), the restart, then "You're on vX" with What's new, or why it failed with Try again. A build from source shows none.
 * With nothing to say about ckanban, the line is about the AI tools (`AiUpdateBanner`): never two update lines at once.
 * `version.install` comes with `GET /api/version` and App keeps it current from `update.updated` events.
 */
export function UpdateBanner({ version, restart, newHidden, onHideNew, phone, hidden }: {
  version: VersionInfo | null;
  restart: RestartState;
  newHidden: boolean;
  onHideNew: () => void;
  /** A computer's top bar already says that a restart waits; a phone has no room there, so it gets a strip here. */
  phone: boolean;
  /** The board isn't answering: its own strip shows instead (this keeps its state for when the board is back). */
  hidden?: boolean;
}) {
  const [install, setInstall] = useState<UpdateInstall | null>(null);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [startedHere, setStartedHere] = useState(false);
  const [restartAsked, setRestartAsked] = useState(false);
  const [failHiddenAt, setFailHiddenAt] = useState<string | null>(null);
  const [doneHidden, setDoneHidden] = useState(false);
  // Read once: the line stays for this page after it is first shown, and not on the next load.
  const [justSeen] = useState(seenAt);

  useEffect(() => {
    setInstall(version?.install ?? null);
  }, [version]);
  useEffect(() => {
    return onReconnect(() => setRestartAsked(false));
  }, []);

  const just = version?.justUpdated ?? null;
  const failKey = install?.finishedAt ?? "";
  const view = updateView(version, install, restart, {
    asking, restartAsked, askError, startedHere, newHidden,
    doneHidden: doneHidden || (!!just && justSeen === just.at),
    failHidden: !askError && failHiddenAt === failKey,
  });
  useEffect(() => {
    if (view?.kind === "done" && just) {
      try { localStorage.setItem(SEEN, just.at); } catch {}
    }
  }, [view?.kind, just]);
  // Pressed here: this page loads the new version at once, not at its next quiet moment.
  useEffect(() => { if (startedHere || restartAsked) askedUpdate(!!view && !["failed", "upToDate", "done"].includes(view.kind)); }, [startedHere, restartAsked, view?.kind]);
  if (hidden) return null;
  if (!view) {
    const wait = phone ? restartPill(restart) : null;
    return wait ? <div className="restart-strip" role="status"><RestartNote note={wait} /></div> : <AiUpdateBanner />;
  }

  const start = async () => {
    setAsking(true);
    setAskError(null);
    setFailHiddenAt(null);
    setStartedHere(true);
    try {
      const { alreadyRunning: _a, ...state } = await api.updateNow();
      setInstall(state);
    } catch (e) {
      setAskError((e as Error).message || "The board didn't answer.");
    } finally {
      setAsking(false);
    }
  };
  const restartNow = async () => {
    setRestartAsked(true);
    try {
      await api.restartNow();
    } catch (e) {
      setRestartAsked(false);
      toast(`Couldn't restart: ${(e as Error).message || "the board didn't answer."}`, { tone: "error" });
    }
  };
  const hide = (title: string, onClick: () => void) => (
    <button className="icon-btn" aria-label="Dismiss" title={title} onClick={onClick}><CloseIcon size={14} /></button>
  );
  const whatsNew = (url: string | null) => {
    const href = safeHref(url);
    return href && <> <a href={href} target="_blank" rel="noreferrer">What's new</a></>;
  };
  const v = (s: string | null) => (s ? `v${s}` : "the new version");

  switch (view.kind) {
    case "new":
      return (
        <div className="banner update-banner has-action" role="status" aria-live="polite">
          <span>
            <b>ckanban v{view.latest} is out</b> (you have v{view.current}).
            {whatsNew(view.url)}
          </span>
          <button className="btn primary" onClick={() => void start()}>Update now</button>
          {hide("Hide until next time", onHideNew)}
        </div>
      );
    case "installing":
      return (
        <div className="banner update-banner" role="status" aria-live="polite">
          <span className="update-line"><span className="spinner" aria-hidden />Downloading and checking {v(view.version)}…</span>
        </div>
      );
    case "waiting":
      return (
        <div className="banner update-banner wait has-action" role="status" aria-live="polite">
          <span>
            <b>{v(view.version)} is installed.</b> {waitingText(view)}{" "}
            <span id="restart-warning">Restart now interrupts active work{view.phase === "holding" ? "." : ", which resumes afterward."}</span>
          </span>
          <button className="btn" aria-describedby="restart-warning" onClick={() => void restartNow()}>Restart now</button>
        </div>
      );
    case "restartYourself":
      return (
        <div className="banner update-banner wait" role="status" aria-live="polite">
          <span><b>{v(view.version)} is installed.</b> This board runs in a terminal, so it doesn't restart by itself: stop it and start it again to use the new version.</span>
        </div>
      );
    case "restarting":
      return (
        <div className="banner update-banner wait" role="status" aria-live="polite">
          <span className="update-line"><span className="spinner" aria-hidden />Restarting into {v(view.version)}. The page comes back by itself in a few seconds.</span>
        </div>
      );
    case "done":
    case "upToDate":
      return (
        <div className="banner update-banner done" role="status" aria-live="polite">
          <span><b>{view.kind === "done" ? `You're on v${view.version}.` : `You already have the latest version (v${view.version}).`}</b>{view.kind === "done" && whatsNew(view.url)}</span>
          {hide("Hide", () => (view.kind === "done" ? setDoneHidden(true) : setStartedHere(false)))}
        </div>
      );
    case "failed":
      return (
        <div className="banner update-banner fail has-action" role="alert">
          <span><b>The update didn't install.</b> {failReason(view.reason)} You're still on v{view.current}.</span>
          <button className="btn" onClick={() => void start()}>Try again</button>
          {hide("Hide", () => (askError ? setAskError(null) : setFailHiddenAt(failKey)))}
        </div>
      );
  }
}
