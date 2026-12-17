import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, showTicket, type Profile, type Ticket } from "../../lib/api";
import { aiEfforts, aiFixed, aiModelLabel, aiModelOptions, boardAiEffort, boardAiModel, defaultAiModel } from "../../lib/aiModels";
import type { ProviderId } from "../../lib/models";
import { providerInfo, ticketProvider, useProviders } from "../../hooks/useProviders";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { CheckIcon } from "../../components/icons";
import { Select } from "../../components/Select";
import { allowedText, boardAllowed, BrowserChoiceDialog, ownPicks, picksText, realPicks, useBrowsers } from "../browsers/BrowserChoice";
import { Modal } from "../../components/Modal";
import { UsedVersion } from "./ModelWarning";
import { useTeammates } from "../../hooks/useTeammates";
import type { Teammate } from "../../lib/api/types/huddle";
import { sha256Hex } from "../looks/sha256";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { deskWho, losesLine } from "./deskView";
import { useDeskOptions } from "./useDeskOptions";
import { carryOn } from "./CarrySheet";
import { canResume, deskLocked } from "./deskLock";

const NEXT_RUN = "applies from the next run";

type Draft = { model: string | null; effort: string | null };
const defaults: Draft = { model: null, effort: null };
const level = (e?: string | null) => e === "ultracode" ? "xhigh" : e;

function values(profile: Profile, ticket: Ticket, ai: ProviderId, mate: Teammate | undefined, draft: Draft, providers: ReturnType<typeof useProviders>) {
  const info = providerInfo(providers, ai);
  // Match run_setup and New ticket. A named teammate brings their model even on a main ticket.
  const namedModel = mate?.aiOf ? null : mate?.runsOn.model;
  const mainModel = ticket.main && ai === "claude" ? profile.mainModel : null;
  const baseModel = namedModel || mainModel || mate?.runsOn.model
    || (ai === "claude" ? profile.model : boardAiModel(profile, ai)) || defaultAiModel(info);
  const model = draft.model || baseModel;
  const efforts = aiEfforts(ai, info, model);
  const inherited = level(mate?.runsOn.effort || (ai === "claude" ? profile.effort : boardAiEffort(profile, ai)));
  const preferred = info?.models.find(m => m.id === model)?.defaultEffort;
  const fallback = preferred && efforts.includes(preferred) ? preferred : inherited ? efforts[0] : null;
  const baseEffort = inherited && efforts.includes(inherited) ? inherited : fallback;
  const effort = level(draft.effort) || baseEffort;
  const word = (id: string) => aiModelLabel(ai, id, info);
  const label = model ? word(model) : mate?.runsOn.modelLabel || "Default model";
  return { baseModel, baseEffort, model, effort, efforts, word, label, text: `${label} · ${effort || "default effort"}`,
    models: aiModelOptions(ai, info, model).map(m => m.value) };
}

export function useTicketSettings(profile: Profile, ticket: Ticket) {
  const providers = useProviders();
  const saved = useSavedAvatars();
  const { mates } = useTeammates(profile.slug);
  const ai = ticketProvider(ticket, profile);
  const who = deskWho(ticket, ai);
  const list = mates?.teammates ?? [];
  const current = list.find(m => m.name === who);
  const draft = { model: ticket.model ?? null, effort: level(ticket.effort) ?? null };
  const effective = values(profile, ticket, ai, current, draft, providers);
  return { providers, saved, list, ai, who, draft, effective };
}

export type Settings = ReturnType<typeof useTicketSettings>;

type SwitchProps = {
  profile: Profile; ticket: Ticket; settings: Settings;
  locked: boolean; pausing: boolean; onPause?: () => Promise<string | undefined>;
  onBack: () => void; onClose: () => void;
};

export function RunSheet(props: SwitchProps) {
  const { locked, pausing, settings, onBack, onClose, onPause } = props;
  const [error, setError] = useState("");
  if (!locked) return <Picker {...props} />;
  return createPortal(<Modal title="Switch teammate" focusDialog onClose={onClose} className="run-sheet">
    <div className="run-rows">
      <div className="dk-here">
        <DeskFace mate={deskMate(settings.who, settings)} size={48} />
        <div><b>@{settings.who}</b><span className="muted">{settings.effective.text}</span></div>
      </div>
      <p role="status">{pausing ? "Waiting for work to pause…" : onPause
        ? "Pause this run before changing the teammate, model or effort."
        : "Wait for this ticket to stop before changing the teammate, model or effort."}</p>
      {error && <p role="alert">{error}</p>}
      <div className="ticket-save">
        <button className="btn" onClick={onBack}>Back</button>
        {onPause && <button className="btn primary" disabled={pausing} onClick={async () => setError(await onPause() || "")}>Pause and choose</button>}
      </div>
    </div>
  </Modal>, document.body);
}

// Carry and resume accept no opening revision. Refresh immediately before either
// action. The server still owns the final run and availability checks.
function sameDesk(a: Ticket, b: Ticket, profile: Profile) {
  const ai = ticketProvider(a, profile);
  return a.updatedAt === b.updatedAt && a.sessionId === b.sessionId && ai === ticketProvider(b, profile)
    && deskWho(a, ai) === deskWho(b, ai) && a.status === b.status && a.outcome === b.outcome
    && a.model === b.model && a.effort === b.effort && a.ultracode === b.ultracode;
}

function Picker({ profile, ticket, settings, onBack, onClose }: SwitchProps) {
  const { providers, saved, list } = settings;
  const { options, error } = useDeskOptions(profile.slug, ticket, true);
  // Live ticket updates must not advance the revision behind an open draft.
  const [opening] = useState(ticket);
  const [expected] = useState(() => ({
    updatedAt: ticket.updatedAt, who: settings.who, ai: settings.ai,
    sessionRevision: ticket.sessionId == null ? null : sha256Hex(new TextEncoder().encode(ticket.sessionId)),
    model: ticket.model ?? null, effort: ticket.effort ?? null, ultracode: ticket.ultracode ?? null,
  }));
  const [who, pick] = useState(settings.who);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({ [who]: settings.draft });
  const [busy, setBusy] = useState<"save" | "start" | null>(null);
  const [savedOnly, setSavedOnly] = useState(false);
  const [failure, setFailure] = useState("");
  const choices = new Map(list.map(m => [m.name, m.runsOn.ai]));
  for (const p of providers ?? []) if (p.installed && !list.some(m => m.aiOf === p.id)) choices.set(p.id, p.id);
  for (const o of options?.options ?? []) if (o.ai && !choices.has(o.who)) choices.set(o.who, o.ai);
  choices.set(settings.who, settings.ai);
  const ai = choices.get(who) ?? settings.ai;
  const mate = list.find(m => m.name === who);
  const option = options?.options.find(o => o.who === who);
  const draft = Object.hasOwn(drafts, who) ? drafts[who] : defaults;
  const edit = (next: Draft) => { setFailure(""); setDrafts({ ...drafts, [who]: next }); };
  const v = values(profile, ticket, ai, mate, draft, providers);
  const changed = who !== settings.who;
  const info = providerInfo(providers, ai);
  const unavailable = changed && (mate?.canWork === false || option?.canWork === false || info?.signedIn === false || info?.installed === false);
  const locked = deskLocked(ticket) || options?.running;
  const disabled = !!busy || savedOnly || locked || unavailable || !choices.has(who) || (changed && (!options || !!error));
  // Saving a new teammate at a usage limit leaves a stopped ticket. Other idle
  // chats can only start via carry, which takes no model or effort overrides.
  const resume = canResume(ticket) || (changed && (ticket.outcome === "limit" || !!ticket.waitsForAi));
  const carry = !resume && changed && aiFixed(ticket) && !draft.model && !draft.effort;
  const start = ticket.status !== "done" && (resume || carry);
  const stale = !sameDesk(opening, ticket, profile);
  const refresh = async (base: Ticket) => {
    const latest = await api.ticket(profile.slug, base.id);
    if (deskLocked(latest) || !sameDesk(base, latest, profile)) {
      throw new Error("The ticket changed. Reopen Switch to refresh.");
    }
    return latest;
  };
  const startDisabled = disabled || stale || !options || !!error || (changed && !option?.canWork)
    || mate?.canWork === false || info?.signedIn === false || info?.installed === false;
  async function save(now: boolean) {
    if (now ? startDisabled : disabled) return;
    setBusy(now ? "start" : "save");
    setFailure("");
    let applied = false;
    try {
      if (now && carry) {
        await carryOn(profile.slug, await refresh(opening), who);
      } else {
        const next = await api.deskSettings(profile.slug, ticket.id, { who, ...draft, expected });
        showTicket(profile.slug, next);
        if (now) {
          applied = true;
          if (!canResume(await refresh(next)) || deskWho(next, ticketProvider(next, profile)) !== who) {
            throw new Error("The desk changed. Check the ticket before resuming.");
          }
          showTicket(profile.slug, await api.deskResume(profile.slug, ticket.id));
        }
      }
      onClose();
    } catch (e) {
      setSavedOnly(applied);
      setFailure((applied ? "Settings saved. Couldn’t resume. " : "") + (e as Error).message);
      setBusy(null);
    }
  }
  return createPortal(<Modal title="Switch teammate" focusDialog onClose={() => { if (!busy) onClose(); }} className="run-sheet">
    <p className="run-sheet-sub muted">Changes apply only to this ticket.</p>
    <div className="run-rows">
      <strong>Teammate</strong>
      <div className="ticket-mates">
        {[...choices].map(([name, id]) => <button key={name} type="button" aria-pressed={who === name} disabled={!!busy || savedOnly || locked}
          onClick={() => { setFailure(""); pick(name); }}>
          <DeskFace mate={deskMate(name, { ai: id, saved })} size={40} ai={false} still />
          <span>@{name}</span>
          {name === settings.who && <small>Current</small>}
          {who === name && <CheckIcon size={16} aria-hidden />}
        </button>)}
      </div>
      {!locked && !busy && !savedOnly && <>
        <div className="ticket-fields">
        <RunChip rows label="Model" value={draft.model || ""} board={v.baseModel} word={v.word} options={v.models}
          onChange={m => {
            const model = m || null;
            const efforts = aiEfforts(ai, info, model || v.baseModel);
            edit({ model, effort: draft.effort && efforts.includes(draft.effort) ? draft.effort : null });
          }} />
        <RunChip rows label="Effort" value={draft.effort || ""} board={v.baseEffort ?? null} options={v.efforts}
          onChange={e => edit({ ...draft, effort: e || null })} />
        </div>
        <button className="btn ghost" disabled={!draft.model && !draft.effort} onClick={() => edit(defaults)}>Use teammate defaults</button>
      </>}
      {changed && aiFixed(ticket) && <p>The earlier chat stays available. @{who} gets the saved plan and a summary.</p>}
      {option?.loses.length ? <p className="dk-warn">{losesLine(option)}</p> : null}
      {unavailable && <p role="alert">{mate?.why || option?.why || "This AI is unavailable."}</p>}
      {(failure || error || locked || (!busy && stale)) && <p role="alert">{failure || error || (locked ? "Pause before changing settings." : "The ticket changed. Reopen Switch to refresh.")}</p>}
      {!savedOnly && <p className="muted">{canResume(ticket) ? "Save for later keeps work paused." : "Save for later won’t start work."}</p>}
      {!resume && changed && aiFixed(ticket) && !carry && ticket.status !== "done" &&
        <p>To switch and start now, use teammate defaults. You can save custom settings for the next run.</p>}
      {ticket.lastModel && <UsedVersion model={ticket.lastModel} />}
      {!savedOnly && <div className="ticket-save">
        <button className={start ? "btn" : "btn primary"} disabled={disabled} onClick={() => save(false)}>{busy === "save" ? "Saving…" : "Save for later"}</button>
        {start && <button className="btn primary" disabled={startDisabled} onClick={() => save(true)}>
          {busy === "start" ? "Starting…" : changed ? `Switch and start with @${who}` : `Resume with @${who}`}
        </button>}
      </div>}
      <button className="btn ghost" disabled={!!busy} onClick={onBack}>Back to desk</button>
    </div>
  </Modal>, document.body);
}
/** A chip, or in `rows` a labelled row whose value always reads in full ("Board default (Opus)"). */
function RunRowOrChip({ rows, label, short, title, children }: { rows?: boolean; label: string; short?: string; title: string; children: ReactNode }) {
  if (!rows) return <span className="run-chip" title={title}>{children}</span>;
  return (
    <div className="run-row">
      <span className="run-row-label">{label}{short && <small>{short}</small>}</span>
      {children}
    </div>
  );
}

function RunChip({ label, value, board, options, onChange, hint, short, rows, word = (o) => o }: {
  label: string;
  /** One-line hint under the label in `rows`. */
  short?: string;
  rows?: boolean;
  /** Set for this ticket, or "" for the board's default. */
  value: string;
  board: string | null;
  options: string[];
  onChange: (v: string) => void;
  /** What the setting does, in the chip's tooltip. */
  hint?: string;
  /** An option as people read it (a Codex model's label). */
  word?: (o: string) => string;
}) {
  const shown = (value || board) && word(value || board!);
  const why = value ? `${label} set for this ticket` : `${label} follows the ${label === "Ultracode" ? "board" : "teammate"} default`;
  const boardLabel = `${label === "Ultracode" ? "Board" : "Teammate"} default${board ? ` (${word(board)})` : ""}`;
  return (
    <RunRowOrChip rows={rows} label={label} short={short} title={`${why}, ${NEXT_RUN}${hint ? `. ${hint}` : ""}`}>
      <Select menuClassName="ticket-options" className={value ? "chip-set" : ""} ariaLabel={`${label} for this ticket, ${NEXT_RUN}`} value={value} onChange={onChange}
        renderValue={() => rows ? (value ? word(value) : board && label !== "Ultracode" ? word(board) : boardLabel) : shown ? <><span className="run-key">{label}</span>{shown}</> : `Default ${label.toLowerCase()}`}
        options={[
          { value: "", label: boardLabel },
          ...options.map((o) => ({ value: o, label: word(o) })),
        ]} />
    </RunRowOrChip>
  );
}

/**
 * "Browsers: Fatt Interior" for this ticket's runs: opens a window to follow the main ticket's (a tool step) or the
 * board's choice, or to pick only some of the browsers the board can use. Shown once there is a browser to pick, or
 * the ticket already has its own.
 */
function BrowsersChip({ profile, ticket, rows }: { profile: Profile; ticket: Ticket; rows?: boolean }) {
  const state = useBrowsers();
  const [open, setOpen] = useState(false);
  if (!state) return null;
  const own = realPicks(ownPicks(ticket)).length ? ownPicks(ticket) : null;
  if (!state.boardBrowsers.length && !own) return null;
  const above = realPicks(ticket.browsersAbove?.length ? ticket.browsersAbove : (ticket.chromeAbove ? ownPicks({ chrome: ticket.chromeAbove }) : null));
  const aboveText = above.length ? picksText(above, state) : allowedText(state, ownPicks(profile));
  const follow = `${above.length ? "Main ticket's choice" : "Board's choice"} (${aboveText})`;
  const shown = own ? picksText(realPicks(own), state) : null;
  const value = shown ?? aboveText;
  return (
    <RunRowOrChip rows={rows} label="Browsers" title={`${own ? "Browsers set for this ticket" : `Browsers: ${follow}`}, ${NEXT_RUN}`}>
      <span className={`select${own ? " chip-set" : ""}`}>
        <button type="button" className="select-trigger" aria-haspopup="dialog" aria-label={`Browsers for this ticket, ${NEXT_RUN}`} onClick={() => setOpen(true)}>
          <span className="select-value">{rows ? value : <><span className="run-key">Browsers</span>{value}</>}</span>
        </button>
      </span>
      {open && createPortal(<BrowserChoiceDialog title="Browsers for this ticket" intro="Only browsers this board can use are listed. From this ticket's next run."
        state={state} value={own} follow={follow} allowed={boardAllowed(state, ownPicks(profile))} onClose={() => setOpen(false)}
        onSave={(browsers) => api.updateTicket(profile.slug, ticket.id, { browsers }).then(() => setOpen(false))} />, document.body)}
    </RunRowOrChip>
  );
}

// Existing independent settings save immediately, outside the staged teammate dialog.
export function OtherRunSettings({ profile, ticket, onError }: { profile: Profile; ticket: Ticket; onError: (s: string) => void }) {
  if (deskLocked(ticket)) return null;
  const ultra = ticket.ultracode ?? (ticket.effort === "ultracode" ? true : null);
  return <>
    {ticketProvider(ticket, profile) === "claude" && <RunChip rows label="Ultracode" short="Extra agents for big tasks"
      value={ultra === null ? "" : ultra ? "on" : "off"} board={profile.ultracode || profile.effort === "ultracode" ? "on" : "off"}
      options={["on", "off"]} onChange={v => api.updateTicket(profile.slug, ticket.id, { ultracode: v === "" ? null : v === "on" }).catch(e => onError(e.message))} />}
    <BrowsersChip rows profile={profile} ticket={ticket} />
  </>;
}
