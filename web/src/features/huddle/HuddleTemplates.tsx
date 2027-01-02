import { BotRoster, rosterProblem, sessionName, useCatalogue } from "./BotRoster";
import { useEffect, useLayoutEffect, type ReactNode, useRef, useState, type KeyboardEvent } from "react";
import { api, type HuddlePreset, type HuddleTemplate, type Level, type SquadCardRef, type SquadDraft, type TeamUsage } from "../../lib/api";
import { draftError, rosterDraft, templateRules, type RosterDraft } from "./HuddleRoster";
import { DEFAULT_BUDGET } from "./huddleText";
import { aboutPct } from "../../lib/plan";
import { usePlanRate } from "../../hooks/usePlanTotals";
import { useSquadSave } from "../team/SquadCard";
import { resetTitle, usageText } from "../team/teamText";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Modal } from "../../components/Modal";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { DeskFace, FaceStack } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";

type Draft = { name: string; label: string; description: string; rounds: string; budget: string; report: string; hostRules: string; roster: RosterDraft };

/** What Delete or Reset of a squad does, and where. */
const removeSquadText = (t: HuddleTemplate): string => {
  const where = t.source === "global" ? "on all boards" : "on this board";
  if (!t.base) return `The squad goes away ${where}. This can't be undone.`;
  return `Your version goes away ${where}, and the ${t.base === "builtin" ? "built-in" : "all-boards"} version comes back. This can't be undone.`;
};

/** Enter in these inputs must not submit anything around them. */
const noSubmit = (e: KeyboardEvent) => {
  if (e.key === "Enter" && !(e.target instanceof HTMLTextAreaElement)) e.preventDefault();
};

const toDraft = (t: SquadDraft | null): Draft => ({
  name: t?.name ?? "", label: t?.label ?? "", description: t?.description ?? "",
  rounds: t?.rounds ? String(t.rounds) : "", budget: String(t?.maxCostUsd ?? DEFAULT_BUDGET), report: t?.report ?? "", hostRules: t?.hostRules ?? "",
  roster: rosterDraft(t?.roster ?? []),
});

const fromDraft = (d: Draft): SquadDraft => ({
  name: d.name.trim(), label: d.label.trim(), description: d.description, report: d.report, hostRules: d.hostRules,
  rounds: d.rounds.trim() ? Number(d.rounds) : null,
  maxCostUsd: d.budget.trim() ? Number(d.budget) : null,
  roster: d.roster.rows.map(({ key: _k, ...e }) => ({ ...e, focus: e.focus?.trim() || undefined })),
});

type Editing = {
  draft: Draft; isNew: boolean; scope: Level; current: HuddleTemplate | null;
  /** Opened from a squad card or "Save as squad…": saved like the card. */
  fromCard: boolean;
  card?: SquadCardRef;
};

/**
 * The Team page's Squads view: saved huddles to start on any ticket (people with their focus, how the host runs it,
 * rounds, budget and report format), each with Start huddle. Saved for all boards (default) or this board only, like
 * teammates. Saves right away.
 */
export function TeamSquads({ slug, squads, loading, filtered, presets, usage, startHint, phoneButton, onEditing, onRequestHandled, newRequest, editRequest, onChanged, onError, onStart, onDirty }: {
  slug: string;
  /** The squads to list (filtered). */
  squads: HuddleTemplate[];
  loading: boolean;
  filtered: boolean;
  presets: HuddlePreset[] | null;
  usage: Record<string, TeamUsage> | null;
  startHint: string;
  phoneButton?: ReactNode;
  onEditing?: (open: boolean) => void;
  onRequestHandled?: () => void;
  newRequest: number;
  /** The editor filled in from a squad card (Edit first, or "Save as squad…"'s Open the editor); n changes per request. */
  editRequest?: { draft: SquadDraft; card?: SquadCardRef; n: number } | null;
  onChanged: () => void;
  onError: (m: string | null) => void;
  onStart: (name: string) => void;
  /** The editor holds unsaved changes. */
  onDirty?: (v: boolean) => void;
}) {
  const [editing, setEditing] = useState<Editing | null>(null);
  /** The draft as the editor opened: anything else is unsaved. */
  const opening = useRef<Draft | null>(null);
  const start = (e: Editing) => { opening.current = e.draft; setEditing(e); };
  const openEditor = !!editing;
  useLayoutEffect(() => {
    onEditing?.(openEditor);
    return () => onEditing?.(false);
  }, [onEditing, openEditor]);
  const dirty = !!editing && JSON.stringify(editing.draft) !== JSON.stringify(opening.current);
  useEffect(() => { onDirty?.(dirty); return () => onDirty?.(false); }, [onDirty, dirty]);
  const ask = useDiscardAsk(dirty);
  const [opened, setOpened] = useState<string | null>(null);
  /** The squad whose Delete or Reset waits for a yes. */
  const [removing, setRemoving] = useState<string | null>(null);
  const saved = useSavedAvatars();
  const rate = usePlanRate();
  const [busy, setBusy] = useState(false);
  const { value: data } = useCatalogue(slug);
  const cardSave = useSquadSave(slug, editing?.card, () => { setEditing(null); onChanged(); }, (m) => onError(m));

  const edit = (t: HuddleTemplate | null) => {
    onError(null);
    start({ draft: toDraft(t), isNew: !t, scope: t?.source === "board" ? "board" : "global", current: t, fromCard: false });
  };
  useEffect(() => {
    if (editRequest) {
      onError(null);
      start({ draft: toDraft(editRequest.draft), isNew: true, scope: "board", current: null, fromCard: true, card: editRequest.card });
    } else if (newRequest) edit(null);
    else return;
    // Returning to this tab remounts the list. Never replay a consumed request.
    onRequestHandled?.();
  }, [newRequest, editRequest?.n]);

  const save = async () => {
    if (!editing) return;
    const { draft, scope } = editing;
    onError(null);
    if (editing.fromCard) return cardSave.save(fromDraft(draft), scope);
    setBusy(true);
    try {
      await api.saveHuddleTemplate(slug, fromDraft(draft), scope);
      setEditing(null);
      onChanged();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (t: HuddleTemplate) => {
    onError(null);
    await api.deleteHuddleTemplate(slug, t.name, t.source === "global" ? "global" : "board");
    setRemoving(null);
    setOpened(null);
    onChanged();
  };

  if (editing) {
    const { draft, isNew, scope } = editing;
    const working = busy || cardSave.busy;
    const set = (patch: Partial<Draft>) => setEditing((x) => x && { ...x, draft: { ...x.draft, ...patch } });
    const title = editing.fromCard ? `Save the squad${draft.label ? ` ${draft.label}` : ""}` : isNew ? "New squad" : editing.current?.source === "builtin" ? `Customise ${draft.label}` : `Edit ${draft.label}`;
    return (
      <div className="tm-pane tm-edit tt-edit form" onKeyDown={noSubmit}>
        <div className="tm-head"><h3>{title}</h3></div>
        {editing.fromCard && <p className="muted small tt-edit-note">Save these seats for another ticket. Ticket focus stays in this room.</p>}
        <div className="row two">
          <label>
            Name
            <input className="mono" value={draft.name} onChange={(e) => set({ name: e.target.value })} disabled={!isNew} placeholder="design-review" spellCheck={false} autoFocus={isNew} />
          </label>
          <label>
            Label
            <input value={draft.label} onChange={(e) => set({ label: e.target.value })} placeholder="Design review" />
          </label>
        </div>
        <label>
          What it's for
          <input value={draft.description} onChange={(e) => set({ description: e.target.value })} placeholder="Critics review a feature from several angles; a facilitator ranks the findings." />
        </label>
        <div className="row two">
          <label>
            Rounds
            <input type="number" min={1} max={20} value={draft.rounds} onChange={(e) => set({ rounds: e.target.value })} placeholder="no limit" />
          </label>
          <label>
            Budget ($)
            <input type="number" min={1} step={1} value={draft.budget} onChange={(e) => set({ budget: e.target.value })} />
            {aboutPct(Number(draft.budget) || 0, rate) && <span className="muted small">{aboutPct(Number(draft.budget) || 0, rate)} of a 5-hour window</span>}
          </label>
        </div>
        <label>
          How it is run
          <textarea rows={4} value={draft.hostRules} onChange={(e) => set({ hostRules: e.target.value })}
            placeholder={"The steps whoever runs it follows each time, e.g.\n1. Post the topic's points, no names.\n2. Everyone posts on their own first.\n3. Debate by name; report only when nobody has anything missing."} />
        </label>
        <label>
          Report format
          <textarea rows={2} value={draft.report} onChange={(e) => set({ report: e.target.value })}
            placeholder="How teammates report, e.g. one finding per line: [MUST|SHOULD|COULD] file:line - problem - fix. Report to @facilitator." />
        </label>
        {editing.fromCard && draft.roster.rows.some(r => !r.botId) &&
          <p role="status">Older seats may contain private text. Enter custom instructions again using Custom role. The original room stays unchanged.</p>}
        <BotRoster data={data} draft={draft.roster} setDraft={roster => set({ roster })} squad disabled={working} />
        {(draftError(draft.roster) || rosterProblem(draft.roster, data)) && <p role="status">{draftError(draft.roster) || rosterProblem(draft.roster, data)}</p>}
        <div className="tm-scope">
          <span className="small">Use on</span>
          <div className="segmented" role="radiogroup" aria-label="Use on">
            {([["global", "All boards"], ["board", "This board"]] as const).map(([v, label]) => (
              <button key={v} type="button" role="radio" aria-checked={scope === v} className={scope === v ? "on" : undefined}
                onClick={() => setEditing((x) => x && { ...x, scope: v })}>{label}</button>
            ))}
          </div>
        </div>
        <div className="form-actions">
          <div className="spacer" />
          <button type="button" className="btn ghost small" onClick={() => ask.leave(() => { setEditing(null); onError(null); })}>Cancel</button>
          <button type="button" className="btn primary small" onClick={save}
            disabled={working || !draft.name.trim() || !!draftError(draft.roster) || !!rosterProblem(draft.roster, data)}>
            {working ? "Saving…" : isNew ? "Save squad" : "Save changes"}
          </button>
        </div>
        {cardSave.confirm}
        {ask.dialog}
      </div>
    );
  }

  if (loading) return <div className="tp-muted tp-pad">Loading…</div>;
  const open = squads.find((t) => t.name === opened) ?? null;
  return (
    <div className="tp-squads">
      <div className="tp-squads-top">
        <p className="tp-muted tp-pad-s">Who joins a huddle, and what for.</p>
        {phoneButton}
      </div>
      {!squads.length && <p className="tp-quiet tp-pad-s">{filtered ? "No squad matches." : "No squads yet. Press New squad, or save a huddle that worked with Save as squad… in its ⋯ menu."}</p>}
      {squads.map((t) => (
        <button key={t.name} type="button" className="tp-ln" onClick={() => setOpened(t.name)}>
          <span className="tp-ln-n"><span className="tp-ln-t">{t.label}</span>{t.description && <small className="tp-clamp2">{t.description}</small>}</span>
          <FaceStack mates={t.roster.map((e) => deskMate(e.botId ?? e.preset ?? e.handle ?? e.role ?? "agent", { saved }))} size={28} max={6} still label={`${t.roster.length} in it`} />
        </button>
      ))}
      {open && (
        <Modal title={open.label} onClose={() => setOpened(null)} className="tp-sheet">
          {open.description && <p className="tp-sub">{open.description}</p>}
          <p className="tp-grp">Who is in it</p>
          {open.roster.map((e, i) => {
            const who = data?.bots.find(b => b.botId === e.botId)?.name ?? e.preset ?? e.handle ?? e.role ?? "agent";
            const p = presets?.find((x) => x.name === who);
            return (
              <div key={i} className="tp-ln">
                <DeskFace mate={deskMate(e.botId ?? who, { ai: p?.provider ?? null, saved })} size={40} still />
                <span className="tp-ln-n"><span className="tp-ln-t">{sessionName(e, data)}{e.unavailable && " · Unavailable"}{e.count && e.count > 1 ? ` ×${e.count}` : ""}{e.host ? " (runs it)" : ""}</span>
                  {(e.prompt || e.focus || p?.about) && <small>{e.prompt || e.focus || p?.about}</small>}</span>
              </div>
            );
          })}
          <p className="tp-note">{[templateRules(open, rate), usage ? usageText(usage[open.name]) : ""].filter(Boolean).join(" · ")}</p>
          <p className="tp-note">{startHint}</p>
          <div className="tp-foot">
            <button type="button" className="btn primary" onClick={() => { setOpened(null); onStart(open.name); }} disabled={busy}>Start a huddle…</button>
            <button type="button" className="btn" onClick={() => { setOpened(null); edit(open); }} disabled={busy}>{open.source !== "builtin" ? "Edit" : "Copy to change"}</button>
            {open.source !== "builtin" && open.base && <button type="button" className="btn ghost" onClick={() => setRemoving(open.name)} disabled={busy} title={resetTitle(open)}>Reset</button>}
            {open.source !== "builtin" && !open.base && <button type="button" className="btn ghost danger-text" onClick={() => setRemoving(open.name)} disabled={busy}>Delete</button>}
          </div>
        </Modal>
      )}
      {open && removing === open.name && (
        <ConfirmDialog title={`${open.base ? "Reset" : "Delete"} ${open.label}?`} confirmLabel={open.base ? "Reset" : "Delete"} busyLabel={open.base ? "Resetting…" : "Deleting…"}
          onCancel={() => setRemoving(null)} onConfirm={() => remove(open)}>
          <p>{removeSquadText(open)}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
