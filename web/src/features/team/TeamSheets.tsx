// The Team page's sheets, each in a Modal (a sheet on a phone): deleting a teammate with its hand-over (a new default
// first when it is the default), who does a job, and Edit (face, name with its handle, what it does, its instructions
// and the rest of what the old editor had).
import { useLayoutEffect, useRef, useState } from "react";
import { api, type Handover, type HandoverItem, type Level, type Teammate, type TeammateJob } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { Select } from "../../components/Select";
import { FormError } from "../../components/formParts";
import { BoardIcon, ClockIcon, DoorIcon, BellIcon, PenIcon } from "../../components/icons";
import { saveEditFace, useSavedAvatars } from "../avatar/AvatarFace";
import { avatarFor, defaultAvatar, type AvatarLook, type SavedAvatars } from "../avatar/avatarLook";
import { AvatarEditor } from "../avatar/AvatarEditor";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { OptionRow, RadioGroup } from "../desk/rows";
import { FaceGrid } from "../joining/JoinStage";
import { handleOf, MAX_NAME, nameProblem } from "../joining/joinText";
import { clockTime } from "../usage/limitText";
import { handleHint, handoverNote, jobOff, leavesText, startTakers, tillText } from "./teamPageText";

const clock = (iso: string) => clockTime(iso);
/** The server's limits on a teammate's one line and instructions. */
const MAX_DOES = 140;
const MAX_PROMPT = 8000;

const restsWords = (p: { canWork: boolean; restsTill: string | null; why: string | null }) =>
  p.canWork ? null : tillText(p.restsTill, clock) ? `Resting till ${tillText(p.restsTill, clock)}` : (p.why ?? "Resting").replace(/\.$/, "");

/** Pick a new default first: deleting the default needs someone who starts at every new desk. */
function NewDefaultSheet({ name, takers, mates, onPick, onClose }: { name: string; takers: string[]; mates: Teammate[]; onPick: (n: string) => void; onClose: () => void }) {
  const saved = useSavedAvatars();
  const options = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { options.current?.querySelector("button")?.focus({ preventScroll: true }); }, []);
  return (
    <>
      <p className="tp-sub">@{name} starts at every new desk. Who does that from now on? Next you choose who takes its jobs and desks.</p>
      <div ref={options} className="tp-opts">
        {takers.map((t) => {
          const m = mates.find((x) => x.name === t);
          return <OptionRow key={t} mate={deskMate(t, { ai: m?.runsOn.ai, saved })} state={m && !m.canWork ? "resting" : "plain"}
            sub={m ? restsWords(m) ?? m.does : undefined} onPick={() => onPick(t)} />;
        })}
      </div>
      <div className="tp-foot"><button type="button" className="btn ghost" onClick={onClose}>Keep @{name}</button></div>
    </>
  );
}

/** Who takes each job and desk, already filled in; what it still does; who rests; Hand over and delete. */
export function DeleteSheet({ stacked, slug, mate, mates, invalid, onDone, onClose }: {
  slug: string;
  mate: Teammate;
  mates: Teammate[];
  invalid?: boolean;
  stacked?: boolean;
  onDone: (deleted: { id: string; name: string }) => void;
  onClose: () => void;
}) {
  const saved = useSavedAvatars();
  const { name, learned } = mate;
  const [choice, setChoice] = useState<{ name: string; options: Handover["default"] } | null>(null);
  const [changed, setChanged] = useState(false);
  const live = useRef(false);
  const [h, setH] = useState<Handover | null>(null);
  const [pick, setPick] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const def = choice?.name ?? null;
  const stale = invalid || changed;
  const both = mate.scope === "board" && mate.shared;
  const scopeNote = both ? <p className="tp-sub">Deleting @{name} removes both this board’s version and the shared version used by other boards.</p> : null;
  useLayoutEffect(() => {
    if (stale) return;
    let here = true;
    live.current = true;
    api.handover(slug, mate).then((x) => {
      if (!here) return;
      const candidates = x.default;
      const mismatch = candidates && (!candidates.effective || candidates.takers.some(t => {
        const row = mates.find(m => m.name === t);
        const expected = candidates.versions?.[t];
        return !row || !expected || row.scope !== expected[0] || (row.scope === "global" || !!row.shared) !== expected[1]
          || (row.version ?? null) !== expected[2];
      }));
      if ((both && x.sharedVersion === undefined) || mismatch || x.name !== name || x.reset || x.scope !== (mate.shared ? "global" : mate.scope) || x.version !== mate.version ||
        (x.canDelete && !!mate.isDefault !== !!x.default?.boards.some(b => b.board === slug)) ||
        (choice && (!x.default?.takers.includes(choice.name) || JSON.stringify(choice.options) !== JSON.stringify(x.default)))) {
        setChanged(true);
        return;
      }
      setH(x);
      setPick(startTakers([...x.jobs, ...x.desks], {}, def));
    }).catch((e) => {
      if (!here) return;
      if ([404, 409].includes(e.status)) setChanged(true);
      else setErr(e.status === 400 ? "Refresh after the board restarts to review this teammate." : e.message);
    });
    return () => { here = false; live.current = false; };
  }, [slug, mate, mates, name, choice, def, stale, both]);
  // Keep one dialog (and its original focus return) through both steps.
  const safeButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (stale || choice) safeButton.current?.focus({ preventScroll: true });
  }, [stale, choice]);
  if (stale) return (
    <Modal stackedBack={stacked} title={`Delete @${name}?`} onClose={onClose} className="tp-sheet">
      <p role="alert" className="tp-sub">The team or default choices changed. Reopen Delete to review who takes over.</p>
      <div className="tp-foot"><button ref={safeButton} type="button" className="btn ghost" onClick={onClose}>Close</button></div>
    </Modal>
  );
  if (h?.canDelete && h.default && !choice) return (
    <Modal stackedBack={stacked} title="Pick a new default first" onClose={onClose} className="tp-sheet">
      {scopeNote}
      <NewDefaultSheet name={name} takers={h.default.takers} mates={mates} onClose={onClose}
        onPick={(n) => { setH(null); setPick({}); setChoice({ name: n, options: h.default }); }} />
    </Modal>
  );
  const items = h ? [...h.jobs, ...h.desks] : [];
  // Everything goes to the default unless the user picks someone else: the words name who most of it goes to.
  const main = def ?? h?.jobs[0]?.suggested ?? h?.desks[0]?.suggested ?? null;
  const person = (n: string) => h?.people.find((p) => p.name === n);
  const resting = [...new Set(Object.values(pick))].map(person).filter((p) => p && !p.canWork);
  const leaves = h ? leavesText(h.leaves.meetings.length, h.leaves.visits) : null;
  const go = async () => {
    if (!live.current || !h?.canDelete || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api.deleteTeammate(slug, mate, h, pick, def);
      // A successful operation owns its Undo even after the dialog unmounts.
      onDone({ id: r.deleted.id, name });
    } catch (e) {
      if (!live.current) return;
      if ([404, 409].includes((e as { status: number }).status)) setChanged(true);
      else setErr((e as Error).message);
    } finally {
      if (live.current) setBusy(false);
    }
  };
  const n = items.length;
  const title = !h ? `Delete @${name}?` : !h.canDelete ? `@${name} can't be deleted` : n ? `Who takes over from @${name}?` : `Delete @${name}?`;
  const sub = !h ? null : !h.canDelete ? h.why : `${def ? `@${def} is the new default. ` : ""}${n ? `Everything goes to @${main} unless you pick someone else. ` : "It has no jobs or desks of its own. "}${learned ? "What it learned is kept for 30 days." : ""}`;
  const row = (i: HandoverItem, desk: boolean) => (
    <div className="tp-give" key={i.key}>
      <span className="tp-ico" aria-hidden="true">{desk ? <BoardIcon size={16} /> : i.kind === "alerts" ? <BellIcon size={16} /> : i.kind === "small" ? <PenIcon size={16} /> : <ClockIcon size={16} />}</span>
      <span className="tp-ln-n"><span className="tp-ln-t">{i.title}</span>
        <small>{handoverNote(i, h ? h.desks.concat(h.jobs) : [], desk)}</small>
      </span>
      <TakerPick value={pick[i.key]} takers={i.takers} saved={saved} people={h?.people ?? []} onPick={(v) => setPick((p) => ({ ...p, [i.key]: v }))} />
    </div>
  );
  return (
    <Modal stackedBack={stacked} title={title} onClose={onClose} className="tp-sheet">
      {h?.canDelete && scopeNote}
      {sub && <p className="tp-sub">{sub}</p>}
      {!h && !err && <p className="tp-muted">Looking at what @{name} does…</p>}
      {h?.canDelete && (
        <div className="tp-gives">
          {h.jobs.length > 0 && h.desks.length > 0 && <p className="tp-grp">Jobs</p>}
          {h.jobs.map((i) => row(i, false))}
          {h.desks.length > 0 && <p className="tp-grp">Desks it works at</p>}
          {h.desks.map((i) => row(i, true))}
          {leaves && <p className="tp-waits"><DoorIcon size={16} /><span>{leaves}</span></p>}
          {resting.map((p) => p && (
            <p key={p.name} className="tp-waits" role="status"><ClockIcon size={16} /><span>@{p.name} {tillText(p.restsTill, clock) ? `rests till ${tillText(p.restsTill, clock)}` : "can't work now"}. Its new work waits until then.</span></p>
          ))}
        </div>
      )}
      <FormError>{err}</FormError>
      <div className="tp-foot">
        {h?.canDelete && <button type="button" className="btn danger" onClick={go} disabled={busy}>{busy ? "Deleting…" : n ? "Hand over and delete" : `Delete @${name}`}</button>}
        <button ref={safeButton} type="button" className="btn ghost" onClick={onClose} disabled={busy}>{h?.canDelete === false ? "Close" : `Keep @${name}`}</button>
      </div>
    </Modal>
  );
}

/** Who takes one job or desk: a face and @handle, opening the list of those who may. */
function TakerPick({ value, takers, people, saved, onPick }: { value: string | undefined; takers: string[]; people: Handover["people"]; saved: SavedAvatars; onPick: (v: string) => void }) {
  if (!takers.length) return <span className="tp-muted">Nobody may take it: it stops</span>;
  return (
    <Select<string> ariaLabel="Who takes it" className="tp-to" value={value ?? takers[0]} onChange={onPick}
      options={takers.map((t) => {
        const p = people.find((x) => x.name === t);
        return { value: t, label: `@${t}`, hint: p && !p.canWork ? restsWords(p) ?? undefined : undefined };
      })}
      renderValue={(o) => o && <span className="tp-to-v"><DeskFace mate={deskMate(o.value, { saved })} size={24} ai={false} still /><b>{o.label}</b></span>} />
  );
}

/** Who does one job: every teammate, those who may not with the reason. */
export function JobSheet({ job, mates, onPick, onClose }: { job: TeammateJob; mates: Teammate[]; onPick: (name: string) => Promise<void>; onClose: () => void }) {
  const saved = useSavedAvatars();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const now = job.who ?? mates.find((m) => m.jobs?.some((j) => j.id === job.id))?.name ?? null;
  const pick = async (n: string) => {
    if (n === now) return onClose();
    setBusy(true);
    setErr(null);
    try { await onPick(n); } catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  return (
    <Modal title={`Who does “${job.title}”?`} onClose={onClose} className="tp-sheet">
      {job.note && <p className="tp-sub">{job.note}</p>}
      <RadioGroup label="Who does it" className="tp-opts">
        {mates.map((m) => (
          <OptionRow key={m.name} mate={{ ...deskMate(m.name, { ai: m.runsOn.ai, saved }), handle: m.handle ?? m.name }} state={m.canWork ? "plain" : "resting"} picked={m.name === now}
            sub={restsWords(m) ?? m.does} off={busy ? undefined : jobOff(m, job)}
            onPick={() => void pick(m.name)} />
        ))}
      </RadioGroup>
      <FormError>{err}</FormError>
    </Modal>
  );
}

/** Edit: face, name (the handle shows while typing), what it does, its instructions, and the rest under More. */
export function EditSheet({ rename, onRename, stacked, unavailable, slug, mate: m, taken, onSaved, onClose }: {
  slug: string;
  stacked: boolean;
  unavailable: string | null;
  rename?: { name: string; target?: string };
  onRename: (rename?: { name: string; target?: string }) => void;
  mate: Teammate;
  /** Every handle in use (a rename can't take one). */
  taken: string[];
  onSaved: (name: string) => void;
  onClose: () => void;
}) {
  const saved = useSavedAvatars();
  const [initialFaces] = useState(saved);
  const [start] = useState(() => avatarFor(m.name, saved));
  const cancel = useRef<HTMLButtonElement>(null);
  const [facesOpen, setFacesOpen] = useState(false);
  const [reset, setReset] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [faceReceipt, setFaceReceipt] = useState<{ look: AvatarLook | null; stored: SavedAvatars[string] | null }>();
  if (conflict) unavailable = "This teammate or face changed. Copy your changes and reopen Edit.";
  // A successful PUT can publish its own new version before the reply arrives.
  // That stops further writes, but the mounted form still owns the receipt.
  const acknowledge = useRef<typeof onSaved | null>(onSaved);
  useLayoutEffect(() => {
    acknowledge.current = onSaved;
    return () => { acknowledge.current = null; };
  }, [onSaved]);
  const writable = useRef(false);
  useLayoutEffect(() => {
    writable.current = !unavailable;
    return () => { writable.current = false; };
  }, [unavailable]);
  const [look, setLook] = useState<AvatarLook>(start);
  const [label, setLabel] = useState(m.label);
  const [does, setDoes] = useState(m.does);
  const [prompt, setPrompt] = useState(m.prompt ?? "");
  const [more, setMore] = useState({ mode: m.mode ?? "tagged", lead: !!m.lead, canEdit: !!m.canEdit, scope: (m.scope === "board" ? "board" : "global") as Level });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const handle = label.trim() === m.label.trim() ? m.name : handleOf(label);
  const problem = handle === m.name || rename?.name === handle ? null : nameProblem(handle, taken.filter((t) => t !== m.name));
  const changed = reset || !!rename?.target || !!faceReceipt || look.animal !== start.animal || look.tile !== start.tile || label !== m.label || does !== m.does || prompt !== (m.prompt ?? "")
    || more.mode !== (m.mode ?? "tagged") || more.lead !== !!m.lead || more.canEdit !== !!m.canEdit || more.scope !== (m.scope === "board" ? "board" : "global");
  const blocked = !label.trim() ? "Give them a name with letters or numbers" : problem ?? (!prompt.trim() ? "Say what it does in its instructions" : null);
  const save = async () => {
    if (!writable.current || busy || blocked || !changed || !m.editTarget) return;
    setBusy(true);
    setErr(null);
    let target = rename?.target ?? m.editTarget;
    let renaming = false;
    try {
      if (handle !== m.name && !rename?.target) {
        renaming = true;
        onRename({ name: handle });
        const receipt = await api.renameEditedTeammate(slug, m.name, handle, target);
        if (!writable.current) return;
        if (!receipt.editTarget) { setConflict(true); return; }
        target = receipt.editTarget;
        renaming = false;
        onRename({ name: handle, target });
        if (receipt.notesNotMoved?.length) {
          setErr("Some notes stayed under the old name. Save again to finish the other changes.");
          return;
        }
      }
      if (!writable.current) return;
      // Faces are shared by handle. Copy a saved look only into an empty destination.
      // Never clear the old key, which may already belong to another teammate.
      const old = initialFaces[m.name];
      const copy = handle !== m.name && (old?.animal || old?.tile) && !initialFaces[handle];
      const desired = reset ? null : look;
      const faceChanged = reset || look.animal !== start.animal || look.tile !== start.tile;
      if (faceReceipt ? faceReceipt.look !== desired : faceChanged || copy) {
        const expected = faceReceipt ? faceReceipt.stored : initialFaces[handle] ?? null;
        const stored = await saveEditFace(slug, handle, target, expected, desired);
        setFaceReceipt({ look: desired, stored });
      }
      if (!writable.current) return;
      await api.saveEditedTeammate(slug, handle, {
        label: label.trim(), does: does.trim() || null, prompt: prompt.trim(), mode: more.mode, lead: more.lead, canEdit: more.canEdit,
        workspace: more.canEdit ? "own" : "shared",
      }, more.scope, target);
      acknowledge.current?.(handle);
    } catch (e) {
      if (renaming) onRename();
      const error = e as Error & { status?: number };
      if (error.status === 404 || (error.status === 409 && !error.message.includes("already exists"))) setConflict(true);
      setErr(error.message);
    } finally {
      setBusy(false);
    }
  };
  const id = `tp-edit-${m.name}`;
  return (
    <Modal stackedBack={stacked} title={`Edit @${rename?.target ? rename.name : m.name}`} onClose={() => { if (!busy) onClose(); }} className="tp-sheet tp-edit" guard={changed && !busy} guardKind="changes">
      <FormError>{unavailable}</FormError>
      {rename?.target && <p className="tp-hint" role="status">Renamed to @{rename.name}. Save to finish the remaining changes.</p>}
      {faceReceipt && <p className="tp-hint" role="status">Face saved. Cancel won’t undo it.</p>}
      <div className="tp-edit-face">
        <DeskFace mate={{ handle: handle || m.name, look }} size={56} ai={false} still />
        <FaceGrid picked={look.animal} onPick={(l) => { if (!busy) { setLook(l); setReset(false); } }} />
      </div>
      <button type="button" className="tp-link tp-more-looks" disabled={!!unavailable || busy} onClick={() => setFacesOpen(true)}>More looks and colours</button>
      <p className="tp-hint">Everyone with the same handle shares one face across boards.</p>
      {facesOpen && <AvatarEditor slug={null} initial={handle || m.name} extra={[]} onClose={() => {
        setFacesOpen(false);
        if (unavailable) cancel.current?.focus();
      }}
        draft={{ stacked, unavailable, look, pick: next => { setReset(!next); setLook(next ?? defaultAvatar(handle || m.name)); } }} />}
      <label className="tp-lab" htmlFor={`${id}-n`}>Name</label>
      <input id={`${id}-n`} className="tp-field" readOnly={busy || !!rename?.target} value={label} maxLength={MAX_NAME} autoComplete="off" onChange={(e) => setLabel(e.target.value)} aria-describedby={`${id}-h`} />
      <p id={`${id}-h`} className={`tp-hint${problem || !label.trim() ? " bad" : ""}`} aria-live="polite">{label.trim() ? handleHint(handle, problem) : "Give them a name with letters or numbers"}</p>
      <label className="tp-lab" htmlFor={`${id}-d`}>What it does</label>
      <input id={`${id}-d`} className="tp-field" readOnly={busy} value={does} maxLength={MAX_DOES} onChange={(e) => setDoes(e.target.value)} placeholder="One line for lists" />
      <label className="tp-lab" htmlFor={`${id}-p`}>Its instructions</label>
      <textarea id={`${id}-p`} className="tp-field" rows={5} readOnly={busy} value={prompt} maxLength={MAX_PROMPT} onChange={(e) => setPrompt(e.target.value)}
        placeholder="Who it is and how it works, in plain words." />
      <details className="tp-details">
        <summary>More: files, meetings, which boards</summary>
        <SetRow label="Files" value={more.canEdit ? "change" : "read"} onChange={(v) => setMore({ ...more, canEdit: v === "change" })}
          options={[{ value: "read", label: "Looks only", hint: "reads, never changes" }, { value: "change", label: "Can change files", hint: "in its own copy of the folder; hands the changes in" }]} />
        <SetRow label="In meetings" value={more.mode} onChange={(v) => setMore({ ...more, mode: v })}
          options={[{ value: "tagged", label: "Answers when called", hint: "waits until someone @mentions it" }, { value: "monitor", label: "Reads everything", hint: "gets every message" }]} />
        <SetRow label="Lead" value={more.lead ? "yes" : "no"} onChange={(v) => setMore({ ...more, lead: v === "yes" })}
          options={[{ value: "no", label: "Not a lead" }, { value: "yes", label: "Can call others in", hint: "and asks to end the meeting" }]} />
        <SetRow label="Use on" value={more.scope} onChange={(v) => setMore({ ...more, scope: v })}
          options={[{ value: "global", label: "All boards" }, { value: "board", label: "This board only" }]} />
      </details>
      <FormError>{err}</FormError>
      <div className="tp-foot">
        <button type="button" className="btn primary" onClick={save} disabled={!!unavailable || busy || !changed || !!blocked} title={blocked ?? undefined}>{busy ? "Saving…" : "Save"}</button>
        <button type="button" className="btn ghost" ref={cancel} onClick={onClose} disabled={busy}>Cancel</button>
      </div>
      {changed && blocked && <p className="tp-hint bad">{blocked}</p>}
    </Modal>
  );
}

function SetRow<T extends string>({ label, value, onChange, options }: { label: string; value: T; onChange: (v: T) => void; options: { value: T; label: string; hint?: string }[] }) {
  return (
    <div className="tp-set">
      <span className="tp-set-k">{label}</span>
      <Select ariaLabel={label} className="tp-set-v" value={value} onChange={onChange} options={options} />
    </div>
  );
}
