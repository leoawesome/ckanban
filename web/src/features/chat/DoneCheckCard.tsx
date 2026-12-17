import { useDeskName } from "../ticket/DeskName";
import { useState } from "react";
import { api, type DoneCheck } from "../../lib/api";
import { CheckIcon, ClockIcon, CloseIcon } from "../../components/icons";
import { fullTime, timeAgo } from "../../lib/time";
import { checkTitle, checkTone } from "./doneCheckText";

/**
 * One done check in the ticket's chat (the board's `doneChecks`, placed by time): running, passed, failed while Claude
 * fixes it, or back with the user with Try again and Mark done anyway. `last`: the ticket's newest check; `running`:
 * the ticket's run is going (a "running" check that isn't is one a restart cut off).
 */
export function DoneCheckCard({ slug, ticketId, check, last, running, onError }: {
  slug: string;
  ticketId: string;
  check: DoneCheck;
  last: boolean;
  running: boolean;
  onError: (msg: string) => void;
}) {
  const { Who } = useDeskName();
  const [busy, setBusy] = useState<"retry" | "override" | null>(null);
  const live = check.state === "running" && last && running;
  const tone = checkTone(check, live);
  const title = checkTitle(check, live);
  const act = async (action: "retry" | "override") => {
    setBusy(action);
    try {
      await api.doneCheck(slug, ticketId, action);
    } catch (e: any) {
      onError(e.message);
    } finally {
      setBusy(null);
    }
  };
  const icon = tone === "ok" ? <CheckIcon size={14} /> : tone === "err" ? <CloseIcon size={14} /> : live ? <ClockIcon size={14} /> : null;
  const asks = check.state === "gaveUp" && last && !running;
  return (
    <div className={`done-check ${tone}`} role={asks ? "group" : undefined} aria-label={asks ? "Done check came back to you" : undefined}>
      <div className="done-check-title">
        {icon && <span className="done-check-icon" aria-hidden>{icon}</span>}
        <span>{title}{live && <> <code>{check.command}</code></>}</span>
      </div>
      {live && (
        <div className="done-check-sub">
          Started <span title={fullTime(check.startedAt ?? check.at)}>{timeAgo(check.startedAt ?? check.at)}</span>. {Who} said it's done; the
          ticket moves on once this passes.
        </div>
      )}
      {check.state === "gaveUp" && check.note && <div className="done-check-sub">{Who}'s note: “{check.note}”</div>}
      {(check.state === "failed" || check.state === "gaveUp") && (
        <details className="done-check-out">
          <summary>Show the last lines of the output</summary>
          <pre>{check.output?.trim() || (check.timedOut ? "(it printed nothing before it ran out of time)" : "(it printed nothing)")}</pre>
          <div className="muted small">
            <code>{check.command}</code> · {check.timedOut ? "ran out of time" : check.exitCode == null ? "could not run" : `exit code ${check.exitCode}`}
          </div>
        </details>
      )}
      {asks && (
        <div className="done-check-acts">
          <button type="button" className="btn primary" disabled={!!busy} onClick={() => act("retry")}>{busy === "retry" ? "Starting…" : "Try again"}</button>
          <button type="button" className="btn" disabled={!!busy} onClick={() => act("override")}>{busy === "override" ? "Saving…" : "Mark done anyway"}</button>
        </div>
      )}
    </div>
  );
}
