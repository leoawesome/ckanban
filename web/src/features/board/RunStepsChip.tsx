import { useEffect, useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { ChipPopover } from "./ChipPopover";
import {
  NOTHING_RISKY, STEPS_TITLE, STEPS_WHY, listHead, moreText, quietChipText, stepsChipText, stepsToShow, unseenSteps,
  type RunStepsEntry,
} from "./runSteps";

/**
 * What the last run did (`ticket.runSteps`, worked out by the board when a run ends). On a card: "N steps to check"
 * while commands worth a look (pushes, installs, deletes outside the folder, data sent online) wait for the user. In
 * the ticket panel (`always`) it also shows quietly once they are seen, so the files the run read, changed or tried to
 * change stay one click away. A click opens the list (fetched then); Seen hides the card's chip until a run adds more.
 */
export function RunStepsChip({ slug, ticket, always, disabled, onError }: {
  slug?: string; ticket: Pick<Ticket, "id" | "runSteps">; always?: boolean; disabled?: boolean; onError?: (msg: string) => void;
}) {
  const s = ticket.runSteps;
  const unseen = unseenSteps(ticket);
  const gone = !s || (!always && unseen === 0);
  return (
    <ChipPopover chipClass={`same-files run-steps${unseen > 0 ? "" : " quiet"}`}
      chipTitle={unseen > 0 ? "Commands worth a look in this ticket's runs. Click to see them." : "What the last run did. Click to see."}
      chip={<>{unseen > 0 && <span className="same-files-mark" aria-hidden>!</span>}{s ? (unseen > 0 ? stepsChipText(unseen) : quietChipText(s)) : ""}</>}
      label={STEPS_TITLE} disabled={disabled} gone={gone} focus=".sf-row .btn">
      {(close) => <StepsPanel slug={slug} ticketId={ticket.id} unseen={unseen} close={close} onError={onError} />}
    </ChipPopover>
  );
}

function StepsPanel({ slug, ticketId, unseen, close, onError }: {
  slug?: string; ticketId: string; unseen: number; close: () => void; onError?: (msg: string) => void;
}) {
  const [runs, setRuns] = useState<RunStepsEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!slug) return;
    let live = true;
    api.runSteps(slug, ticketId).then((r) => { if (live) setRuns(r.runs); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [slug, ticketId]);
  const seen = async () => {
    if (!slug) return;
    setSaving(true);
    try {
      await api.runStepsSeen(slug, ticketId);
      close();
    } catch (e: any) {
      onError?.(e.message);
    } finally {
      setSaving(false);
    }
  };
  const last = runs?.[0];
  const groups = runs ? stepsToShow(runs, unseen) : [];
  return (
    <>
      <h3>{STEPS_TITLE}</h3>
      <p className="sf-why">{STEPS_WHY}</p>
      {!slug ? null : failed ? <p className="sf-why">Couldn't load the list. Close it and try again.</p>
        : !runs ? <p className="sf-why">Loading…</p>
        : (
          <>
            {groups.length === 0 ? <p className="rs-none">{NOTHING_RISKY}</p> : groups.map((g) => (
              <div key={g.run} className="rs-group">
                {groups.length > 1 && <div className="rs-run">Run {g.run}</div>}
                <ul className="rs-steps">
                  {g.steps.map((st, i) => (
                    <li key={i}>
                      <span className="rs-label">{st.label}{st.failed && <span className="rs-failed"> (it didn't go through)</span>}</span>
                      <code className="rs-cmd">{st.command}</code>
                    </li>
                  ))}
                  {g.more > 0 && <li className="sf-more">and {g.more} more</li>}
                </ul>
              </div>
            ))}
            {last && <FileList label="Changed" files={last.changed} count={last.changedCount} />}
            {last && <FileList label="Read" files={last.read} count={last.readCount} />}
            {last && last.triedCount > 0 && (
              <details className="rs-files">
                <summary>{listHead("Tried to change but couldn't", last.triedCount)}</summary>
                <ul className="sf-files">
                  {last.tried.map((t) => <li key={t.path}>{t.path}<span className="rs-why">{t.why}</span></li>)}
                  {moreText(last.triedCount, last.tried.length) && <li className="sf-more">{moreText(last.triedCount, last.tried.length)}</li>}
                </ul>
              </details>
            )}
          </>
        )}
      <div className="sf-row">
        <button type="button" className="btn small" onClick={(e) => { e.stopPropagation(); close(); }}>Close</button>
        {slug && unseen > 0 && (
          <button type="button" className="btn primary small" disabled={saving} onClick={(e) => { e.stopPropagation(); void seen(); }}>
            {saving ? "Saving…" : "Seen"}
          </button>
        )}
      </div>
    </>
  );
}

function FileList({ label, files, count }: { label: string; files: string[]; count: number }) {
  if (count === 0) return null;
  const more = moreText(count, files.length);
  return (
    <details className="rs-files">
      <summary>{listHead(label, count)}</summary>
      <ul className="sf-files">
        {files.map((f) => <li key={f}>{f}</li>)}
        {more && <li className="sf-more">{more}</li>}
      </ul>
    </details>
  );
}
