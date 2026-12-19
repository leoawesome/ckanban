import { useState } from "react";
import { Modal, ModalCancel } from "../../components/Modal";
import { Select } from "../../components/Select";
import { ChevronDownIcon, ChevronUpIcon } from "../../components/icons";
import { api, type Profile, type HuddlePreset, type RosterEntry, type TeammateGallery, type Ticket } from "../../lib/api";
import { aboutPct } from "../../lib/plan";
import { usePlanRate } from "../../hooks/usePlanTotals";
import { TeammateAvatar } from "../team/Team";
import { clockTime } from "../usage/limitText";
import { DEFAULT_MAX, draftSize, handleBase, MODE_LABEL, rowKey } from "./huddleText";
import { useBoardLoad, type RosterDraft, type RosterRow } from "./HuddleRoster";
import { effortLevels, hostIndex, matches, roleText, seatRules } from "./proposalChoices";
import { resolveSeat } from "./seatText";

const modes = (["tagged", "monitor"] as const).map(value => ({ value, label: MODE_LABEL[value] }));
type Effort = ReturnType<typeof effortLevels>;

function EffortChoice({ name, effort, value, change }: {
  name: string; effort: Effort; value?: string; change: (v?: string) => void;
}) {
  const { saved, levels, ai, model } = effort;
  const choices = [saved, ...levels.filter(v => v !== saved)];
  if (!ai) return <small>Effort unavailable</small>;
  if (!levels.length || choices.length === 1) return <small>{model || ai} has fixed effort{saved && ` (${saved})`}</small>;
  return <div className={value ? "hp-effort changed" : "hp-effort"}>
    <Select ariaLabel={`Effort for ${name}`} value={value ?? saved}
      options={choices.map(v => ({ value: v, label: v || "Default", hint: v === saved ? "Usual effort" : undefined }))}
      renderValue={o => <>Effort · {o?.label}</>} onChange={v => change(v === saved ? undefined : v)} />
    {value && <small>This huddle only</small>}
  </div>;
}

type Settings = TeammateGallery & { board?: Profile };

async function loadSettings(slug: string): Promise<Settings> {
  const [gallery, boards] = await Promise.all([api.teammateGallery(slug), api.profiles()]);
  // One-off roles inherit the board settings, unlike a new saved teammate from the gallery.
  return { ...gallery, board: boards.find(b => b.slug === slug), default: { ...gallery.default, model: null, effort: null } };
}

type AddProps = { gallery: Settings | null; close: () => void; add: (rows: RosterEntry[]) => void };

function Picker({ presets, exclude, remaining, gallery, close, add }: AddProps & {
  presets: HuddlePreset[]; exclude: Set<string>; remaining: number;
}) {
  const [query, search] = useState("");
  const [selected, select] = useState<string[]>([]);
  const [limit, show] = useState(30);
  const results = matches(presets, exclude, query, limit + 1);
  const left = remaining - selected.length;
  return <Modal title="Add teammates" className="hp-picker" onClose={close}>
    <div className="hp-dialog">
      <input type="search" aria-label="Search teammates" placeholder="Search names or roles" value={query}
        onChange={e => { search(e.target.value); show(30); }} />
      <div key={query} className="hp-results">
        {!results.length && <p role="status">No matches. Try a role or clear the search.</p>}
        {results.slice(0, limit).map(p => {
          const checked = selected.includes(p.name);
          const effort = effortLevels(gallery, p.provider ? { provider: p.provider, model: p.model, effort: p.effort ?? null } : null);
          return <label key={p.name} className="hp-pick">
            <TeammateAvatar name={p.name} size={32} />
            <span className="hp-grow"><b>@{p.name}</b><small>{roleText(p)}</small></span>
            <small>{effort.saved || "Default"} effort</small>
            <input type="checkbox" checked={checked} disabled={!left && !checked}
              onChange={() => select(checked ? selected.filter(n => n !== p.name) : [...selected, p.name])} />
          </label>;
        })}
        {results.length > limit && <button className="btn" onClick={() => show(limit + 30)}>Show more</button>}
      </div>
      <div className="hp-bar">
        <small aria-live="polite">{left} {left === 1 ? "seat" : "seats"} left</small>
        <ModalCancel />
        <button className="btn primary" disabled={!selected.length}
          onClick={() => add(selected.map(preset => ({ preset, teammate: preset, count: 1 })))}>
          Add {selected.length || ""} selected
        </button>
      </div>
    </div>
  </Modal>;
}

function Temporary({ gallery, close, add }: AddProps) {
  const [role, setRole] = useState("");
  const [focus, setFocus] = useState("");
  const [effort, setEffort] = useState<string>();
  const levels = effortLevels(gallery, gallery?.default ?? null);
  return <Modal title="Temporary teammate" subtitle="Only joins this huddle. Won’t be saved to your team." onClose={close}>
    <form className="hp-dialog" onSubmit={e => {
      e.preventDefault();
      if (role.trim() && focus.trim()) add([{ role: role.trim(), focus: focus.trim(), count: 1, huddleEffort: effort }]);
    }}>
      <label>Role<input required maxLength={64} placeholder="e.g. First-time user" value={role} onChange={e => setRole(e.target.value)} /></label>
      <label>Instructions<textarea required rows={3} value={focus} onChange={e => setFocus(e.target.value)} /></label>
      <EffortChoice name="temporary teammate" effort={levels} value={effort} change={setEffort} />
      <small>Uses the board’s default AI{levels.ai && ` · ${levels.ai}`}</small>
      <div className="hp-bar"><ModalCancel /><button className="btn primary" disabled={!role.trim() || !focus.trim()}>Add to huddle</button></div>
    </form>
  </Modal>;
}

export function ProposalTeam({ children, slug, owner, presets, tickets, hostId, draft, setDraft, start }: {
  children: React.ReactNode; slug: string; owner: string; presets: HuddlePreset[]; tickets: Ticket[]; hostId: string;
  draft: RosterDraft; setDraft: (d: RosterDraft) => void; start: () => void;
}) {
  const { value: gallery, failed } = useBoardLoad(slug, 0, loadSettings);
  const [dialog, open] = useState<"picker" | "temporary" | null>(null);
  const [expanded, expand] = useState<string[]>([]);
  const size = draftSize(draft);
  const remaining = Math.max(0, DEFAULT_MAX - size);
  const rate = usePlanRate();
  const pct = aboutPct(draft.maxCostUsd, rate);
  const byName = new Map(presets.map(p => [p.name, p]));
  const seats = draft.rows.map(row => {
    const seat = resolveSeat(row, presets, gallery?.entries ?? [], gallery?.ais ?? null,
      gallery?.default ?? null, clockTime, Date.now(), t => !!byName.get(t.name)?.providerPicked);
    const p = seat.teammate ? byName.get(seat.teammate.name) : gallery?.entries.find(e => e.name === seat.entry?.name);
    return { row, seat, p, host: row.host, ...seatRules(row, p) };
  });
  const hostAt = hostIndex(seats, !!draft.template, draft.ownerHosts);
  const exclude = new Set(["main", owner, ...seats.map(({ seat }) => seat.teammate?.name ?? seat.handle)]);
  const invitable = tickets.filter(t => t.id !== hostId && !draft.invites.includes(t.id));
  const close = () => open(null);
  const add = (rows: RosterEntry[]) => {
    setDraft({ ...draft, rows: [...draft.rows, ...rows.map(r => ({ ...r, key: rowKey() }))] });
    close();
  };
  return <>
    <div className="hp-owner">
      <TeammateAvatar name={owner} size={32} />
      <span className="hp-grow"><b>@{owner}</b> · On this ticket<small>{hostAt >= 0 ? "Handles decisions and the final report" : "Runs the huddle and reports back"}</small></span>
      <Select ariaLabel={`When @${owner} replies`} value={draft.mainMode ?? byName.get("main")?.mode ?? "monitor"}
        options={modes} onChange={mainMode => setDraft({ ...draft, mainMode })} />
    </div>
    <div className="hp-bar">
      <strong className="hp-grow">Team · {size - 1}</strong>
      <button className="btn" disabled={!remaining} onClick={() => open("temporary")}>+ Temporary teammate</button>
      <button className="btn hp-add" disabled={!remaining} onClick={() => open("picker")}>+ Add teammates</button>
    </div>
    {failed && <small role="alert">Couldn’t load AI settings. Collapse and reopen to retry.</small>}
    {seats.map(({ row, seat, p, lead, mode }, index) => {
      const host = index === hostAt;
      const { key, count = 1 } = row;
      const temp = !row.preset;
      const name = temp ? row.role || "Temporary teammate" : `@${seat.handle}`;
      const effort = effortLevels(gallery, seat.saved);
      const edits = row.canEdit ?? p?.canEdit ?? (row.workspace ?? p?.workspace) === "own";
      const visible = expanded.includes(key);
      const toggle = () => expand(visible ? expanded.filter(k => k !== key) : [...expanded, key]);
      const patch = (data: Partial<RosterRow>) => setDraft({ ...draft, rows: draft.rows.map(r => r.key === key ? { ...r, ...data } : r) });
      return <div className="hp-row" key={key}>
        <div className="hp-person">
          <TeammateAvatar name={p?.name ?? seat.handle} size={40} ai={seat.now} />
          <button className="hp-grow hp-plain" aria-expanded={visible} onClick={toggle}>
            <b>{name}{count > 1 && ` × ${count}`}</b>{" "}
            {host && <span className="pill host">{count > 1 ? "First copy leads" : "Huddle lead"}</span>}
            {temp && <span className="pill lead">Temporary</span>}
            <small>{temp ? "One-time role" : p ? roleText(p) : row.preset}
              {lead && " · Can add teammates"}{edits && " · Changes files in its own copy"}</small>
          </button>
          <div className="hp-level"><EffortChoice name={name} effort={effort} value={row.huddleEffort} change={huddleEffort => patch({ huddleEffort })} /></div>
          <button className="icon-btn hp-toggle" aria-label={`Edit ${name}`} aria-expanded={visible} onClick={toggle}>
            {visible ? <ChevronUpIcon /> : <ChevronDownIcon />}
          </button>
        </div>
        {seat.warn && <small>{seat.warn}. {seat.then}</small>}
        {!visible ? <button className="hp-plain hp-focus" onClick={toggle}>{row.focus || (temp ? "Add instructions" : "Add a focus")}</button> :
          <div className="hp-edit">
            {temp && <label>Role<input value={row.role ?? ""} maxLength={64} onChange={e => patch({ role: e.target.value })} /></label>}
            <label>{temp ? "Instructions" : "Focus"}<textarea rows={2} value={row.focus ?? ""} onChange={e => patch({ focus: e.target.value })} /></label>
            <div className="hp-bar">
              <span>Reply <Select ariaLabel={`Reply mode for ${name}`} options={modes} value={mode} onChange={mode => patch({ mode })} /></span>
              <label>Qty <input type="number" min={1} max={count + remaining} value={count} disabled={row.host}
                onChange={e => patch({ count: Math.max(1, Math.min(count + remaining, Math.round(+e.target.value))) })} /></label>
              {lead && (count === 1 || host) && <button className="btn" aria-pressed={!!host} onClick={() => setDraft({ ...draft,
                ownerHosts: host || undefined, rows: draft.rows.map(r => ({ ...r, host: r.key === key && !host || undefined })) })}>{host ? `Let @${owner} lead` : "Lead huddle"}</button>}
              <button className="btn ghost" onClick={() => setDraft({ ...draft, rows: draft.rows.filter(r => r.key !== key) })}>Remove</button>
            </div>
            <div className="hp-bar">
              <small className="hp-grow">{[effort.ai, effort.model, effort.saved ? `Usual effort · ${effort.saved}` : "Default effort"].filter(Boolean).join(" · ")}</small>
              {row.huddleEffort && <button className="btn ghost" onClick={() => patch({ huddleEffort: undefined })}>Reset effort</button>}
            </div>
          </div>}
      </div>;
    })}
    {draft.invites.map(id => {
      const t = tickets.find(x => x.id === id);
      return <div className="hp-bar" key={id}><span className="hp-grow">{t?.title ?? id}
        <small>Joins as @{handleBase(`${t?.planKey || t?.title.split(/\s+/)[0] || "ticket"}-main`)}</small></span>
        <button className="btn ghost" onClick={() => setDraft({ ...draft, invites: draft.invites.filter(x => x !== id) })}>Remove invite</button>
      </div>;
    })}
    {!!invitable.length && !!remaining && <Select ariaLabel="Invite a ticket" value={"" as string} renderValue={() => "+ Invite ticket"}
      options={invitable.map(t => ({ value: t.id, label: t.title, hint: t.id }))}
      onChange={id => setDraft({ ...draft, invites: [...draft.invites, id] })} />}
    <div className="hp-bar hp-budget">
      <label>Budget $ <input type="number" min={1} value={draft.maxCostUsd} aria-label="Budget in dollars"
        onKeyDown={e => { if (e.key === "Enter") start(); }} onChange={e => setDraft({ ...draft, maxCostUsd: +e.target.value })} /></label>
      <small className="hp-grow" aria-live="polite">{size} of {DEFAULT_MAX} seats including @{owner}{pct && ` · ${pct} of a 5-hour window`}</small>
      {children}
    </div>
    {dialog === "picker" && <Picker {...{ presets, exclude, remaining, gallery, close, add }} />}
    {dialog === "temporary" && <Temporary {...{ gallery, close, add }} />}
  </>;
}
