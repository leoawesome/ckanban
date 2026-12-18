import { useLayoutEffect, useRef, useState } from "react";
import { type ClaudeSession, type Profile, type Status, type Ticket, type TicketMode } from "../../lib/api";
import { mainHint } from "./newTicketText";
import type { ProviderId } from "../../lib/models";
import { aiEfforts, aiModelLabel, aiModelOptions, boardAiEffort, boardAiModel, defaultAiModel } from "../../lib/aiModels";
import { providerInfo, ticketProvider, useProviders } from "../../hooks/useProviders";
import type { Teammate, Teammates } from "../../lib/api/types/huddle";
import { ChevronDownIcon } from "../../components/icons";
import { clockTime } from "../usage/limitText";
import { WhoStarts } from "./WhoStarts";
import { boardStarter, startLabel, startsFirst } from "./startWords";
import { Select } from "../../components/Select";
import { FeatureChoice, useFeatureChoice } from "./FeatureChoice";
import { DescriptionEditor } from "../ticket/DescriptionEditor";
import { useImagePaste } from "../../lib/imagePaste";
import { autoGrow } from "../../lib/autoGrow";
import { ModeToggle, modeHint } from "../../components/ModeToggle";
import { KeyHint } from "../../components/KeyHint";
import { newTicketKey } from "../../app/keynav";
import { Modal } from "../../components/Modal";
import { SessionPicker, sessionLabel } from "../../components/SessionPicker";
import { MOD } from "../../app/Shortcuts";
import { TagEditor } from "./Tags";
import { usePhone } from "../../hooks/usePhone";
import { FormError } from "../../components/formParts";

function effortLabel(value: string) {
  return value === "xhigh" ? "Extra high" : value.charAt(0).toUpperCase() + value.slice(1);
}

export function NewTicketDialog({ slug, folder, profile, mates, knownTags = [], tickets = [], onAddMate, onSetup, onClose, onCreate }: {
  slug: string;
  /** The board: its model, Main ticket model and effort (and its AI with each other AI's model and effort) are what
   *  "Board default" means here. */
  profile?: Pick<Profile, "model" | "mainModel" | "effort" | "provider" | "codexModel" | "codexEffort" | "geminiModel" | "geminiEffort" | "grokModel" | "grokEffort"> | null;
  folder: string;
  /** Who can start at the desk (null: not known, the board's default does). */
  mates: Teammates | null;
  /** This board's tags (most used first), offered in the Tags field. */
  knownTags?: { name: string; count: number }[];
  /** The board's tickets: a new ticket that shares words with an open feature is offered to it. */
  tickets?: Ticket[];
  /** "Who joins next?" over this form. */
  onAddMate: () => void;
  /** Nobody has been picked yet: setup's first teammate, over this form. */
  onSetup: () => void;
  onClose: () => void;
  onCreate: (input: { title: string; body: string; status: Status; sessionId?: string; mode?: TicketMode; tags?: string[]; partOf?: string; model?: string; effort?: string; teammate?: string }) => Promise<void>;
}) {
  const [mode, setMode] = useState<TicketMode>("interview");
  const [session, setSession] = useState<ClaudeSession | null>(null);
  const [picking, setPicking] = useState(false);
  const [title, setTitle] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Model and effort for this ticket ("" = whoever starts uses their own). Not remembered.
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [more, setMore] = useState(false);
  const providers = useProviders();
  // Who starts: the board's default teammate unless picked here. A linked Claude Code chat goes on with one on Claude.
  const [pickedName, setPickedName] = useState<string | null>(null);
  const canTake = session ? (m: Teammate) => m.runsOn.ai === "claude" : undefined;
  const list = (mates?.teammates ?? []).filter((m) => !canTake || canTake(m));
  const first = startsFirst(list, profile?.provider);
  const picked = list.find((m) => m.name === pickedName) ?? first;
  // Tags live behind the description toolbar's "# Tag": the row shows while the ticket has tags or "+ tag" is open.
  const [tagSignal, setTagSignal] = useState(0);
  const [tagEditing, setTagEditing] = useState(false);
  const tagRow = tags.length > 0 || tagEditing;
  const images = useImagePaste(setBody);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  // A small "Part of X?" chip: the open feature sharing the most words (no AI call). It stays on its own until the user picks.
  const fc = useFeatureChoice(tickets, title, body);
  const partOf = fc.partOf;

  // Start: an interview goes to Planning (questions now), "Just do it" goes to Ready (runs when a slot is free). While
  // nobody can work, the ticket waits in Ready and starts by itself: Planning doesn't wait, it would fail.
  const canStart = !mates || !!picked?.canWork;
  const asks = mode === "interview" && canStart;
  const startStatus: Status = asks ? "planning" : "ready";
  const [mainInfo, setMainInfo] = useState(false);
  const hint = mainHint(partOf, session?.id);
  // Same rule as the server (http.ts): the user's ticket on its own, not part of a feature or a linked chat, is a main
  // ticket, and main tickets run on the board's Main ticket model when it is set.
  const isMain = !partOf && !session;
  const ai: ProviderId = session ? "claude" : picked?.runsOn.ai ?? ticketProvider(null, profile);
  const aiInfo = providerInfo(providers, ai);
  const who = picked ? `@${picked.name}` : "The board";
  // A named teammate’s model wins even when they are the default. The AI’s own model comes after mainModel.
  const namedModel = picked?.aiOf ? null : picked?.runsOn.model;
  const boardModel = namedModel || (isMain && ai === "claude" ? profile?.mainModel : null) || picked?.runsOn.model
    || (ai === "claude" ? profile?.model || null : boardAiModel(profile, ai) || defaultAiModel(aiInfo));
  const boardEffort = picked?.runsOn.effort || (ai === "claude" ? (profile?.effort === "ultracode" ? "xhigh" : profile?.effort) || null
    : boardAiEffort(profile, ai) || aiInfo?.models.find((m) => m.id === (model || boardModel))?.defaultEffort || null);
  const pick = (m: Teammate) => {
    if (m.name === picked?.name) return;
    setPickedName(m.name);
    // Model names differ per AI: another teammate starts at their own.
    setModel("");
    setEffort("");
  };
  // On a phone the description starts at 4 rows and grows to 6 while typing, so Start stays in view.
  const phone = usePhone();
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (phone) autoGrow(el, 6);
    else { el.style.height = ""; el.style.overflowY = ""; }
  }, [body, phone]);

  const submit = async (status: Status) => {
    if (busy || !title.trim() || images.uploading) return;
    setBusy(true);
    try {
      await onCreate({ title: title.trim(), body, status, sessionId: session?.id, mode, ...(tags.length ? { tags } : {}), ...(partOf ? { partOf } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(picked && (pickedName === picked.name || picked !== boardStarter(mates!.teammates, profile?.provider)) ? { teammate: picked.name } : {}) });
    } catch (e: any) {
      setErr(e.message);
      setBusy(false);
    }
  };

  return (
    // Plain Enter in the title does nothing: starting a run should be deliberate (button or ⌘Enter).
    // ⌘S creates in Backlog, ⌘I switches between questions first and just do it, anywhere in the dialog (also on its frame or ×).
    <Modal title="New ticket" className="new-ticket-modal" onClose={onClose} guard={!busy && (!!title.trim() || !!body.trim())}
      onKeys={(e) => {
        const k = newTicketKey(e.nativeEvent);
        if (!k) return;
        e.preventDefault();
        if (k === "start") submit(startStatus);
        else if (k === "create") submit("backlog");
        else if (k === "mode") setMode((m) => (m === "interview" ? "auto" : "interview"));
      }}>
      <form className="form" onSubmit={(e) => e.preventDefault()}>
        {/* Small labels above the fields stay once you type (the placeholders are only examples). */}
        <label className="field-label" htmlFor="new-ticket-title">Title<span className="req" aria-hidden>*</span></label>
        <input id="new-ticket-title" aria-label="Title" aria-required="true" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="What should be done?" />
        <div className="field-label" aria-hidden>Details <span className="muted">(optional)</span></div>
        <DescriptionEditor slug={slug} value={body} setValue={setBody} images={images} inputRef={bodyRef} rows={phone ? 4 : 6}
          ariaLabel="Description" placeholder="Context, what done looks like, links… (optional)"
          above={tagRow && (
            <div className="new-ticket-tags">
              <TagEditor tags={tags} known={knownTags} onChange={setTags} disabled={busy} openSignal={tagSignal} onOpenChange={setTagEditing} />
            </div>
          )}
          tools={
            <button type="button" className={phone ? "desc-editor-tool new-ticket-tag-btn" : "btn small desc-editor-pick new-ticket-tag-btn"}
              aria-expanded={tagRow} title="Add tags" disabled={busy}
              // Keep the "+ tag" input's own blur from closing the row under the tap.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { setTagEditing(true); setTagSignal((n) => n + 1); }}>
              {phone ? <><kbd>#</kbd> Tag</> : "# Tag"}
            </button>
          } />
        <FeatureChoice state={fc} hideNoMatchOnPhone />
        <button type="button" className="link-btn new-ticket-more" aria-expanded={more} onClick={() => setMore((v) => !v)}>{more ? "Fewer options" : "More options"}<ChevronDownIcon size={14} /></button>
        {more && (
          <div className="new-ticket-options">
            {mates && <WhoStarts mates={mates} boardAi={profile?.provider} only={canTake} picked={picked} asks={asks} onPick={pick} onAdd={onAddMate} onSetup={onSetup} />}
            <ModeToggle value={mode} onChange={setMode} keyHint="⌘I" ai={who} />
            <div className="new-ticket-hint">
              <span className="muted small mode-hint">
                {/* The main-ticket hint: a tooltip on desktop, and a tap shows it on a phone (no hover there). The ⓘ stays on
                    the hint's last line. */}
                <span className="mode-hint-text">{canStart ? modeHint(mode, who) : `${who} starts without questions once they can work.`}{hint && <>{"\u00a0"}<button type="button" className="info-tip" title={hint} aria-label="What happens next" aria-expanded={mainInfo}
                  onClick={() => setMainInfo((v) => !v)}>ⓘ</button></>}</span>
              </span>
              {hint && mainInfo && <span className="muted small new-ticket-main-hint">{hint}</span>}
            </div>
            <div className="new-ticket-run-panel">
              <div>
                <span className="field-label">Model</span>
                <Select ariaLabel="Model for this ticket" value={model} onChange={setModel}
                  menuClassName="new-ticket-run-menu"
                  options={[{ value: "", label: boardModel ? aiModelLabel(ai, boardModel, aiInfo) : "Default", hint: "Use default" },
                    ...aiModelOptions(ai, aiInfo, model)]} />
              </div>
              <div>
                <span className="field-label">Effort</span>
                <Select ariaLabel="Effort for this ticket" value={effort} onChange={setEffort} renderValue={option => option?.label ?? effortLabel(effort)}
                  menuClassName="new-ticket-run-menu"
                  options={[{ value: "", label: boardEffort ? effortLabel(boardEffort) : "Default", hint: "Use default" },
                    ...aiEfforts(ai, aiInfo, model || boardModel).map((e) => ({ value: e, label: effortLabel(e) }))]} />
              </div>
            </div>
            <button type="button" className="link-btn new-ticket-reset" disabled={!model && !effort}
              onClick={() => { setModel(""); setEffort(""); }}>
              {picked ? "Use teammate defaults" : "Use board defaults"}
            </button>
            {/* Only with a teammate on Claude: the chat goes on with the same AI. */}
            {!session && mates?.teammates.some((m) => m.runsOn.ai === "claude") && (
              <button type="button" className="link-btn new-ticket-from-chat" onClick={() => setPicking(true)}>Continue a Claude Code chat instead…</button>
            )}
          </div>
        )}
        {session && (
          <div className="session-chip">
            <span className="muted small">Continues the Claude Code chat</span>
            <span className="session-title">{sessionLabel(session)}</span>
            <button type="button" className="link-btn" onClick={() => setSession(null)}>Remove</button>
          </div>
        )}
        <FormError>{err}</FormError>
        {/* One main button and a quiet "Save for later". */}
        <div className="form-actions new-ticket-actions">
          {!title.trim() && !busy && <span className="why-off new-ticket-why">Add a title to start</span>}
          <button type="button" className="btn ghost" disabled={busy || !title.trim() || images.uploading} onClick={() => submit("backlog")} title={`Put it in Backlog; nothing runs until you start it (${MOD}S)`}>Save for later<KeyHint keys="⌘S" /></button>
          <button type="button" className="btn primary icon-label" onClick={() => submit(startStatus)} disabled={busy || !title.trim() || images.uploading}
            title={asks ? `Goes to Planning: ${who} asks the questions now` : canStart ? "Goes to In Progress, or waits its turn if every slot is busy" : "Waits in Ready and starts by itself"}>
            {images.uploading ? "Uploading…" : busy ? "Creating…" : mates && !picked ? "Create, waits for a teammate" : startLabel(picked, (iso) => clockTime(iso))}
            <KeyHint keys="⌘↵" />
          </button>
        </div>
      </form>
      {picking && (
        <SessionPicker slug={slug} folder={folder} onClose={() => setPicking(false)} onPick={(s) => {
          setSession(s);
          if (!title.trim()) setTitle(s.title ?? s.firstPrompt?.slice(0, 80) ?? "");
          setPicking(false);
        }} />
      )}
    </Modal>
  );
}
