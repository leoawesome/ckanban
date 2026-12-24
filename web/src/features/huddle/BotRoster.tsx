import { useState, type ReactNode } from "react";
import { api, type HuddleRoles, type RosterEntry } from "../../lib/api";
import { Select } from "../../components/Select";
import { CloseIcon } from "../../components/icons";
import { TeammateAvatar } from "../team/Team";
import { draftSize, rowKey } from "./huddleText";
import { useBoardLoad, MODE_OPTIONS, type RosterDraft, type RosterRow } from "./HuddleRoster";

// Show the example jobs first when this board offers them.
const examples = new Map([
  ["designer", "Check the layout and the reading order."],
  ["breaker", "Try broken, empty and unexpected inputs."],
  ["blast-radius", "Find what else the change could affect."],
  ["editor", "Make the words short and clear."],
]);

async function catalogue(slug: string) {
  const [data, list] = await Promise.all([api.huddleRoles(slug), api.teammates(slug)]);
  const roles = [...Array.from(examples.keys()).flatMap(id => data.roles.filter(r => r.roleId === id)),
    ...data.roles.filter(r => !examples.has(r.roleId))];
  return { ...data, roles, bots: data.bots.map(b => ({ ...b, mate: list.teammates.find(t => t.name === b.botId) })) };
}

export function useCatalogue(slug: string, reload = 0) {
  return useBoardLoad(slug, reload, catalogue);
}
export type Catalogue = Awaited<ReturnType<typeof catalogue>>;

export function missing(r: RosterEntry, data: HuddleRoles) {
  if (r.roleId && !data.roles.some(x => x.roleId === r.roleId)) return "Role unavailable";
  if (r.botId && !data.bots.some(b => b.botId === r.botId)) return "Teammate missing or archived";
  return r.unavailable ? "Unavailable" : null;
}

export function rosterProblem(d: RosterDraft, data: Catalogue | null) {
  if (!data) return "Waiting for teammates…";
  return d.rows.some(r => missing(r, data)) ? "Replace or remove unavailable seats." : null;
}

export function sessionName(r: RosterEntry, data?: HuddleRoles | null) {
  const bot = data?.bots.find(b => b.botId === r.botId);
  const role = r.role || data?.roles.find(x => x.roleId === r.roleId)?.label || r.roleId;
  return [bot?.label || bot?.name || r.preset || r.handle, role].filter(Boolean).join(" · ") || "Teammate";
}

export function sessions(d: RosterDraft) {
  const n = draftSize(d) - 1;
  return n + (n === 1 ? " seat" : " seats");
}

export function BotRoster({ data, draft, setDraft, children, squad, live, disabled, extra }: {
  data: Catalogue | null; draft: RosterDraft; setDraft: (d: RosterDraft) => void;
  children?: ReactNode; squad?: boolean; live?: boolean; disabled?: boolean;
  extra?: (r: RosterRow, patch: (p: Partial<RosterRow>) => void) => ReactNode;
}) {
  const [selected, select] = useState("");
  const bots = data?.bots ?? [];
  const bot = bots.find(b => b.botId === (selected || draft.rows[0]?.botId || data?.defaultBotId))
    ?? bots.find(b => b.botId === data?.defaultBotId);
  const rows = draft.rows;
  const update = (rows: RosterRow[]) => setDraft({ ...draft, rows });
  const remove = (row: RosterRow) => update(rows.filter(r => r !== row));
  const add = (fields: RosterEntry) => bot && update([...rows, { key: rowKey(), botId: bot.botId, ...fields }]);
  return <fieldset className="br" disabled={disabled}>
    <div className="br-col">
      {children}
      <strong>Choose a teammate</strong>
      <div className="br-line">
        {bots.map(b => <button key={b.botId} type="button" className="btn" aria-pressed={b === bot} onClick={() => select(b.botId)}>
          <TeammateAvatar name={b.botId} size={28} ai={b.mate?.runsOn.ai} />
          <span>{b.label || b.name}<small>{b.mate?.runsOn.aiName}{b.mate && !b.mate.canWork && " · resting"}</small></span>
        </button>)}
        {data && !bots.length && <span>Add a teammate in Team first.</span>}
      </div>
      <small>Each role takes its own seat. You can also pick roles for a second teammate.</small>
      {bot && <>
        <div className="br-line"><strong>Roles for {bot.label || bot.name}</strong>
          <button className="btn ghost" type="button" onClick={() => add({ role: "", prompt: "" })}>+ Custom role</button>
        </div>
        <div className="br-box br-list">
          {[...(data?.roles ?? []), { roleId: "", label: "Without a role" }].map(({ roleId, label }) => {
            const row = rows.find(r => r.botId === bot.botId && (roleId ? r.roleId === roleId : !r.roleId && r.prompt == null && !r.unavailable));
            return <label key={roleId} className="br-line">
              <input type="checkbox" aria-label={label || roleId} checked={!!row} onChange={() => row ? remove(row) : add(roleId ? { roleId } : {})} />
              <span>{label || roleId}{label === roleId && examples.has(roleId) && <small>{examples.get(roleId)}</small>}</span>
            </label>;
          })}
        </div>
      </>}
    </div>
    <div className="br-box">
      <div><div className="br-line"><strong>Who joins</strong><span className="chip" aria-live="polite">{sessions(draft)}</span></div>
        <small>{squad ? "These roles are saved in the squad." : "Each role lasts for this huddle only."}</small></div>
      {!rows.length && <div>Choose a role to add a seat.</div>}
      {rows.map((r, i) => {
        const b = bots.find(x => x.botId === r.botId);
        const name = sessionName(r, data);
        const problem = data && missing(r, data);
        const patch = (fields: Partial<RosterRow>) => update(rows.map(x => x === r ? { ...x, ...fields } : x));
        const custom = !r.roleId && r.prompt != null;
        return <div key={r.key}>
          <div className="br-line">
            {i + 1}
            {b && <TeammateAvatar name={b.botId} size={28} ai={b.mate?.runsOn.ai} />}
            <span className="br-grow"><b>{name}{(r.count ?? 1) > 1 && ' ×' + r.count}</b>
              <small>{problem || b?.mate?.runsOn.aiName}{r.host && " · Runs the huddle"}{r.handle && " · @" + r.handle}</small></span>
            <button type="button" className="btn ghost" aria-label={'Remove ' + name} onClick={() => remove(r)}><CloseIcon /></button>
          </div>
          {problem && <p role="alert">{problem}. {problem === "Teammate missing or archived" ? "Change the teammate in Seat options." : "Remove this seat and choose a replacement."}</p>}
          {custom && <div className="br-col">
            <label>Role<input autoFocus={!r.role} maxLength={64} value={r.role ?? ""} onChange={e => patch({ role: e.target.value })} /></label>
            <label>Reusable instructions<textarea rows={2} value={r.prompt} onChange={e => patch({ prompt: e.target.value })} /></label>
          </div>}
          <details><summary>Seat options</summary>
            <div className="br-col">
              {(b || (r.botId && problem)) && <Select ariaLabel="Teammate" value={b?.botId ?? ""} options={bots.map(x => ({ value: x.botId, label: x.label || x.name }))}
                onChange={botId => patch({ botId, unavailable: undefined })} />}
              {!squad && <label>Focus for this ticket<textarea rows={2} value={r.focus ?? ""} onChange={e => patch({ focus: e.target.value })} /></label>}
              <Select ariaLabel="Reply mode" value={r.mode ?? "tagged"} options={MODE_OPTIONS} onChange={mode => patch({ mode })} />
              <label>Quantity<input type="number" min={1} max={7} disabled={r.host} value={r.count ?? 1}
                onChange={e => patch({ count: Math.min(7, Math.max(1, Math.round(+e.target.value))) })} /></label>
              {!live && <label className="br-line"><input type="checkbox" checked={!!r.host} disabled={(r.count ?? 1) > 1}
                onChange={() => setDraft({ ...draft, ownerHosts: r.host || undefined, rows: rows.map(x => ({ ...x, host: x === r && !r.host || undefined })) })} />Run the huddle</label>}
              {extra?.(r, patch)}
            </div>
          </details>
        </div>;
      })}
      <div><small>Each seat uses its agent’s plan.{!live && !squad && " You can edit the topic or remove a role before starting."}</small></div>
    </div>
  </fieldset>;
}
