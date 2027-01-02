import { useOwnerName } from "../../hooks/botNames";
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, showTicket, type Profile, type Ticket } from "../../lib/api";
import { aiEfforts, aiFixed, aiModelLabel, aiModelOptions, boardAiEffort, boardAiModel, defaultAiModel } from "../../lib/aiModels";
import { claudeDefaultEffort, usedVersion, type ClaudeDefaults, type ProviderId } from "../../lib/models";
import { providerInfo, ticketProvider, useProviders } from "../../hooks/useProviders";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { CheckIcon } from "../../components/icons";
import { Select } from "../../components/Select";
import { allowedText, realPicks } from "../browsers/browserLabels";
import { boardAllowed, BrowserChoiceDialog, ownPicks, picksText, useBrowsers } from "../browsers/BrowserChoice";
import { Modal } from "../../components/Modal";
import { UsedVersion } from "./ModelWarning";
import { useClaudeDefaults } from "../../hooks/useClaudeDefaults";
import { useTeammates } from "../../hooks/useTeammates";
import type { Teammate } from "../../lib/api/types/huddle";
import { sha256Hex } from "./sha256";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { deskWho, losesLine } from "./deskView";
import { useDeskOptions } from "./useDeskOptions";
import { carryOn, handedOver } from "./CarrySheet";
import { toast } from "../../components/toast";
import { canResume, deskLocked } from "./deskLock";
import { sendStatus } from "./startOnce";

const NEXT_RUN = "applies from the next run";
const SAVED_WORKING = "Saved. It counts from the next reply.";

type Draft = { model: string | null; effort: string | null };
const defaults: Draft = { model: null, effort: null };
const level = (e?: string | null) => e === "ultracode" ? "xhigh" : e;

function values(profile: Profile, ticket: Ticket, ai: ProviderId, mate: Teammate | undefined, draft: Draft, providers: ReturnType<typeof useProviders>, claude: ClaudeDefaults | null) {
  const info = providerInfo(providers, ai);
  // Match run_setup and New ticket: the teammate's own model, else the board's for its AI.
  const baseModel = mate?.runsOn.model
    || (ai === "claude" ? profile.model || claude?.model : boardAiModel(profile, ai)) || defaultAiModel(info);
  const model = draft.model || baseModel;
  const efforts = aiEfforts(ai, info, model);
  const inherited = level(mate?.runsOn.effort || (ai === "claude" ? profile.effort : boardAiEffort(profile, ai)));
  const preferred = info?.models.find(m => m.id === model)?.defaultEffort;
  const fallback = preferred && efforts.includes(preferred) ? preferred : inherited ? efforts[0] : null;
  const baseEffort = inherited && efforts.includes(inherited) ? inherited : fallback;
  const effort = level(draft.effort) || baseEffort;
  const word = (id: string) => aiModelLabel(ai, id, info);
  const label = model ? word(model) : mate?.runsOn.modelLabel || "Default model";
  // With no effort anywhere, Claude Code chooses by the model: name its choice instead of "default effort".
  const shownBase = baseEffort || (ai === "claude" ? claudeDefaultEffort(claude, model) : null);
  return { baseModel, shownBase, model, effort, efforts, word, label,
    text: `${label} · ${effort || shownBase || "default effort"}`,
    models: aiModelOptions(ai, info, model) };
}

export function useTicketSettings(profile: Profile, ticket: Ticket) {
  const providers = useProviders();
  const saved = useSavedAvatars();
  const { mates, error: noMates } = useTeammates(profile.slug);
  const ai = ticketProvider(ticket, profile);
  const who = deskWho(ticket, ai);
  const list = mates?.teammates ?? [];
  const current = list.find(m => m.name === who);
  const draft = { model: ticket.model ?? null, effort: level(ticket.effort) ?? null };
  const claude = useClaudeDefaults(profile.slug);
  const effective = values(profile, ticket, ai, current, draft, providers, claude);
  // The last reply's model, only when it isn't the one set for the next reply ("Opus 5.6 (1M)" is Opus 5.6).
  const used = ticket.lastModel && effective.model ? usedVersion(ticket.lastModel)?.label : null;
  const plain = (label: string) => label.replace(/\s*\(?1M\b.*$/i, "").toLowerCase();
  const names = [usedVersion(effective.model)?.label, effective.label].flatMap(l => l ? [plain(l)] : []);
  const usedOther = used && !names.includes(plain(used)) && !names.includes(plain(aiModelLabel(ai, ticket.lastModel!, providerInfo(providers, ai)))) ? ticket.lastModel! : null;
  // Until the teammates are in, the text may still name the board's model instead of the teammate's own.
  return { claude, providers, saved, list, ai, who, draft, effective, usedOther, known: !!mates || !!noMates };
}

export type Settings = ReturnType<typeof useTicketSettings>;

type SwitchProps = {
  profile: Profile; ticket: Ticket; settings: Settings;
  locked: boolean; pausing: boolean; onPause?: () => Promise<string | undefined>;
  /** The ticket's own Start work (moves it to Ready): "Hand over and start work" in Planning. */
  onStartWork?: () => unknown;
  onClose: () => void;
};

// Carry and resume accept no opening revision. Refresh immediately before either
// action. The server still owns the final run and availability checks.
function sameDesk(a: Ticket, b: Ticket, profile: Profile) {
  return sameSettings(a, b, profile) && a.updatedAt === b.updatedAt && a.sessionId === b.sessionId
    && a.status === b.status && a.outcome === b.outcome;
}

function sameSettings(a: Ticket, b: Ticket, profile: Profile) {
  const ai = ticketProvider(a, profile), or = (v: unknown) => v ?? null;
  return ai === ticketProvider(b, profile) && deskWho(a, ai) === deskWho(b, ai)
    && or(a.model) === or(b.model) && or(a.effort) === or(b.effort) && or(a.ultracode) === or(b.ultracode);
}

/** The ticket's teammate, model and effort. Model and effort save at any time; another teammate waits until the work
 *  stops, since they start from a summary of it. */
export function RunSheet({ profile, ticket, settings, locked: held, pausing, onPause, onClose, onStartWork }: SwitchProps) {
  const botName = useOwnerName();
  const { claude, providers, saved, list } = settings;
  const { options, error } = useDeskOptions(profile.slug, ticket, true);
  // Live ticket updates must not advance the revision behind an open draft.
  const [opening] = useState(ticket);
  const [opened] = useState(() => ({
    who: settings.who, ai: settings.ai,
    model: ticket.model ?? null, effort: ticket.effort ?? null, ultracode: ticket.ultracode ?? null,
  }));
  // A run writes its ticket all the time, so the revision follows it until the work ends. The settings stay as opened.
  const [seen, setSeen] = useState(ticket);
  if (seen !== ticket && (deskLocked(seen) || deskLocked(ticket))) setSeen(ticket);
  const expected = () => ({
    ...opened, updatedAt: seen.updatedAt,
    sessionRevision: seen.sessionId == null ? null : sha256Hex(new TextEncoder().encode(seen.sessionId)),
  });
  const [who, pick] = useState(settings.who);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({ [who]: settings.draft });
  const [busy, setBusy] = useState<"save" | "start" | null>(null);
  const [savedOnly, setSavedOnly] = useState(false);
  const [failure, setFailure] = useState("");
  const choices = new Map(list.map(m => [m.name, m.runsOn.ai]));
  if (choices.has(settings.who)) choices.set(settings.who, settings.ai);
  const ai = choices.get(who) ?? settings.ai;
  const mate = list.find(m => m.name === who);
  const option = options?.options.find(o => o.who === who);
  const draft = Object.hasOwn(drafts, who) ? drafts[who] : defaults;
  const edit = (next: Draft) => { setFailure(""); setDrafts({ ...drafts, [who]: next }); };
  const v = values(profile, ticket, ai, mate, draft, providers, claude);
  const changed = who !== settings.who;
  const info = providerInfo(providers, ai);
  const unavailable = changed && (mate?.canWork === false || option?.canWork === false || info?.signedIn === false || info?.installed === false);
  // Work in progress holds the teammate only: model and effort count from the next reply.
  const locked = held || deskLocked(ticket) || !!options?.running;
  const disabled = !!busy || savedOnly || unavailable || !choices.has(who) || (changed && (locked || !options || !!error));
  // Saving a new teammate at a usage limit leaves a stopped ticket. Other idle
  // chats can only start via carry, which takes no model or effort overrides.
  // Planning with a chat: hand over only. The new teammate waits with the plan's summary for Start work.
  const handOver = ticket.status === "planning" && changed && aiFixed(ticket);
  const resume = !handOver && (canResume(ticket) || (changed && (ticket.outcome === "limit" || !!ticket.waitsForAi)));
  const carry = !handOver && !resume && changed && aiFixed(ticket) && !draft.model && !draft.effort;
  const start = !locked && ticket.status !== "done" && (resume || carry);
  const stale = !sameSettings(opening, ticket, profile) || (!deskLocked(ticket) && !sameDesk(seen, ticket, profile));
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
    if (now && !handOver ? startDisabled : disabled) return;
    setBusy(now ? "start" : "save");
    setFailure("");
    let applied = false;
    try {
      if (now && carry) {
        await carryOn(profile.slug, await refresh(seen), who);
      } else if (handOver) {
        // Saved like Save for later (start = false on the server); starting is the ticket's own Start work.
        showTicket(profile.slug, await api.deskSettings(profile.slug, ticket.id, { who, ...draft, expected: expected() }));
        applied = true;
        if (now) await (onStartWork ? onStartWork() : sendStatus(profile.slug, ticket, "ready"));
        else toast(handedOver(botName(who)));
      } else {
        const next = await api.deskSettings(profile.slug, ticket.id, { who, ...draft, expected: expected() });
        showTicket(profile.slug, next);
        if (!now && next.running) toast(SAVED_WORKING);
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
      setFailure((applied ? handOver ? "Handed over. Couldn’t start work. " : "Settings saved. Couldn’t resume. " : "") + (e as Error).message);
      setBusy(null);
    }
  }
  return createPortal(<Modal title="Switch teammate" focusDialog onClose={() => { if (!busy) onClose(); }} className="run-sheet">
    <p className="run-sheet-sub muted">Changes apply only to this ticket.{ticket.running && " They count from the next reply."}</p>
    <div className="run-rows">
      <strong>Teammate</strong>
      <div className="ticket-mates">
        {[...choices].map(([name, id]) => <button key={name} type="button" aria-pressed={who === name} disabled={!!busy || savedOnly || (locked && name !== settings.who)}
          onClick={() => { setFailure(""); pick(name); }}>
          <DeskFace mate={deskMate(name, { ai: id, saved })} size={40} ai={false} still />
          <span>@{botName(name)}</span>
          {name === settings.who && <small>Current</small>}
          {who === name && <CheckIcon size={16} aria-hidden />}
        </button>)}
      </div>
      {locked && !savedOnly && (onPause
        ? <button className="btn ghost" disabled={pausing || !!busy} onClick={async () => setFailure(await onPause() || "")}>{pausing ? "Pausing…" : "Pause to switch teammate"}</button>
        : <p className="muted">Another teammate can take over once this work ends.</p>)}
      {!busy && !savedOnly && <>
        <div className="ticket-fields">
        <RunChip rows label="Model" value={draft.model || ""} board={v.baseModel} word={v.word} options={v.models}
          onChange={m => {
            const model = m || null;
            const efforts = aiEfforts(ai, info, model || v.baseModel);
            edit({ model, effort: draft.effort && efforts.includes(draft.effort) ? draft.effort : null });
          }} />
        <RunChip rows label="Effort" value={draft.effort || ""} board={v.shownBase} options={v.efforts}
          onChange={e => edit({ ...draft, effort: e || null })} />
        </div>
        <button className="btn ghost" disabled={!draft.model && !draft.effort} onClick={() => edit(defaults)}>Use defaults</button>
      </>}
      {handOver ? <p>@{botName(who)} gets a new chat that starts with the plan. The planning chat with @{botName(settings.who)} stays on the ticket. Nothing starts until you press Start work.</p>
        : changed && aiFixed(ticket) && <p>The earlier chat stays available. @{botName(who)} gets the saved plan and a summary.</p>}
      {option?.loses.length ? <p className="dk-warn">{losesLine(option, botName)}</p> : null}
      {unavailable && <p role="alert">{mate?.why || option?.why || "This AI is unavailable."}</p>}
      {(failure || error || (locked && changed) || (!busy && stale)) && <p role="alert">{failure || error || (locked ? "The work started again. Another teammate can take over once it ends." : "The ticket changed. Reopen Switch to refresh.")}</p>}
      {!savedOnly && !handOver && !locked && <p className="muted">{canResume(ticket) ? "Save for later keeps work paused." : "Save for later won’t start work."}</p>}
      {!locked && !handOver && !resume && changed && aiFixed(ticket) && !carry && ticket.status !== "done" &&
        <p>To switch and start now, use the defaults. You can save custom settings for the next run.</p>}
      {ticket.lastModel && <UsedVersion model={ticket.lastModel} />}
      {!savedOnly && handOver && <div className="ticket-save">
        <button className="btn" disabled={disabled} onClick={() => save(true)}>{busy === "start" ? "Starting…" : "Hand over and start work"}</button>
        <button className="btn primary" disabled={disabled} onClick={() => save(false)}>{busy === "save" ? "Handing over…" : `Hand over to @${botName(who)}`}</button>
      </div>}
      {!savedOnly && !handOver && <div className="ticket-save">
        <button className={start ? "btn" : "btn primary"} disabled={disabled} onClick={() => save(false)}>{busy === "save" ? "Saving…" : locked ? "Save" : "Save for later"}</button>
        {start && <button className="btn primary" disabled={startDisabled} onClick={() => save(true)}>
          {busy === "start" ? "Starting…" : changed ? `Switch and start with @${botName(who)}` : `Resume with @${botName(who)}`}
        </button>}
      </div>}
      <button className="btn ghost" disabled={!!busy} onClick={onClose}>Cancel</button>
    </div>
  </Modal>, document.body);
}
/** A chip, or in `rows` a labelled row whose value always reads in full ("Default (Opus 5.6)"). */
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
  /** `older`: folded behind "Older models". */
  options: (string | { value: string; older?: boolean })[];
  onChange: (v: string) => void;
  /** What the setting does, in the chip's tooltip. */
  hint?: string;
  /** An option as people read it (a Codex model's label). */
  word?: (o: string) => string;
}) {
  const shown = (value || board) && word(value || board!);
  const why = value ? `${label} set for this ticket` : `${label} follows the default`;
  const boardLabel = `Default${board ? ` (${word(board)})` : ""}`;
  return (
    <RunRowOrChip rows={rows} label={label} short={short} title={`${why}, ${NEXT_RUN}${hint ? `. ${hint}` : ""}`}>
      <Select menuClassName="ticket-options" className={value ? "chip-set" : ""} ariaLabel={`${label} for this ticket, ${NEXT_RUN}`} value={value} onChange={onChange}
        renderValue={() => rows ? (value ? word(value) : board ? word(board) : boardLabel) : shown ? <><span className="run-key">{label}</span>{shown}</> : `Default ${label.toLowerCase()}`}
        options={[
          { value: "", label: boardLabel },
          ...options.map((o) => typeof o === "string" ? { value: o } : o).map(({ value, older }) => ({ value, label: word(value), older })),
        ]} />
    </RunRowOrChip>
  );
}

/** The ticket's own Browsers pick (set by a schedule or an AI), shown under the actions while set. Keep its dialog mounted. */
export function useRunChoices(profile: Profile, ticket: Ticket, onError: (s: string) => void) {
  const state = useBrowsers();
  const [open, setOpen] = useState<"browser" | null>(null);
  useEffect(() => setOpen(null), [ticket.id]);
  const choices: RunChoice[] = [];
  const close = () => setOpen(null);
  let dialog: ReactNode = null;
  // Ultracode is the board's setting only (board settings); a ticket's saved choice is ignored by runs.
  const own = realPicks(ownPicks(ticket)).length ? ownPicks(ticket) : null;
  if (state && (state.boardBrowsers.length || own)) {
    const above = realPicks(ticket.browsersAbove?.length ? ticket.browsersAbove : (ticket.chromeAbove ? ownPicks({ chrome: ticket.chromeAbove }) : null));
    const aboveText = above.length ? picksText(above, state) : allowedText(state, ownPicks(profile), "inline");
    const follow = `${above.length ? "Main ticket's choice" : "Board's choice"} (${aboveText})`;
    const shown = own ? picksText(realPicks(own), state) : null;
    choices.unshift({ label: "Browsers", value: shown ?? follow, explicit: !!own, show: () => setOpen("browser") });
    if (open === "browser") dialog = <BrowserChoiceDialog title="Browsers for this ticket" intro={`Only browsers this board can use are listed. From this ticket's next ${ticket.running ? "reply" : "run"}.`}
          state={state} value={own} follow={follow} allowed={boardAllowed(state, ownPicks(profile))} onClose={close}
      onSave={(browsers) => api.updateTicket(profile.slug, ticket.id, { browsers }).then((next) => { if (next.running) toast(SAVED_WORKING); close(); })} />;
  }
  return { choices, dialog: dialog ? createPortal(dialog, document.body) : null };
}

export interface RunChoice {
  label: string;
  value: string;
  explicit: boolean;
  show: () => void;
}
