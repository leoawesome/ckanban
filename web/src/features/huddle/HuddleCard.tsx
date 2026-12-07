import { useEffect, useState } from "react";
import { api, type Huddle, type RosterEntry, type Ticket } from "../../lib/api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { formKey } from "../../lib/drafts";
import { budgetText, rosterNames } from "./huddleText";
import { usePlanRate } from "../../hooks/usePlanTotals";
import { applyProposedTemplate, draftError, RosterEditor, rosterDraft, SquadPicker, startFromDraft, TopicBox, usePresets, useTemplates, type RosterDraft } from "./HuddleRoster";
import { ticketTopicText } from "../team/squadText";
import { usePersistentState } from "../../hooks/usePersistentState";
import { CloseIcon, HuddleIcon } from "../../components/icons";
import { TapTip } from "../../components/TapTip";

/**
 * Claude proposed a huddle (propose_huddle): one line with who would join and the budget, Start, Edit… and ✕.
 * The roster editor opens only after Edit…; nothing runs before Start. Once started it is one line again.
 * `huddle`: the ticket's current huddle, to tell whether this proposal was started.
 */
export function HuddleCard({ slug, ticket, tickets, uuid, at, roster, reason, template, maxCostUsd, topic, huddle, old, onOpen, onError }: {
  slug: string;
  ticket: Ticket;
  tickets: Ticket[];
  uuid: string;
  at: string;
  roster: RosterEntry[];
  reason: string;
  /** Squad Claude proposed (its people when `roster` is empty, its budget and rules). */
  template?: string;
  /** Budget Claude proposed (already capped); wins over the squad's. */
  maxCostUsd?: number;
  /** What a squad works on (propose_huddle topic), passed on to Start. */
  topic?: string;
  huddle: Huddle | null;
  /** Copied history of a branched ticket: read-only. */
  old?: boolean;
  onOpen: () => void;
  onError: (m: string) => void;
}) {
  const presets = usePresets(slug);
  const templates = useTemplates(slug);
  const [draft, setDraft] = useState<RosterDraft>(() => rosterDraft(roster, maxCostUsd));
  // The proposed squad, once the board's squads are in: its people and budget, unless Claude gave them.
  useEffect(() => {
    const t = template && templates?.find((x) => x.name === template);
    if (t) setDraft((d) => (d.template ? d : applyProposedTemplate(d, t, roster, maxCostUsd)));
  }, [templates, template]);
  const [busy, setBusy] = useState(false);
  // What this run works on: Claude's topic, else (a squad picked) the ticket's; editable under Edit….
  const [topicText, setTopicText] = useState(() => topic ?? ticketTopicText(ticket));
  const withTopic = !!topic || !!draft.template;
  const sendTopic = withTopic ? topicText : undefined;
  const [editing, setEditing] = useState(false);
  const [confirmSwap, setConfirmSwap] = useState(false);
  const [dismissed, setDismissed] = usePersistentState(formKey(slug, ticket.id, `huddle-${uuid}`), () => false, (v) => !v, (v) => typeof v === "boolean");
  const started = !!huddle && huddle.createdAt >= at;
  const otherOpen = !!huddle && !started && huddle.status !== "closed";
  const err = draftError(draft);
  // Started: what the huddle actually got; otherwise what Claude proposed.
  const budget = started ? huddle!.maxCostUsd : maxCostUsd;
  const rate = usePlanRate();

  const start = async () => {
    if (busy || err || started || otherOpen) return;
    setBusy(true);
    try {
      await startFromDraft(slug, ticket.id, draft, sendTopic);
      onOpen();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // The ticket has another huddle still open: close it, then start this one.
  const closeAndStart = async () => {
    if (!huddle || err) return;
    setBusy(true);
    try {
      if (huddle.status !== "closed") await api.huddleAction(slug, huddle.id, "close");
      await startFromDraft(slug, ticket.id, draft, sendTopic);
      setConfirmSwap(false);
      onOpen();
    } finally {
      setBusy(false);
    }
  };

  if (dismissed && !started) {
    return (
      <div className="huddle-card-dismissed muted small">
        Huddle proposal dismissed · <button className="link-btn" onClick={() => setDismissed(false)}>Show</button>
      </div>
    );
  }
  // Who would join (the draft: Claude's roster, or its squad's once loaded, plus any edits).
  const who = draft.rows.length ? rosterNames(draft.rows) : template ? `squad ${template}` : "no one yet";
  const words = <><b>{started ? "Review started" : "Proposed review"}:</b> a few Claudes check the work together · {who}
    {started ? (budget != null ? ` · budget ${budgetText(budget, rate)}` : "") : ` · up to ${budgetText(old ? budget ?? draft.maxCostUsd : draft.maxCostUsd, rate)}`}</>;
  const note = started || old ? null : otherOpen ? "This ticket already has an open huddle. Only one runs at a time." : err;
  return (
    <div className={`huddle-card huddle-line${started ? " started" : ""}`}>
      <div className="huddle-line-row">
        <HuddleIcon />
        {reason ? <TapTip className="huddle-line-text" tip={reason} label="Why Claude proposes it">{words}</TapTip> : <span className="huddle-line-text">{words}</span>}
        <span className="huddle-line-acts">
          {started ? (
            <>
              <span className={`badge ${{ live: "ok", stopped: "blocked", closed: "stopped" }[huddle!.status]}`}>{{ live: "Live", stopped: "Stopped", closed: "Closed" }[huddle!.status]}</span>
              <button className="btn small" onClick={onOpen}>Open huddle</button>
            </>
          ) : old ? null : (
            <>
              {otherOpen ? (
                <>
                  <button className="btn primary small" onClick={() => setConfirmSwap(true)} disabled={busy || !!err || presets === null}>Close current and start</button>
                  <button className="btn small" onClick={onOpen}>Open current</button>
                </>
              ) : (
                <button className="btn primary small" onClick={start} disabled={busy || !!err || presets === null}>{busy ? "Starting…" : "Start"}</button>
              )}
              <button className="btn small" aria-expanded={editing} onClick={() => setEditing((e) => !e)} disabled={busy}>{editing ? "Done" : "Edit…"}</button>
              <button className="icon-btn huddle-line-x" onClick={() => setDismissed(true)} disabled={busy} aria-label="Dismiss the proposal" title="Dismiss"><CloseIcon size={12} /></button>
            </>
          )}
        </span>
      </div>
      {old && <div className="huddle-line-note muted small">From the conversation this ticket was copied from.</div>}
      {note && <div className="huddle-line-note muted small">{note}</div>}
      {withTopic && !editing && !started && topicText.trim() && <div className="huddle-line-topic" title={topicText}><b>Topic:</b> {topicText}</div>}
      {editing && !started && !old && (
        <div className="huddle-line-edit">
          <SquadPicker templates={templates} draft={draft} setDraft={setDraft} disabled={busy} />
          <RosterEditor presets={presets} draft={draft} setDraft={setDraft} tickets={tickets} hostId={ticket.id} onEnter={start} disabled={busy} />
          {withTopic && <TopicBox value={topicText} onChange={setTopicText} filled={topic ? "claude" : "ticket"} disabled={busy} />}
        </div>
      )}
      {confirmSwap && (
        <ConfirmDialog title="Close the current huddle and start this one?" confirmLabel="Close and start" busyLabel="Starting…" tone="primary"
          onCancel={() => setConfirmSwap(false)} onConfirm={closeAndStart}>
          <p>The current huddle's runs stop and it becomes read-only; its history stays in the Huddle tab. Then this proposed huddle starts.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
