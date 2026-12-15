// The start-a-huddle form (mockup i-final-start): the topic, a squad, one list of seats (each row a button that opens
// that teammate's Runs on sheet), the cost split by AI, and a dock with Spend up to and Start that rides on the phone
// keyboard (the ticket drawer fits itself to the keyboard; `.kb-open` folds the seats into one faces line).
import { useEffect, useRef, useState } from "react";
import { api, type HuddlePreset, type TeammateGallery, type Ticket } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { Select, type SelectOption } from "../../components/Select";
import { ChevronRightIcon, HuddleIcon, PlusIcon } from "../../components/icons";
import { AI_NAMES } from "../../lib/models";
import { aboutPct } from "../../lib/plan";
import { usePlanRate } from "../../hooks/usePlanTotals";
import { clockTime } from "../usage/limitText";
import { giveGalleryLook } from "../avatar/AvatarFace";
import { TeammateAvatar, type HuddleSeed, type TeamRequest } from "../team/Team";
import { RunsOnSheet } from "../team/RunsOnSheet";
import { aiOf, runsOnText, type RunsOn } from "../team/runsOn";
import { TOPIC_MAX, ticketTopicText } from "../team/squadText";
import { draftError, rosterDraft, SquadPicker, startFromDraft, usePresetsState, useTemplates, type RosterDraft, type RosterRow } from "./HuddleRoster";
import { applyTemplate, handleBase } from "./huddleText";
import { capCounts, costSplit, entryTitle, resolveSeat, type Seat } from "./seatText";

const STEP = 5;
const sameRuns = (a: RunsOn, b: RunsOn) => a.provider === b.provider && (a.model ?? null) === (b.model ?? null) && (a.effort ?? null) === (b.effort ?? null);

/** The board's teammate gallery (its AIs, entries and default); `reload` fetches it again. `failed`: the last try did. */
function useGallery(slug: string, reload: unknown): { gallery: TeammateGallery | null; failed: boolean } {
  const [g, setG] = useState<{ gallery: TeammateGallery | null; failed: boolean }>({ gallery: null, failed: false });
  useEffect(() => {
    let live = true;
    api.teammateGallery(slug).then((gallery) => live && setG({ gallery, failed: false }), () => live && setG((x) => ({ ...x, failed: true })));
    return () => {
      live = false;
    };
  }, [slug, reload]);
  return g;
}

/** No huddle yet: pick who joins and start one by hand. */
export function StartHuddle({ slug, ticket, tickets, onError, onBack, onStarted, seed, onOpenTeam }: {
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
  const { presets, failed: presetsFailed } = usePresetsState(slug, reload);
  const { gallery, failed: galleryFailed } = useGallery(slug, reload);
  const templates = useTemplates(slug);
  const rate = usePlanRate();
  const [draft, setDraft] = useState<RosterDraft>(() => rosterDraft(seed && "preset" in seed.seed ? [{ preset: seed.seed.preset }] : [{ preset: "reviewer" }, { preset: "qa" }]));
  // Start huddle from the Team tab: that teammate alone, or the squad's people and rules (once they load).
  const seeded = useRef(0);
  useEffect(() => {
    if (!seed || seeded.current === seed.n) return;
    if ("preset" in seed.seed) {
      seeded.current = seed.n;
      setDraft(rosterDraft([{ preset: seed.seed.preset }]));
      return;
    }
    if (!templates) return;
    seeded.current = seed.n;
    const name = seed.seed.template;
    const t = templates.find((x) => x.name === name);
    if (t) setDraft((d) => applyTemplate(d, t));
    else onError(`No squad "${name}" on this board.`);
  }, [seed?.n, templates]);
  const [busy, setBusy] = useState(false);
  const [topic, setTopic] = useState(() => ticketTopicText(ticket));
  const [open, setOpen] = useState<string | null>(null);

  const teammates = (presets ?? []).filter((p) => p.name !== "main");
  const entries = gallery?.entries ?? [];
  const ais = gallery?.ais ?? null;
  const oneOff: RunsOn | null = gallery?.default ? { provider: gallery.default.provider, model: gallery.default.model, effort: gallery.default.effort } : null;
  const loading = presets === null || gallery === null;
  const failed = (presets === null && presetsFailed) || (gallery === null && galleryFailed);
  // Renamed or removed teammates: drop rows nobody can fill (no teammate, gallery entry or one-off role of that name).
  useEffect(() => {
    if (loading) return;
    const known = new Set([...teammates.map((p) => p.name), ...entries.map((e) => e.name)]);
    setDraft((d) => ({ ...d, rows: d.rows.filter((r) => !r.preset || known.has(r.preset) || r.fill?.state === "teammate") }));
  }, [loading, presets, gallery]);

  const seatOf = (r: RosterRow): Seat => resolveSeat(r, teammates, entries, ais, oneOff, clockTime, Date.now(), (t) => !!(t as HuddlePreset).providerPicked);
  const seats = draft.rows.map((r) => ({ row: r, seat: seatOf(r) }));
  const split = costSplit(seats.map(({ row, seat }) => ({ now: seat.now, count: row.count })));
  const capped = capCounts(split);
  // Until the gallery is here, a seat with no teammate may still be a gallery one: it isn't missing, and stays.
  const missing = loading ? undefined : seats.find(({ seat }) => seat.kind === "missing");
  const err = draftError(draft) ?? (missing ? `No teammate @${missing.seat.handle} on this board. Remove it or add it in Team.` : null);
  const count = draft.rows.reduce((n, r) => n + (r.count ?? 1), 0) + draft.invites.length;
  const warnings = seats.filter(({ seat }) => seat.warn).length;

  const setRow = (key: string, patch: Partial<RosterRow>) => setDraft((d) => ({ ...d, rows: d.rows.map((r) => (r.key === key ? { ...r, ...patch } : r)) }));
  const removeRow = (key: string) => {
    setDraft((d) => ({ ...d, rows: d.rows.filter((r) => r.key !== key) }));
    setOpen(null);
  };
  const seated = new Set(seats.flatMap(({ row, seat }) => [seat.teammate?.name, row.preset].filter(Boolean) as string[]));
  const addOptions: SelectOption<string>[] = [
    ...teammates.filter((p) => !seated.has(p.name)).map((p) => ({ value: `p:${p.name}`, label: `@${p.name}`, hint: p.about || undefined })),
    ...entries.filter((e) => !e.have && !seated.has(e.name)).map((e, i) => ({ value: `p:${e.name}`, label: `@${e.name}`, hint: `from the gallery · ${e.about}`, dividerBefore: i === 0 })),
    ...tickets.filter((t) => t.id !== ticket.id && !draft.invites.includes(t.id)).map((t, i) => ({ value: `t:${t.id}`, label: t.title, hint: "invite this ticket's own AI", dividerBefore: i === 0 })),
  ];
  const add = (v: string) => {
    if (v.startsWith("t:")) setDraft((d) => ({ ...d, invites: [...d.invites, v.slice(2)] }));
    else if (v.startsWith("p:")) setDraft((d) => ({ ...d, rows: [...d.rows, { key: `a${Date.now()}`, preset: v.slice(2), count: 1 }] }));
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

  const current = seats.find(({ row }) => row.key === open) ?? null;
  return (
    <div className="panel-scroll panel-huddle-start hs">
      <div className="hs-body">
        <p className="huddle-intro"><HuddleIcon /> A few helpers look at this together and agree on a list.</p>
        <label className="hs-field">
          <span className="hs-label">What should the team work on?</span>
          <textarea className="hs-topic" rows={3} value={topic} maxLength={TOPIC_MAX} disabled={busy} onChange={(e) => setTopic(e.target.value)} />
        </label>
        {!!templates?.length && (
          <div className="hs-field hs-squad">
            <span className="hs-label">Squad <span className="hs-hint">names only · edit in Team</span></span>
            <SquadPicker templates={templates} draft={draft} setDraft={setDraft} disabled={busy} quiet />
          </div>
        )}
        <div className="hs-field">
          <span className="hs-label">Who joins · {count} <span className="hs-hint">tap a row to see what it runs on</span></span>
          <div className="hs-faces" aria-hidden>
            {seats.map(({ row, seat }) => (
              <span key={row.key} className={seat.warn ? "hs-face warn" : "hs-face"}><TeammateAvatar name={seat.teammate?.name ?? seat.handle} size={28} ai={seat.now} /></span>
            ))}
            <span>{count}{warnings ? ` · ${warnings} warning${warnings === 1 ? "" : "s"}` : ""}</span>
          </div>
          <div className="hs-seats">
            {seats.map(({ row, seat }) => <SeatRowButton key={row.key} row={row} seat={seat} ais={ais} unsure={loading ? (failed ? "Couldn't load what it runs on" : "Loading…") : null} onOpen={() => setOpen(row.key)} />)}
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
              <Select ariaLabel="Add a teammate" className="hs-add" value={"" as string} options={addOptions} onChange={add} menuMaxHeight={320}
                renderValue={() => <span className="hs-add-v"><PlusIcon size={16} /> Add a teammate</span>} />
            )}
          </div>
        </div>
        {split.length > 0 && (
          <div className="hs-cost">
            {split.map((s) => (
              <div key={s.provider} className="hs-cost-ln">
                <TeammateAvatar name={s.provider} size={24} />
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
      </div>
      <div className="hs-dock">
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
        <span className="spacer" />
        {failed ? (
          <>
            <span className="hs-err" role="alert">Couldn't load the teammates.</span>
            <button type="button" className="btn" onClick={() => setReload((n) => n + 1)}>Try again</button>
          </>
        ) : err && <span className="hs-err" role="alert">{err}</span>}
        {onBack && <button type="button" className="btn" onClick={onBack}>Back to the huddle</button>}
        <button type="button" className="btn primary hs-start" onClick={start} disabled={busy || !!err || loading}>{busy ? "Starting…" : "Start huddle"}</button>
      </div>
      {current && (
        <SeatSheet key={`${current.row.key}:${current.seat.teammate?.name ?? current.seat.handle}`} slug={slug} row={current.row} seat={current.seat} gallery={gallery}
          onClose={() => setOpen(null)} onRemove={() => removeRow(current.row.key)} onSwap={(name) => setRow(current.row.key, { teammate: name })}
          onSaved={() => { setOpen(null); setReload((n) => n + 1); }}
          onOpenTeam={onOpenTeam && current.seat.teammate ? () => { setOpen(null); onOpenTeam({ action: "open", name: current.seat.teammate!.name }); } : undefined} />
      )}
    </div>
  );
}

/** One seat: face with its AI badge, @handle and tags, then what it runs on (or its one warning and what happens instead). */
function SeatRowButton({ row, seat, ais, unsure, onOpen }: {
  row: RosterRow;
  seat: Seat;
  ais: TeammateGallery["ais"] | null;
  /** Said instead of "Not on this board" while the gallery isn't loaded (or couldn't be). */
  unsure: string | null;
  onOpen: () => void;
}) {
  const waiting = seat.kind === "missing" && unsure !== null;
  const runs = seat.saved ? runsOnText(aiOf(ais, seat.saved.provider), seat.saved, true) : null;
  const sub = waiting ? unsure
    : seat.kind === "missing" ? "Not on this board: remove it or add it in Team"
    : seat.warn ? seat.then
    : seat.kind === "gallery" ? `Joins this board on Start · ${runs}`
    : seat.kind === "one-off" ? `One-off seat · ${runs}`
    : runs;
  const warn = seat.warn || (seat.kind === "missing" && !waiting);
  return (
    <button type="button" className={`hs-seat${warn ? " warn" : ""}`} onClick={onOpen} disabled={waiting} aria-haspopup="dialog">
      <span className={warn ? "hs-face warn" : "hs-face"}><TeammateAvatar name={seat.teammate?.name ?? seat.entry?.name ?? seat.handle} size={40} ai={seat.now} /></span>
      <span className="hs-seat-t">
        <span className="hs-seat-name">
          <b>@{seat.handle}</b>{(row.count ?? 1) > 1 && <span className="muted"> ×{row.count}</span>}
          {seat.kind === "gallery" && <span className="hs-tag">from the gallery</span>}
          {seat.inPlaceOf && <span className="hs-tag">in place of {entryTitle(seat.inPlaceOf)}</span>}
          {row.host ? <span className="hs-tag lead">runs the huddle</span> : seat.lead && <span className="hs-tag lead">lead</span>}
        </span>
        {seat.warn && <span className="hs-seat-warn">{seat.warn}</span>}
        <span className="hs-seat-sub">{sub}</span>
      </span>
      {!waiting && <ChevronRightIcon size={16} />}
    </button>
  );
}

/**
 * A seat tapped: its teammate's Runs on sheet (saves to the teammate everywhere it's used), who sits in the seat when
 * several teammates came from the same gallery entry, and Remove. A gallery seat's Save creates the teammate first.
 */
function SeatSheet({ slug, row, seat, gallery, onClose, onRemove, onSwap, onSaved, onOpenTeam }: {
  slug: string;
  row: RosterRow;
  seat: Seat;
  gallery: TeammateGallery | null;
  onClose: () => void;
  onRemove: () => void;
  onSwap: (name: string) => void;
  onSaved: () => void;
  onOpenTeam?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = seat.teammate?.name ?? seat.entry?.name ?? seat.handle;
  const remove = { label: "Remove", onClick: onRemove };
  if (!seat.saved || seat.kind === "one-off" || seat.kind === "missing") {
    return (
      <Modal title={`@${seat.handle}`} onClose={onClose} className="ro-sheet">
        <div className="ro-body">
          <p className="ro-note">{seat.kind === "missing"
            ? `No teammate or gallery entry is called @${row.preset}. Remove the seat, or add the teammate in Team.`
            : `A one-off seat for this huddle only${seat.saved ? `, on ${runsOnText(aiOf(gallery?.ais, seat.saved.provider), seat.saved, true)}` : ""}. Save it as a teammate in Team to pick its AI.`}</p>
        </div>
        <div className="ro-foot">
          <button type="button" className="btn ghost danger ro-remove" onClick={onRemove}>Remove</button>
          <button type="button" className="btn primary" onClick={onClose}>Done</button>
        </div>
      </Modal>
    );
  }
  const saved = seat.saved;
  const creating = seat.kind === "gallery";
  const swap = seat.choices.length > 1 || (seat.inPlaceOf && seat.choices.length > 0) ? (
    <div className="hs-swap">
      <span className="ro-step" id="hs-swap-label">Who sits in {entryTitle(seat.entry?.name ?? seat.inPlaceOf ?? name)}'s seat</span>
      <div className="segmented hs-swap-seg" role="radiogroup" aria-labelledby="hs-swap-label">
        {seat.choices.map((c) => (
          <button key={c} type="button" role="radio" aria-checked={c === name} className={c === name ? "on" : undefined} onClick={() => c !== name && onSwap(c)}>@{c}</button>
        ))}
      </div>
    </div>
  ) : null;
  const save = async (v: RunsOn) => {
    setBusy(true);
    setError(null);
    try {
      if (creating && seat.entry) {
        const r = await api.addFromGallery(slug, seat.entry.name);
        await giveGalleryLook(r.teammate.name).catch(() => {});
        if (!sameRuns(v, saved)) await api.saveHuddlePreset(slug, { name: r.teammate.name, provider: v.provider, model: v.model, effort: v.effort }, r.scope);
      } else if (seat.teammate && !sameRuns(v, saved)) {
        const scope = (seat.teammate as HuddlePreset).source === "global" ? "global" : "board";
        await api.saveHuddlePreset(slug, { name: seat.teammate.name, provider: v.provider, model: v.model, effort: v.effort }, scope);
      }
      onSaved();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <RunsOnSheet title={`@${name} runs on`} ais={gallery?.ais ?? null} value={saved} onClose={onClose} onDone={save} busy={busy} error={error}
      head={swap}
      note={creating
        ? `Creates @${name} on this board with this AI. A seat that can't run falls back by itself.`
        : `Changes @${name} on every board it's used on. A seat that can't run falls back by itself.`}
      doneLabel={creating ? `Create @${name}` : `Save to @${name}`}
      secondary={onOpenTeam ? { label: "Open teammate", onClick: onOpenTeam } : undefined}
      remove={remove} />
  );
}
