import { useOwnerName } from "../../hooks/botNames";
import { BotRoster, sessionName, type Catalogue } from "./BotRoster";
import { Select } from "../../components/Select";
import { api, type Profile, type HuddlePreset, type TeammateGallery, type Ticket } from "../../lib/api";
import { aboutPct } from "../../lib/plan";
import { usePlanRate } from "../../hooks/usePlanTotals";
import { TeammateAvatar } from "../team/Team";
import { DEFAULT_MAX, draftSize, handleBase, MODE_LABEL } from "./huddleText";
import { useBoardLoad, type RosterDraft } from "./HuddleRoster";
import { effortLevels, hostIndex } from "./proposalChoices";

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

export function ProposalTeam({ data, children, slug, owner, presets, tickets, hostId, draft, setDraft, start }: {
  data: Catalogue | null; children: React.ReactNode; slug: string; owner: string; presets: HuddlePreset[]; tickets: Ticket[]; hostId: string;
  draft: RosterDraft; setDraft: (d: RosterDraft) => void; start: () => void;
}) {
  const { value: gallery, failed } = useBoardLoad(slug, 0, loadSettings);
  const size = draftSize(draft);
  const remaining = Math.max(0, DEFAULT_MAX - size);
  const rate = usePlanRate();
  const pct = aboutPct(draft.maxCostUsd, rate);
  const byName = new Map(presets.map(p => [p.name, p]));
  const handle = useOwnerName()(owner);
  const hostAt = hostIndex(draft.rows, !!draft.template, draft.ownerHosts);
  const invitable = tickets.filter(t => t.id !== hostId && !draft.invites.includes(t.id));
  return <>
    <div className="hp-owner">
      {owner && <TeammateAvatar name={owner} size={32} />}
      <span className="hp-grow"><b>{handle ? "@" + handle : "Unassigned"}</b> · On this ticket<small>{hostAt >= 0 ? "Handles decisions and the final report" : "Runs the huddle and reports back"}</small></span>
      <Select ariaLabel={`When @${handle} replies`} value={draft.mainMode ?? byName.get("main")?.mode ?? "monitor"}
        options={modes} onChange={mainMode => setDraft({ ...draft, mainMode })} />
    </div>
    <BotRoster data={data} draft={draft} setDraft={setDraft} extra={(row, patch) => {
      const runs = data?.bots.find(b => b.botId === row.botId)?.mate?.runsOn;
      const effort = effortLevels(gallery, runs ? { provider: runs.ai, model: runs.model, effort: runs.effort } : null);
      return <EffortChoice name={sessionName(row, data)} effort={effort} value={row.huddleEffort} change={huddleEffort => patch({ huddleEffort })} />;
    }} />
    {failed && <small role="alert">Couldn’t load effort settings. Collapse and reopen to retry.</small>}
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
      <small className="hp-grow" aria-live="polite">{size} of {DEFAULT_MAX} seats including {handle ? "@" + handle : "Unassigned"}{pct && ` · ${pct} of a 5-hour window`}</small>
      {children}
    </div>
  </>;
}
