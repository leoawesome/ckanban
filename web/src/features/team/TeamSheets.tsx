// The Team page's sheets, each in a Modal (a sheet on a phone): deleting a teammate with its hand-over (a new default
// first when it is the default), who does a job, and Edit (face, name with its handle, what it does, its instructions
// and the rest of what the old editor had).
import { useEffect, useState } from "react";
import { api, type Handover, type HandoverItem, type Level, type Teammate, type TeammateJob } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { Select } from "../../components/Select";
import { FormError } from "../../components/formParts";
import { BoardIcon, ClockIcon, DoorIcon, BellIcon, PenIcon } from "../../components/icons";
import { moveLook, saveAvatar, useSavedAvatars } from "../avatar/AvatarFace";
import { avatarFor, type AvatarLook, type SavedAvatars } from "../avatar/avatarLook";
import { openAvatarEditor } from "../avatar/AvatarEditor";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { OptionRow, RadioGroup } from "../desk/rows";
import { FaceGrid } from "../joining/JoinStage";
import { handleOf, MAX_NAME, nameProblem } from "../joining/joinText";
import { clockTime } from "../usage/limitText";
import { handleHint, handoverNote, jobOff, leavesText, newDefault, startTakers, tillText } from "./teamPageText";

const clock = (iso: string) => clockTime(iso);
/** The server's limits on a teammate's one line and instructions. */
const MAX_DOES = 140;
const MAX_PROMPT = 8000;

const restsWords = (p: { canWork: boolean; restsTill: string | null; why: string | null }) =>
  p.canWork ? null : tillText(p.restsTill, clock) ? `Resting till ${tillText(p.restsTill, clock)}` : (p.why ?? "Resting").replace(/\.$/, "");

/** Pick a new default first: deleting the default needs someone who starts at every new desk. */
export function NewDefaultSheet({ name, takers, mates, onPick, onClose }: { name: string; takers: string[]; mates: Teammate[]; onPick: (n: string) => void; onClose: () => void }) {
  const saved = useSavedAvatars();
  return (
    <Modal title="Pick a new default first" onClose={onClose} className="tp-sheet">
      <p className="tp-sub">@{name} starts at every new desk. Who does that from now on? Next you choose who takes its jobs and desks.</p>
      <div className="tp-opts">
        {takers.map((t) => {
          const m = mates.find((x) => x.name === t);
          return <OptionRow key={t} mate={deskMate(t, { ai: m?.runsOn.ai, saved })} state={m && !m.canWork ? "resting" : "plain"}
            sub={m ? restsWords(m) ?? m.does : undefined} onPick={() => onPick(t)} />;
        })}
      </div>
      <div className="tp-foot"><button type="button" className="btn ghost" onClick={onClose}>Keep @{name}</button></div>
    </Modal>
  );
}

/** Who takes each job and desk, already filled in; what it still does; who rests; Hand over and delete. */
export function DeleteSheet({ slug, name, learned, firstDefault, onDone, onClose }: {
  slug: string;
  name: string;
  learned: number;
  /** The new default picked in the step before (the default is being deleted). */
  firstDefault: string | null;
  onDone: (deleted: { id: string; name: string }) => void;
  onClose: () => void;
}) {
  const saved = useSavedAvatars();
  const [h, setH] = useState<Handover | null>(null);
  const [pick, setPick] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const show = (x: Handover) => { setH(x); setPick((p) => startTakers([...x.jobs, ...x.desks], p, newDefault(x.default, firstDefault))); };
  useEffect(() => {
    api.handover(slug, name).then(show).catch((e) => setErr((e as Error).message));
  }, [slug, name]);
  const items = h ? [...h.jobs, ...h.desks] : [];
  // The one picked before may be gone by now.
  const def = h ? newDefault(h.default, firstDefault) : null;
  // Everything goes to the default unless the user picks someone else: the words name who most of it goes to.
  const main = def ?? h?.jobs[0]?.suggested ?? h?.desks[0]?.suggested ?? null;
  const person = (n: string) => h?.people.find((p) => p.name === n);
  const resting = [...new Set(Object.values(pick))].map(person).filter((p) => p && !p.canWork);
  const leaves = h ? leavesText(h.leaves.meetings.length, h.leaves.visits) : null;
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.deleteTeammate(slug, name, pick, def);
      onDone({ id: r.deleted.id, name });
    } catch (e) {
      // 409: something changed meanwhile; the answer has the fresh hand-over.
      const fresh = (e as { body?: { handover?: Handover } }).body?.handover;
      if (fresh) show(fresh);
      setErr((e as Error).message);
    } finally {
      setBusy(false);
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
    <Modal title={title} onClose={onClose} className="tp-sheet">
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
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>{h?.canDelete === false ? "Close" : `Keep @${name}`}</button>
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
          <OptionRow key={m.name} mate={deskMate(m.name, { ai: m.runsOn.ai, saved })} state={m.canWork ? "plain" : "resting"} picked={m.name === now}
            sub={restsWords(m) ?? m.does} off={busy ? undefined : jobOff(m, job)}
            onPick={() => void pick(m.name)} />
        ))}
      </RadioGroup>
      <FormError>{err}</FormError>
    </Modal>
  );
}

/** Edit: face, name (the handle shows while typing), what it does, its instructions, and the rest under More. */
export function EditSheet({ slug, mate: m, taken, onSaved, onClose }: {
  slug: string;
  mate: Teammate;
  /** Every handle in use (a rename can't take one). */
  taken: string[];
  onSaved: (name: string) => void;
  onClose: () => void;
}) {
  const saved = useSavedAvatars();
  const start = avatarFor(m.name, saved);
  const [look, setLook] = useState<AvatarLook>(start);
  const [label, setLabel] = useState(m.label);
  const [does, setDoes] = useState(m.does);
  const [prompt, setPrompt] = useState(m.prompt ?? "");
  const [more, setMore] = useState({ mode: m.mode ?? "tagged", lead: !!m.lead, canEdit: !!m.canEdit, scope: (m.scope === "board" ? "board" : "global") as Level });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const handle = label.trim() === m.label.trim() ? m.name : handleOf(label);
  const problem = handle === m.name ? null : nameProblem(handle, taken.filter((t) => t !== m.name));
  const changed = look.animal !== start.animal || look.tile !== start.tile || label !== m.label || does !== m.does || prompt !== (m.prompt ?? "")
    || more.mode !== (m.mode ?? "tagged") || more.lead !== !!m.lead || more.canEdit !== !!m.canEdit || more.scope !== (m.scope === "board" ? "board" : "global");
  const blocked = !label.trim() ? "Give them a name with letters or numbers" : problem ?? (!prompt.trim() ? "Say what it does in its instructions" : null);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      let name = m.name;
      const scope: Level = m.scope === "board" ? "board" : "global";
      if (handle !== m.name) {
        await api.renameHuddlePreset(slug, m.name, handle, scope);
        await moveLook(m.name, handle).catch(() => {});
        name = handle;
      }
      if (look.animal !== start.animal || look.tile !== start.tile) await saveAvatar(name, look);
      await api.updateTeammate(slug, name, {
        label: label.trim(), does: does.trim() || null, prompt: prompt.trim(), mode: more.mode, lead: more.lead, canEdit: more.canEdit,
        workspace: more.canEdit ? "own" : "shared",
      }, more.scope);
      onSaved(name);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };
  const id = `tp-edit-${m.name}`;
  return (
    <Modal title={`Edit @${m.name}`} onClose={onClose} className="tp-sheet tp-edit" guard={changed && !busy} guardKind="changes">
      <div className="tp-edit-face">
        <DeskFace mate={{ handle: handle || m.name, look }} size={56} ai={false} still />
        <FaceGrid picked={look.animal} onPick={(l) => setLook(l)} />
      </div>
      <button type="button" className="tp-link tp-more-looks" onClick={() => openAvatarEditor(m.name)}>More looks and colours</button>
      <label className="tp-lab" htmlFor={`${id}-n`}>Name</label>
      <input id={`${id}-n`} className="tp-field" value={label} maxLength={MAX_NAME} autoComplete="off" onChange={(e) => setLabel(e.target.value)} aria-describedby={`${id}-h`} />
      <p id={`${id}-h`} className={`tp-hint${problem || !label.trim() ? " bad" : ""}`} aria-live="polite">{label.trim() ? handleHint(handle, problem) : "Give them a name with letters or numbers"}</p>
      <label className="tp-lab" htmlFor={`${id}-d`}>What it does</label>
      <input id={`${id}-d`} className="tp-field" value={does} maxLength={MAX_DOES} onChange={(e) => setDoes(e.target.value)} placeholder="One line for lists" />
      <label className="tp-lab" htmlFor={`${id}-p`}>Its instructions</label>
      <textarea id={`${id}-p`} className="tp-field" rows={5} value={prompt} maxLength={MAX_PROMPT} onChange={(e) => setPrompt(e.target.value)}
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
        <button type="button" className="btn primary" onClick={save} disabled={busy || !changed || !!blocked} title={blocked ?? undefined}>{busy ? "Saving…" : "Save"}</button>
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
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
