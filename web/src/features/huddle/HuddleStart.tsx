import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMedia } from "../../hooks/usePhone";
import { autoGrow } from "../../lib/autoGrow";
import type { Ticket } from "../../lib/api";
import { Select } from "../../components/Select";
import { HuddleIcon, PlusIcon } from "../../components/icons";
import { AI_NAMES } from "../../lib/models";
import { aboutPct } from "../../lib/plan";
import { usePlanRate } from "../../hooks/usePlanTotals";
import { TeammateAvatar, type HuddleSeed, type TeamRequest } from "../team/Team";
import { TOPIC_MAX, ticketTopicText } from "../team/squadText";
import { draftError, rosterDraft, SquadPicker, startFromDraft, useTemplates, type RosterDraft } from "./HuddleRoster";
import { applyTemplate, handleBase } from "./huddleText";
import { capCounts, costSplit } from "./seatText";
import { BotRoster, rosterProblem, sessions, useCatalogue } from "./BotRoster";

const STEP = 5;

/** No huddle yet: pick who joins and start one by hand. */
export function StartHuddle({ slug, ticket, tickets, onError, onBack, onStarted, seed }: {
  slug: string;
  ticket: Ticket;
  tickets: Ticket[];
  onError: (m: string) => void;
  onBack?: () => void;
  onStarted: () => void;
  seed: { seed: HuddleSeed; n: number } | null;
  onOpenTeam?: (r: TeamRequest) => void;
}) {
  const [reload, setReload] = useState(0);
  const { value: data, failed } = useCatalogue(slug, reload);
  const templates = useTemplates(slug);
  const rate = usePlanRate();
  const [draft, setDraft] = useState<RosterDraft>(() => rosterDraft([]));
  // Start huddle from the Team page: that teammate alone, or the squad's people and rules (once they load); from
  // Call a meeting: what was picked and typed there.
  const seeded = useRef(0);
  useEffect(() => {
    if (!data || !seed || seeded.current === seed.n) return;
    if ("template" in seed.seed && !templates) return;
    seeded.current = seed.n;
    if (seed.seed.question) setTopic(seed.seed.question);
    if ("preset" in seed.seed) {
      const id = seed.seed.preset;
      setDraft(rosterDraft([{ botId: data.bots.find(b => b.botId === id || b.name === id)?.botId ?? id }]));
      return;
    }
    if ("roster" in seed.seed) {
      setDraft(rosterDraft(seed.seed.roster));
      return;
    }
    const name = seed.seed.template;
    const t = templates?.find((x) => x.name === name);
    if (t) setDraft((d) => applyTemplate(d, t));
    else onError(`No squad "${name}" on this board.`);
  }, [seed?.n, templates, data]);
  const [busy, setBusy] = useState(false);
  const [topic, setTopic] = useState(() => ticketTopicText(ticket));
  const narrow = useMedia("(max-width: 500px)");
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = field.current;
    if (!el || !narrow) return;
    autoGrow(el, 5, Infinity);
    return () => { el.style.height = el.style.overflowY = ""; };
  }, [topic, narrow]);
  const loading = !data;
  const split = costSplit(draft.rows.map(r => ({ now: data?.bots.find(b => b.botId === r.botId)?.mate?.runsOn.ai ?? null, count: r.count })));
  const capped = capCounts(split);
  const err = draftError(draft) ?? rosterProblem(draft, data);
  const n = new Set(draft.rows.map(r => r.botId)).size;
  const addOptions = [
    ...tickets.filter((t) => t.id !== ticket.id && !draft.invites.includes(t.id)).map((t, i) => ({ value: `t:${t.id}`, label: t.title, hint: "invite whoever sits at this ticket", dividerBefore: i === 0 })),
  ];
  const add = (v: string) => {
    if (v.startsWith("t:")) setDraft((d) => ({ ...d, invites: [...d.invites, v.slice(2)] }));
  };

  const start = async () => {
    if (busy || err || loading) return;
    setBusy(true);
    try {
      await startFromDraft(slug, ticket.id, draft, topic);
      onStarted();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel-scroll panel-huddle-start hs">
      <div className="hs-body">
        <p className="huddle-intro"><HuddleIcon /> Start a huddle</p>
        <BotRoster data={data} draft={draft} setDraft={setDraft} disabled={busy}>
        <label className="hs-field">
          <span className="hs-label">What should they work on?</span>
          <textarea ref={field} className="hs-topic" rows={2} value={topic} maxLength={TOPIC_MAX} disabled={busy} onChange={(e) => setTopic(e.target.value)} />
        </label>
        {!!templates?.length && (
          <div className="hs-field hs-squad">
            <span className="hs-label">Squad <span className="hs-hint">saved seats</span></span>
            <SquadPicker templates={templates} draft={draft} setDraft={setDraft} disabled={busy} quiet />
          </div>
        )}
        </BotRoster>
        <div>
            {draft.invites.map((id) => {
              const t = tickets.find((x) => x.id === id);
              return (
                <div key={id} className="hs-seat hs-invite">
                  <span className="hs-seat-t">
                    <span className="hs-seat-name"><b>@{handleBase(`${t?.planKey || t?.title.split(/\s+/)[0] || "ticket"}-main`)}</b></span>
                    <span className="hs-seat-sub">Invited ticket: {t?.title ?? id}</span>
                  </span>
                  <button type="button" className="btn ghost small" disabled={busy} onClick={() => setDraft((d) => ({ ...d, invites: d.invites.filter((x) => x !== id) }))}>Remove</button>
                </div>
              );
            })}
            {addOptions.length > 0 && (
              <Select ariaLabel="Invite a ticket" className="hs-add" value={"" as string} options={addOptions} onChange={add} menuMaxHeight={320}
                renderValue={() => <span className="hs-add-v"><PlusIcon size={16} /> Invite a ticket</span>} />
            )}
        </div>
        {split.length > 0 && (
          <div className="hs-cost">
            {split.map((s) => (
              <div key={s.provider} className="hs-cost-ln">
                <b>{s.count} on {AI_NAMES[s.provider]}</b>
                <span className="hs-cost-m">
                  {s.provider === "claude"
                    ? `up to $${draft.maxCostUsd}${aboutPct(draft.maxCostUsd, rate) ? ` · ${aboutPct(draft.maxCostUsd, rate)} of your 5-hour window` : ""}`
                    : `uses your ${AI_NAMES[s.provider]} plan · not in the $ cap`}
                </span>
              </div>
            ))}
          </div>
        )}
        {capped && (
          <div className="hs-spend" role="group" aria-label="Spend up to">
            <span className="hs-spend-k">Spend up to</span>
            <span className="hs-stepper">
              <button type="button" aria-label="Spend $5 less" disabled={busy || draft.maxCostUsd <= STEP}
                onClick={() => setDraft((d) => ({ ...d, maxCostUsd: Math.max(STEP, d.maxCostUsd - STEP) }))}>−</button>
              <b aria-live="polite">${draft.maxCostUsd}</b>
              <button type="button" aria-label="Spend $5 more" disabled={busy} onClick={() => setDraft((d) => ({ ...d, maxCostUsd: d.maxCostUsd + STEP }))}>+</button>
            </span>
          </div>
        )}
      </div>
      <div className="hs-dock">
        <div className="br-grow"><b>{sessions(draft)}</b><div className="muted small">{n} teammate{n === 1 ? "" : "s"} selected</div></div>
        {failed ? (
          <>
            <span className="hs-err" role="alert">Couldn't load the teammates.</span>
            <button type="button" className="btn" onClick={() => setReload((n) => n + 1)}>Try again</button>
          </>
        ) : draft.rows.length > 0 && err && <span className="hs-err" role="alert">{err}</span>}
        {onBack && <button type="button" className="btn" onClick={onBack}>{narrow ? "Back" : "Back to the huddle"}</button>}
        <button type="button" className="btn primary hs-start" onClick={start} disabled={busy || !!err || loading}>{busy ? "Starting…" : "Start huddle"}</button>
      </div>
    </div>
  );
}
