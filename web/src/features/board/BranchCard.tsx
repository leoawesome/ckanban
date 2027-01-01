import { useState } from "react";
import type { Ticket } from "../../lib/api";
import { BranchIcon } from "../../components/icons";

/** Claude offered to branch the ticket (propose_branch); the click does the branching. */
export function BranchCard({ reason, of, branch, here, running, onBranch, onOpen }: {
  reason: string;
  /** In a teammate's chat: the title of the ticket it copies. */
  of?: string;
  /** The branch made after this offer, if any. */
  branch: Pick<Ticket, "id" | "title"> | undefined;
  /** The offer was copied into this ticket: this ticket is the branch. */
  here: boolean;
  running: boolean;
  onBranch: () => Promise<void>;
  onOpen: (id: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const done = here || !!branch;
  return (
    <div className={`proposal branch-card ${done ? "applied" : ""}`}>
      <div className="proposal-head">
        <span className="proposal-tag"><BranchIcon size={12} /> Try another direction</span>
      </div>
      {of && <div className="proposal-title">{of}</div>}
      {reason && <div className="branch-reason">{reason}</div>}
      <div className="proposal-actions">
        {here ? (
          <span className="badge ok">Copied: this is the copy</span>
        ) : branch ? (
          <>
            <span className="badge ok">Copied</span>
            <button className="link-btn ticket-link" onClick={() => onOpen(branch.id)}>{branch.title}</button>
          </>
        ) : (
          <>
            <button className="btn primary small" disabled={busy || running} title={running ? "Wait until your teammate is done" : undefined}
              onClick={async () => { setBusy(true); try { await onBranch(); } finally { setBusy(false); } }}>
              {busy ? "Copying…" : "Copy ticket"}
            </button>
            <span className="muted small">
              {running ? "Wait until your teammate is done." : of ? "New ticket in Planning with a copy of its conversation and saved work. That one stays as it is." : "New ticket in Planning with a copy of this conversation and the saved work. This one stays as it is."}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
