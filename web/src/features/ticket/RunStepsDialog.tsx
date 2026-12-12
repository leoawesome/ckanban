import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { Modal, useModalClose } from "../../components/Modal";
import { NOTHING_RISKY, STEPS_TITLE, STEPS_WHY, listHead, moreText, type RunStepsEntry } from "../board/runSteps";

/**
 * What the last run did, opened from the ticket's ⋯ menu (only once the ticket has `runSteps`): the newest run's
 * commands worth a look (pushes, installs, deletes outside the folder, data sent online) and the files it changed, read
 * or tried to change. The list is fetched when the dialog opens, never before. A centred dialog on a computer, Modal's
 * bottom sheet on a phone.
 */
export function RunStepsDialog({ slug, ticketId, onClose }: { slug: string; ticketId: string; onClose: () => void }) {
  const [runs, setRuns] = useState<RunStepsEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    api.runSteps(slug, ticketId).then((r) => { if (live) setRuns(r.runs); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [slug, ticketId]);
  const last = runs?.[0];
  const more = last ? Math.max(0, last.riskyCount - last.risky.length) : 0;
  return (
    <Modal title={STEPS_TITLE} onClose={onClose} className="run-steps-modal" focusDialog>
      <div className="rs-body">
        <p className="rs-intro">{STEPS_WHY}</p>
        {failed ? <p className="rs-intro">Couldn't load the list. Close it and try again.</p>
          : !runs ? <p className="rs-intro">Loading…</p>
          : !last ? <p className="rs-none">{NOTHING_RISKY}</p>
          : (
            <>
              {last.riskyCount === 0 ? <p className="rs-none">{NOTHING_RISKY}</p> : (
                <ul className="rs-steps">
                  {last.risky.map((st, i) => (
                    <li key={i}>
                      <span className="rs-label">{st.label}{st.failed && <span className="rs-failed"> (it didn't go through)</span>}</span>
                      <code className="rs-cmd">{st.command}</code>
                    </li>
                  ))}
                  {more > 0 && <li className="rs-more">and {more} more</li>}
                </ul>
              )}
              <FileList label="Changed" files={last.changed} count={last.changedCount} />
              <FileList label="Read" files={last.read} count={last.readCount} />
              {last.triedCount > 0 && (
                <details className="rs-files">
                  <summary>{listHead("Tried to change but couldn't", last.triedCount)}</summary>
                  <ul className="rs-list">
                    {last.tried.map((t) => <li key={t.path}>{t.path}<span className="rs-why">{t.why}</span></li>)}
                    {moreText(last.triedCount, last.tried.length) && <li className="rs-more">{moreText(last.triedCount, last.tried.length)}</li>}
                  </ul>
                </details>
              )}
            </>
          )}
      </div>
      <Foot />
    </Modal>
  );
}

function Foot() {
  const close = useModalClose();
  return (
    <div className="rs-foot">
      <button type="button" className="btn" onClick={close}>Close</button>
    </div>
  );
}

function FileList({ label, files, count }: { label: string; files: string[]; count: number }) {
  if (count === 0) return null;
  const more = moreText(count, files.length);
  return (
    <details className="rs-files">
      <summary>{listHead(label, count)}</summary>
      <ul className="rs-list">
        {files.map((f) => <li key={f}>{f}</li>)}
        {more && <li className="rs-more">{more}</li>}
      </ul>
    </details>
  );
}
