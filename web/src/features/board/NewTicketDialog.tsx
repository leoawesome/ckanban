import { useDraftSave } from "../../hooks/useDraftSave";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { type Profile, type Status, type TicketMode } from "../../lib/api";
import { claudeDefaultEffort, type ProviderId } from "../../lib/models";
import { aiEfforts, aiModelLabel, aiModelOptions, boardAiEffort, boardAiModel, defaultAiModel } from "../../lib/aiModels";
import { useClaudeDefaults } from "../../hooks/useClaudeDefaults";
import { providerInfo, ticketProvider, useProviders } from "../../hooks/useProviders";
import type { Teammate, Teammates } from "../../lib/api/types/huddle";
import { SlidersIcon } from "../../components/icons";
import { clockTime } from "../usage/limitText";
import { WhoStarts } from "./WhoStarts";
import { boardStarter, startLabel, startsFirst, readsThen } from "./startWords";
import { Select } from "../../components/Select";
import { DescriptionEditor } from "../ticket/DescriptionEditor";
import { useImagePaste } from "../../lib/imagePaste";
import { keepDraft, keptDraft, type SharedFiles } from "./shareIn";
import { useSettled } from "./useShareIn";
import { linkBody, linkOnly, picturesOnly, ticketBody, ownWords } from "./newTicketText";
import { autoGrow } from "../../lib/autoGrow";
import { ModeToggle } from "../../components/ModeToggle";
import { KeyHint } from "../../components/KeyHint";
import { newTicketKey } from "../../app/keynav";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Modal } from "../../components/Modal";
import { MOD } from "../../app/Shortcuts";
import { uploadTokens } from "../../lib/attachText";
import { FormError } from "../../components/formParts";

function effortLabel(value: string) {
  return value === "xhigh" ? "Extra high" : value.charAt(0).toUpperCase() + value.slice(1);
}

export function NewTicketDialog({ initial, shared, slug, profile, mates, onAddMate, onSetup, onClose, onCreate }: {
  initial?: { title: string; body: string; teammate?: string; files?: string };
  /** Filled in from another app's Share (shareIn.ts): what to attach, and the form says where it came from. */
  shared?: SharedFiles;
  slug: string;
  /** The board: its model, Main ticket model and effort (and its AI with each other AI's model and effort) are what
   *  "Board default" means here. */
  profile?: Pick<Profile, "name" | "model" | "effort" | "provider" | "codexModel" | "codexEffort" | "geminiModel" | "geminiEffort" | "grokModel" | "grokEffort"> | null;
  /** Who can start at the desk (null: not known, the board's default does). */
  mates: Teammates | null;
  /** "Who joins next?" over this form. */
  onAddMate: () => void;
  /** Nobody has been picked yet: setup's first teammate, over this form. */
  onSetup: () => void;
  onClose: () => void;
  onCreate: (input: { title: string; body: string; status: Status; mode?: TicketMode; model?: string; effort?: string; teammate?: string; fromLink?: string; fromPicture?: true }, signal: AbortSignal) => Promise<void>;
}) {
  const [mode, setMode] = useState<TicketMode>("interview");
  // What a New ticket on this board was cut off with (a reload), unless this one comes filled in.
  const [kept, setKept] = useState(() => (initial || shared ? null : keptDraft(slug)));
  const start = initial ?? kept;
  const [subject, setSubject] = useState(start?.title ?? "");
  const titleRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const [note, setNote] = useState(start?.body ?? "");
  const [files, setFiles] = useState(start?.files ?? "");
  const images = useImagePaste(setNote, setFiles);
  const body = ticketBody(note, files);
  const added = useRef(false);
  useEffect(() => {
    if (!shared || added.current || !noteRef.current) return;
    added.current = true;
    if (shared.pictures.length || shared.left.length) images.pick(noteRef.current, shared.pictures, shared.left);
  }, []);
  const outside = !!shared || !!kept?.outside;
  const settled = useSettled(outside);
  const { busy, error, save, clearError } = useDraftSave(noteRef, "The ticket may exist. Check the board before trying again.");
  // Sharing from another app opens the board anew, in place of this window, and a reload ends it: what is typed here is
  // offered back then.
  const typed = useRef<Parameters<typeof keepDraft>[0]>(() => null);
  typed.current = () => (busy ? null : { profile: slug, title: subject, body: note, files, outside });
  useEffect(() => keepDraft(() => typed.current(), kept), []);
  const [emptying, setEmptying] = useState(false);
  const startEmpty = () => {
    for (const token of uploadTokens(note + files)) images.remove(token);
    images.clearError();
    clearError();
    setSubject("");
    setNote("");
    setFiles("");
    setEmptying(false);
    setKept(null);
  };
  // Its button is gone: on to the title (after a confirm gave the focus back).
  const wasKept = useRef(!!kept);
  useEffect(() => { if (wasKept.current && !kept) titleRef.current?.focus(); }, [kept]);
  const title = subject.trim();
  const link = linkOnly(subject);
  const pictures = picturesOnly(subject, body);
  // The teammate reads it first: what the ticket is and how it starts aren't the user's to say yet.
  const reads = !!link || !!pictures;
  // Unless the description says what they want: that is the go-ahead.
  const words = reads && ownWords(body, link?.url);
  const then = readsThen(words);
  // Model and effort for this ticket ("" = whoever starts uses their own). Not remembered.
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [more, setMore] = useState(false);
  const providers = useProviders();
  const claude = useClaudeDefaults(slug);
  const [pickedName, setPickedName] = useState<string | null>(initial?.teammate ?? null);
  const list = mates?.teammates ?? [];
  const first = startsFirst(list, profile?.provider);
  const picked = pickedName ? list.find((m) => m.name === pickedName) ?? null : first;
  // A bot may switch Agents while this form is open. Pins belong to the old Agent.
  useLayoutEffect(() => {
    setModel("");
    setEffort("");
  }, [picked?.name, picked?.runsOn.ai]);

  // Start: an interview goes to Planning (questions now), "Just do it" goes to Ready (runs when a slot is free). While
  // nobody can work, the ticket waits in Ready and starts by itself: Planning doesn't wait, it would fail.
  const canStart = !mates || !!picked?.canWork;
  // A link or a picture alone is always read in Planning first.
  const asks = (mode === "interview" || reads) && canStart;
  const how = asks && link ? "link" : asks && pictures ? "picture" : asks;
  const startStatus: Status = asks ? "planning" : "ready";
  const ai: ProviderId = picked?.runsOn.ai ?? ticketProvider(null, profile);
  const aiInfo = providerInfo(providers, ai);
  const who = picked ? `@${picked.handle ?? picked.name}` : "The board";
  // The teammate's own model, else the board's for its AI.
  const boardModel = picked?.runsOn.model
    || (ai === "claude" ? profile?.model || claude?.model : boardAiModel(profile, ai)) || defaultAiModel(aiInfo);
  const boardEffort = picked?.runsOn.effort || (ai === "claude" ? (profile?.effort === "ultracode" ? "xhigh" : profile?.effort) || claudeDefaultEffort(claude, model || boardModel)
    : boardAiEffort(profile, ai) || aiInfo?.models.find((m) => m.id === (model || boardModel))?.defaultEffort || null);
  const pick = (m: Teammate) => {
    if (m.name === picked?.name) return;
    setPickedName(m.name);

  };
  useLayoutEffect(() => autoGrow(noteRef.current, 10), [note]);

  const disabled = busy || !settled || !picked || (!title && !pictures) || images.uploading;
  const submit = (status: Status) => {
    if (disabled) return;
    void save(signal => onCreate({
      ...(link ? { title: link.name, body: linkBody(link.url, body), mode: "interview" as const, fromLink: link.url }
        : pictures ? { title: "", body, mode: "interview" as const, fromPicture: true as const } : { title, body, mode }),
      status,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(picked && (picked.botId || pickedName === picked.name || picked !== boardStarter(list, profile?.provider)) ? { teammate: picked.name } : {}),
    }, signal));
  };

  return (<>
    <Modal title="New ticket" subtitle={outside && profile?.name} className="new-ticket-modal" onClose={() => { if (!busy) onClose(); }} guard={!busy && (!!title || !!note.trim() || !!files || images.uploading)}
      onKeys={(e) => {
        const k = newTicketKey(e.nativeEvent);
        if (!k) return;
        e.preventDefault();
        if (busy) return;
        if (k === "start") submit(startStatus);
        else if (k === "create") submit("backlog");
        else if (k === "mode" && !reads) setMode((m) => (m === "interview" ? "auto" : "interview"));
      }}>
      <form className="form" onSubmit={(e) => e.preventDefault()}>
        {kept && (
          <p className="new-ticket-kept">
            <span id="new-ticket-kept">Kept from before</span>
            <button type="button" className="link-btn" disabled={busy}
              onClick={() => (subject === kept.title && note === kept.body && files === kept.files ? startEmpty() : setEmptying(true))}>Start empty</button>
          </p>
        )}
        {outside && <p id="new-ticket-shared" className="new-ticket-shared">Shared from another app, check it before you start.</p>}
        <label>Title, link or picture
          <input id="new-ticket-title" ref={titleRef} aria-describedby={[kept && "new-ticket-kept", outside && "new-ticket-shared"].filter(Boolean).join(" ") || undefined} required={!pictures} autoFocus readOnly={busy} placeholder="What needs doing?"
            value={subject} onChange={(e) => setSubject(e.target.value)} enterKeyHint="next"
            onPaste={(e) => {
              // A picture pasted here goes where pictures live. Text copied together with one (a table cell) stays text.
              const pasted = Array.from(e.clipboardData.files);
              if (!pasted.length || e.clipboardData.getData("text/plain") || !noteRef.current) return;
              e.preventDefault();
              if (!busy) images.pick(noteRef.current, pasted);
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
              e.preventDefault();
              noteRef.current?.focus();
            }} />
        </label>
        <div className="new-ticket-link" role="status">
          {link && <p><b>{link.name[0].toUpperCase() + link.name.slice(1)}.</b> {who} reads it, {then}</p>}
          {pictures > 0 && <p>{who} looks at the {pictures > 1 ? "pictures" : "picture"}, {then}</p>}
        </div>
        <div className="new-ticket-description">
          <label className="field-label" htmlFor="new-ticket-note">Description <span className="muted">(optional)</span></label>
          <DescriptionEditor readOnly={busy} slug={slug} value={note} setValue={setNote} images={images} inputRef={noteRef}
            rows={3} placeholder="Add details"
            note={{ attachments: body, settings: (
              <button type="button" className="icon-btn" aria-label="Model and effort" title="Model and effort"
                aria-expanded={more} onClick={() => setMore((v) => !v)}><SlidersIcon size={16} /></button>
            ) }} />
        </div>
        <fieldset disabled={busy} key={String(busy)} style={{ display: "contents" }} {...(busy && { inert: "" })}>
          {more && (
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
          )}
          {mates && <WhoStarts mates={mates} boardAi={profile?.provider} picked={picked} asks={how} words={words} onPick={pick} onAdd={onAddMate} onSetup={onSetup} />}
          {!reads && <ModeToggle compact value={mode} onChange={setMode} keyHint="⌘I" ai={who} />}
        </fieldset>
        <FormError>{error}</FormError>
        {/* One main button and a quiet "Save for later". */}
        <div className="form-actions new-ticket-actions">
          <button type="button" className="btn ghost" disabled={disabled} onClick={() => submit("backlog")} title={`Put it in Backlog; nothing runs until you start it (${MOD}S)`}>Save for later<KeyHint keys="⌘S" /></button>
          <button type="button" className="btn primary icon-label" onClick={() => submit(startStatus)} disabled={disabled}
            title={how === "link" ? `Goes to Planning: ${who} reads the link now` : how === "picture" ? `Goes to Planning: ${who} looks at the picture now` : asks ? `Goes to Planning: ${who} asks the questions now` : canStart ? "Goes to In Progress, or waits its turn if every slot is busy" : "Waits in Ready and starts by itself"}>
            <span aria-live="polite">{images.uploading ? "Uploading…" : busy ? "Saving…" : mates && !picked ? "Choose a teammate" : startLabel(picked, (iso) => clockTime(iso), how)}</span>
            <KeyHint keys="⌘↵" />
          </button>
        </div>
      </form>
    </Modal>
    {emptying && (
      <ConfirmDialog title="Discard draft?" confirmLabel="Discard" onCancel={() => setEmptying(false)} onConfirm={startEmpty}>
        <p>What you typed here will be lost.</p>
      </ConfirmDialog>
    )}
  </>);
}
