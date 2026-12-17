import { useDeskName } from "./DeskName";
import { useState } from "react";
import type { Ticket } from "../../lib/api";
import { modelWarning, usedVersion, type ModelWarning } from "../../lib/models";

/**
 * A ticket's or schedule's pinned model that is old or gone (see `modelWarning` in lib/models.ts): a small chip for
 * cards and schedule rows, and a banner with "Switch to sonnet" in the ticket and the schedule editor.
 */

/** The model to check on a ticket: its own, else the one the last run asked for when Claude said it's gone. */
export function ticketModelWarning(t: Pick<Ticket, "model" | "modelGone" | "status">): ModelWarning | null {
  if (t.status === "done") return null;
  return modelWarning(t.model || t.modelGone, t.modelGone);
}

export function ModelWarningChip({ warning }: { warning: ModelWarning | null }) {
  if (!warning) return null;
  const gone = warning.level === "gone";
  return (
    <span className={`badge ${gone ? "failed" : "model-old"}`} title={warning.text} aria-label={warning.text}>
      {gone ? "Model gone" : "Older model"}
    </span>
  );
}

/** The banner: what's wrong in one line, and one tap to use the family name instead. */
export function ModelWarningBanner({ warning, onSwitch, disabled }: { disabled?: boolean; warning: ModelWarning | null; onSwitch: (family: string) => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  if (!warning) return null;
  const gone = warning.level === "gone";
  const fam = warning.family;
  return (
    <div className={`banner ${gone ? "error" : "warn"} inline model-warning`} role={gone ? "alert" : "status"}>
      <span>{warning.text}</span>
      {fam && (
        <button className="btn small" disabled={busy || disabled}
          onClick={() => { setBusy(true); void onSwitch(fam).finally(() => setBusy(false)); }}>
          {busy ? "Switching…" : `Switch to ${fam}`}
        </button>
      )}
    </div>
  );
}

/** "Last run used Sonnet 5.5" with a "New version" tag in the first days after Claude switched it. */
export function UsedVersion({ model, prefix = "Last run used" }: { model: string | null | undefined; prefix?: string }) {
  const { Who } = useDeskName();
  const v = usedVersion(model);
  if (!v) return null;
  return (
    <span className="used-version muted small">
      {prefix} {v.label}
      {v.isNew && (
        <span className="badge model-new" title={`${Who} switched to this version on ${new Date(v.since!).toLocaleDateString()}`}>New version</span>
      )}
    </span>
  );
}
