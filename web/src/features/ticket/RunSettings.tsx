import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, type BrowserPick, type BrowsersState, type Profile, type Ticket } from "../../lib/api";
import { aiEfforts, aiFixed, aiModelLabel, aiModelOptions, AI_NAMES, boardAiEffort, boardAiModel, defaultAiModel, signInStep } from "../../lib/aiModels";
import { PROVIDERS, type ProviderId } from "../../lib/models";
import { providerInfo, ticketProvider, useProviders } from "../../hooks/useProviders";
import { useBotName } from "../avatar/AvatarFace";
import { Select } from "../../components/Select";
import { BrowsersChoice, cleanPicks, ownPicks, picksText, useBrowsers } from "../browsers/BrowsersDialog";
import { Modal } from "../../components/Modal";
import { UsedVersion } from "./ModelWarning";
import { lostTools, switchAsk } from "../usage/handoffText";
import { HandoffConfirm } from "../usage/HandoffConfirm";

const NEXT_RUN = "applies from the next run";

/**
 * Model, effort and ultracode for this ticket's next runs. A chip shows only when the ticket differs from the board's
 * default; otherwise one quiet "Model and effort" button opens them. The dropdowns list "Board default (x)" and every
 * option. Ultracode is a switch next to the effort level, like Claude Code's.
 */
/** "Opus · medium" (the ticket's own or the board's), under "Model and effort" in the ticket's ⋯ menu. */
export function runSettingsText(profile: Profile, ticket: Ticket): string {
  const level = (e: string | null | undefined) => (e === "ultracode" ? "xhigh" : e ?? "");
  const ai = ticketProvider(ticket, profile);
  if (ai !== "claude") {
    return `${AI_NAMES[ai]} · ${ticket.model || boardAiModel(profile, ai) || "Default model"} · ${ticket.effort || boardAiEffort(profile, ai) || "default effort"}`;
  }
  const model = ticket.model || profile.model || "Default model";
  const effort = level(ticket.effort) || level(profile.effort) || "default effort";
  const ultra = ticket.ultracode ?? (ticket.effort === "ultracode" ? true : null) ?? (!!profile.ultracode || profile.effort === "ultracode");
  return `${model} · ${effort}${ultra ? " · ultracode" : ""}`;
}

/** "Model and effort" on a phone: a bottom sheet with one labelled row each (Done closes it). */
export function RunSheet({ profile, ticket, onError, onClose }: { profile: Profile; ticket: Ticket; onError: (msg: string) => void; onClose: () => void }) {
  return (
    <Modal title="Model and effort" onClose={onClose} className="run-sheet" focusDialog
      action={<button className="btn primary run-sheet-done" onClick={onClose}>Done</button>}>
      <p className="run-sheet-sub muted">For this ticket, from its next run.</p>
      {ticket.lastModel && <p className="run-sheet-sub"><UsedVersion model={ticket.lastModel} /></p>}
      <RunSettings profile={profile} ticket={ticket} onError={onError} startOpen rows />
    </Modal>
  );
}

/** startOpen: show every dropdown at once (opened from the ⋯ menu). rows: one labelled row each (the phone sheet). */
export function RunSettings({ profile, ticket, onError, startOpen = false, rows = false }: {
  profile: Profile; ticket: Ticket; onError: (msg: string) => void; startOpen?: boolean; rows?: boolean;
}) {
  const slug = profile.slug;
  const save = (patch: { model?: string | null; effort?: string | null; ultracode?: boolean | null; provider?: ProviderId | null }) =>
    api.updateTicket(slug, ticket.id, patch).catch((e) => onError(`Not saved: ${e.message}`));
  const model = ticket.model ?? "";
  // "ultracode" saved as the effort (the first version): xhigh with ultracode on.
  const level = (e: string | null | undefined) => (e === "ultracode" ? "xhigh" : e ?? "");
  const effort = level(ticket.effort);
  const boardEffort = level(profile.effort) || null;
  const boardUltra = !!profile.ultracode || profile.effort === "ultracode";
  const ultra = ticket.ultracode ?? (ticket.effort === "ultracode" ? true : null);
  const ultraValue = ultra === null ? "" : ultra ? "on" : "off";
  // The AI: the ticket's, its chat's once there is one, else the board's. Model and effort lists follow it.
  const providers = useProviders();
  const ai = ticketProvider(ticket, profile);
  const info = providerInfo(providers, ai);
  const claude = ai === "claude";
  const boardModel = ai === "claude" ? profile.model ?? null : boardAiModel(profile, ai) || defaultAiModel(info);
  const aiBoardEffort = ai === "claude" ? boardEffort : boardAiEffort(profile, ai);
  const word = (m: string) => aiModelLabel(ai, m, info);
  const [open, setOpen] = useState(startOpen);
  const differs = (v: string, board: string | null | undefined) => !!v && v !== (board ?? "");
  // The AI shows once there is another AI on this Mac, or the ticket isn't on Claude.
  const otherAi = !claude || !!providers?.some((p) => p.id !== "claude" && p.installed);
  const showAi = otherAi && (open || !!ticket.provider || !claude);
  const showModel = open || differs(model, profile.model);
  const showEffort = open || differs(effort, aiBoardEffort);
  const showUltra = claude && (open || (ultra !== null && ultra !== boardUltra));
  return (
    <span className={rows ? "run-rows" : "run-settings"}>
      {showAi && <AiChip rows={rows} profile={profile} ticket={ticket} ai={ai} onChange={(v) => save({ provider: v || null, model: null, effort: null })} />}
      {showModel && <RunChip rows={rows} label="Model" value={model} board={boardModel} word={word} onChange={(v) => save({ model: v || null })}
        options={aiModelOptions(ai, info, model).map((o) => o.value)} />}
      {showEffort && <RunChip rows={rows} label="Effort" value={effort} board={aiBoardEffort} onChange={(v) => save({ effort: v || null })}
        options={aiEfforts(ai, info, model || boardModel)} />}
      {showUltra && <RunChip rows={rows} label="Ultracode" short="Helper agents for big tasks" value={ultraValue} board={boardUltra ? "on" : "off"}
        onChange={(v) => save({ ultracode: v === "" ? null : v === "on" })} options={["on", "off"]}
        hint="Claude runs a workflow of helper agents for every big task. More thorough, uses much more of your plan." />}
      {(open || !!ownPicks(ticket)) && <BrowsersChip rows={rows} profile={profile} ticket={ticket} onError={onError} />}
      {!rows && !(showModel && showEffort) && (
        <button className="mini-link run-settings-more" onClick={() => setOpen(true)}
          title={`This ticket uses the board's ${showModel ? "effort" : showEffort ? "model" : "model and effort"}. Change it for this ticket`}>
          {showModel ? "Effort" : showEffort ? "Model" : "Model and effort"}
        </button>
      )}
    </span>
  );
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

/**
 * Which AI works the ticket. Before its first conversation: "Board default (Claude)", then each AI on this Mac (an AI that
 * isn't installed or signed in can't be picked). After it: the chat's AI and the others; picking another first asks
 * (one AI can't carry on another's chat), then the server hands the ticket over to a new chat with a summary.
 */
function AiChip({ rows, profile, ticket, ai, onChange }: { rows?: boolean; profile: Profile; ticket: Ticket; ai: ProviderId; onChange: (v: ProviderId | "") => void }) {
  const providers = useProviders();
  const name = useBotName(ai);
  const boardAi: ProviderId = profile.provider || "claude";
  const boardName = useBotName(boardAi);
  // The AI picked, and what the ticket used that it can't (Chrome, Connections), once GET /handoff answered.
  const [ask, setAsk] = useState<{ to: ProviderId; lost: string | null } | null>(null);
  const pick = (to: ProviderId) => {
    api.handoffInfo(profile.slug, ticket.id).then((i) => lostTools(i), () => null).then((lost) => setAsk({ to, lost }));
  };
  const off = (id: ProviderId) => {
    if (id === "claude") return null;
    const p = providerInfo(providers, id);
    if (!p?.installed) return "Not installed";
    if (p.signedIn !== false) return null;
    const step = signInStep(id);
    return step.command ? `Not signed in: run ${step.command} in Terminal` : `Not signed in: ${step.text[0].toLowerCase()}${step.text.slice(1)}`;
  };
  if (aiFixed(ticket)) {
    const why = "Another AI starts a new chat with a summary; this chat stays";
    const words = ask ? switchAsk(ai, ask.to, ask.lost) : null;
    return (
      <RunRowOrChip rows={rows} label="AI" short={why} title={`AI of this ticket's chat. ${why}.`}>
        <Select ariaLabel="AI for this ticket" value={ai} onChange={(v) => v && v !== ai && pick(v)}
          renderValue={() => rows ? name : <><span className="run-key">AI</span>{name}</>}
          options={PROVIDERS.filter((id) => id === "claude" || id === ai || providerInfo(providers, id)?.installed).map((id) => ({
            value: id, label: AI_NAMES[id], disabled: id !== ai && !!off(id), hint: id === ai ? "This chat" : off(id) ?? undefined,
          }))} />
        {ask && words && (
          <HandoffConfirm title={words.title} body={words.body} warn={words.warn} confirm={words.confirm}
            onCancel={() => setAsk(null)}
            onConfirm={async () => {
              await api.updateTicket(profile.slug, ticket.id, { provider: ask.to });
              setAsk(null);
            }} />
        )}
      </RunRowOrChip>
    );
  }
  const own = ticket.provider ?? "";
  // Every AI the page knows, in the server's order; one not on this Mac shows only when this ticket already picked it.
  const ids: ProviderId[] = PROVIDERS;
  const boardLabel = `Board default (${boardName})`;
  return (
    <RunRowOrChip rows={rows} label="AI" short="Fixed once its first chat starts" title={`${own ? "AI set for this ticket" : "AI: board default"}, ${NEXT_RUN}. Fixed once its first chat starts`}>
      <Select className={own ? "chip-set" : ""} ariaLabel={`AI for this ticket, ${NEXT_RUN}`} value={own} onChange={onChange}
        renderValue={() => rows ? (own ? name : boardLabel) : <><span className="run-key">AI</span>{name}</>}
        options={[
          { value: "" as const, label: boardLabel },
          ...ids.filter((id) => id === "claude" || providerInfo(providers, id)?.installed || own === id).map((id) => ({
            value: id, label: AI_NAMES[id], disabled: !!off(id) && own !== id, hint: off(id) ?? undefined,
          })),
        ]} />
    </RunRowOrChip>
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
  const why = value ? `${label} set for this ticket` : `${label}: board default`;
  const boardLabel = `Board default${board ? ` (${word(board)})` : ""}`;
  return (
    <RunRowOrChip rows={rows} label={label} short={short} title={`${why}, ${NEXT_RUN}${hint ? `. ${hint}` : ""}`}>
      <Select className={value ? "chip-set" : ""} ariaLabel={`${label} for this ticket, ${NEXT_RUN}`} value={value} onChange={onChange}
        renderValue={() => rows ? (value ? word(value) : boardLabel) : shown ? <><span className="run-key">{label}</span>{shown}</> : `Default ${label.toLowerCase()}`}
        options={[
          { value: "", label: boardLabel },
          ...options.map((o) => ({ value: o, label: word(o) })),
        ]} />
    </RunRowOrChip>
  );
}

/**
 * "Browsers: Fatt Interior WhatsApp" for this ticket's runs: opens a window to tick one or more browsers with notes, or
 * to follow the main ticket's (a tool step) or the board's choice. Shown once there is a browser to pick, or the ticket
 * already has its own.
 */
function BrowsersChip({ profile, ticket, onError, rows }: { profile: Profile; ticket: Ticket; onError: (msg: string) => void; rows?: boolean }) {
  const state = useBrowsers();
  const [open, setOpen] = useState(false);
  if (!state) return null;
  const own = ownPicks(ticket);
  const canPick = state.boardBrowsers.length > 0 || state.browsers.some((b) => b.name);
  if (!canPick && !own) return null;
  const above = ticket.browsersAbove?.length ? ticket.browsersAbove : (ticket.chromeAbove ? ownPicks({ chrome: ticket.chromeAbove }) : null);
  const fallback = picksText(above ?? ownPicks(profile), state);
  const defaultLabel = `${above ? "Main ticket's choice" : "Board's choice"}${fallback ? ` (${fallback})` : ""}`;
  const shown = own ? picksText(own, state) : null;
  const value = rows ? (shown ?? defaultLabel) : shown ?? fallback;
  return (
    <RunRowOrChip rows={rows} label="Browsers" title={`${own ? "Browsers set for this ticket" : `Browsers: ${defaultLabel}`}, ${NEXT_RUN}`}>
      <span className={`select${own ? " chip-set" : ""}`}>
        <button type="button" className="select-trigger" aria-haspopup="dialog" aria-label={`Browsers for this ticket, ${NEXT_RUN}`} onClick={() => setOpen(true)}>
          <span className="select-value">{rows ? value : value ? <><span className="run-key">Browsers</span>{value}</> : "Any browser"}</span>
        </button>
      </span>
      {open && createPortal(<TaskBrowsers state={state} own={own} defaultLabel={defaultLabel} onClose={() => setOpen(false)}
        onSave={(browsers) => api.updateTicket(profile.slug, ticket.id, { browsers }).then(() => setOpen(false), (e) => onError(`Not saved: ${e.message}`))} />, document.body)}
    </RunRowOrChip>
  );
}

/** The per-task pick: follow the board's (or main ticket's) choice, or tick this task's own browsers with notes. */
function TaskBrowsers({ state, own, defaultLabel, onSave, onClose }: {
  state: BrowsersState; own: BrowserPick[] | null; defaultLabel: string;
  onSave: (browsers: BrowserPick[] | null) => Promise<void>; onClose: () => void;
}) {
  const [mine, setMine] = useState(!!own);
  const [draft, setDraft] = useState<BrowserPick[]>(own ?? []);
  const [busy, setBusy] = useState(false);
  const done = async () => {
    const next = mine ? cleanPicks(draft) : null;
    if (JSON.stringify(next) === JSON.stringify(own)) return onClose();
    setBusy(true);
    await onSave(next);
    setBusy(false);
  };
  const changed = mine !== !!own || (mine && JSON.stringify(draft) !== JSON.stringify(own ?? []));
  return (
    <Modal title="Browsers for this task" onClose={onClose} guard={changed} className="task-browsers"
      action={<button className="btn primary run-sheet-done" disabled={busy} onClick={() => void done()}>{busy ? "Saving…" : "Done"}</button>}>
      <div className="browsers">
        <p className="muted small browsers-intro">From this task's next run. Add or sign in to browsers in More, Browsers.</p>
        <BrowsersChoice state={state} name="task-browsers" defaultLabel={defaultLabel} ownLabel="Pick for this task"
          mine={mine} onMine={setMine} value={draft} onChange={setDraft} />
      </div>
    </Modal>
  );
}
