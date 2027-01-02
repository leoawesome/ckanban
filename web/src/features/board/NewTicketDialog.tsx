import { useDraftSave } from "../../hooks/useDraftSave";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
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
import { dropShare, keepDraft, keptDraft, lostWords, type Lost, type SharedFiles } from "./shareIn";
import { AlreadyMade, ALREADY, dropUnsent, expired, followUnsent, GONE, here, putUnsent, SAFE, TOO_OLD, wordsOf, type TicketForm, type Unsent } from "./unsentTicket";
import type { Reopened } from "./useUnsentTicket";
import { ALERT_OPENS } from "../helper/push";
import { refused } from "../../lib/refused";
import { upload } from "./shareDelivery";
import { ticketSnapshot, useSettled, type SharedForm } from "./useShareIn";
import { afterBackSteps } from "../../app/backEntry";
import { orderBoards } from "../../lib/boardOrder";
import { firstWords, linkTicket, picturesOnly, ticketBody, ownWords } from "./newTicketText";
import { autoGrow } from "../../lib/autoGrow";
import { ModeToggle } from "../../components/ModeToggle";
import { KeyHint } from "../../components/KeyHint";
import { newTicketKey } from "../../app/keynav";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Modal } from "../../components/Modal";
import { PHONE_QUERY, useMedia } from "../../hooks/usePhone";
import { MOD } from "../../app/Shortcuts";
import { uploadTokens } from "../../lib/attachText";
import { FormError } from "../../components/formParts";

function effortLabel(value: string) {
  return value === "xhigh" ? "Extra high" : value.charAt(0).toUpperCase() + value.slice(1);
}

export function NewTicketDialog({ initial, reopened, shared, slug, profile, boards = [], onBoard, mates, onAddMate, onSetup, onClose, onPutAway, onOpenTicket, onCreate }: {
  initial?: { title: string; body: string; teammate?: string; files?: string; mode?: TicketMode; lost?: Lost };
  /** A save of this form that got no answer (useUnsentTicket.ts): it opens as it was. */
  reopened?: Reopened;
  /** Filled in from another app's Share (shareIn.ts): what to attach, and the form says where it came from. */
  shared?: SharedFiles;
  slug: string;
  /** The board: its model, Main ticket model and effort (and its AI with each other AI's model and effort) are what
   *  "Board default" means here. */
  profile?: Pick<Profile, "name" | "model" | "effort" | "provider" | "codexModel" | "codexEffort" | "geminiModel" | "geminiEffort" | "grokModel" | "grokEffort"> | null;
  /** Every board: a shared form can go to another one. */
  boards?: Pick<Profile, "slug" | "name" | "lessUsed">[];
  /** Another board picked there: opens this form on it, as it is now. */
  onBoard?: (slug: string, form: SharedForm & { shared: SharedFiles }) => void;
  /** Who can start at the desk (null: not known yet or refused; a ticket can only be saved for later then, and gets the
   *  board's default). */
  mates: Teammates | null;
  /** "Who joins next?" over this form. */
  onAddMate: () => void;
  /** Nobody has been picked yet: setup's first teammate, over this form. */
  onSetup: () => void;
  onClose: () => void;
  onPutAway?: () => void;
  /** The ticket an earlier try had made, after this form closed. */
  onOpenTicket?: (id: string) => void;
  /** `requestId`: this ticket's id for every try. `changed`: an earlier try may have gone in with other words; if it
   *  did, throw AlreadyMade. */
  onCreate: (input: { title: string; body: string; status: Status; mode?: TicketMode; model?: string; effort?: string; teammate?: string; fromLink?: string; fromPicture?: true }, signal: AbortSignal, once: { requestId: string; changed: boolean }) => Promise<void>;
}) {
  const back = reopened?.unsent.form;
  const [mode, setMode] = useState<TicketMode>(back?.mode ?? initial?.mode ?? "interview");
  // What a New ticket on this board was cut off with (a reload), unless this one comes filled in.
  const [kept, setKept] = useState(() => (initial || back || shared ? null : keptDraft(slug)));
  const start = back ?? initial ?? kept;
  const [lost, setLost] = useState(reopened?.unsent.lost ?? initial?.lost ?? kept?.lost);
  const [subject, setSubject] = useState(start?.title ?? "");
  const titleRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const [note, setNote] = useState(start?.body ?? "");
  const [files, setFiles] = useState(start?.files ?? "");
  const pasted = useImagePaste(setNote, setFiles);
  const delivery = shared?.delivery;
  const [retry, setRetry] = useState(0);
  const [failure, setFailure] = useState("");
  const [finished, setFinished] = useState(!delivery);
  const images = { ...pasted, uploading: pasted.uploading || !finished };
  // Keep the form and its file slots together until every remaining slot has a board link.
  const slot = delivery?.parts.find(p => (note + files).includes(p.token));
  useLayoutEffect(() => {
    if (!delivery || finished) return;
    try { localStorage.setItem(ticketSnapshot(delivery.id), JSON.stringify({ title: subject, body: note, files, mode })); }
    catch { setFailure("Couldn't save the form on this phone."); }
  }, [subject, note, files, mode, retry]);
  useEffect(() => {
    if (!delivery || finished || failure) return;
    const abort = new AbortController();
    const part = slot;
    const run = async () => {
      if (part) {
        const file = delivery.files[part.index];
        if (!file) throw new Error("The file isn't available.");
        const link = await upload(file, abort.signal);
        if (!abort.signal.aborted) (part.token.startsWith("!") ? setNote : setFiles)(v => v.replace(part.token, () => link));
        return;
      }
      if (!checkpoint.current()) throw new Error("Couldn't keep the draft. Free some space and try again.");
      await dropShare(delivery.id);
      if (abort.signal.aborted) return;
      localStorage.removeItem(ticketSnapshot(delivery.id));
      delivery.done();
      setFinished(true);
    };
    void run().catch(e => { if (!abort.signal.aborted) setFailure(e.message); });
    return () => abort.abort();
  }, [delivery, retry, failure, finished, slot?.token]);
  const body = ticketBody(note, files);
  const added = useRef(false);
  useEffect(() => {
    if (!shared || added.current || !noteRef.current) return;
    added.current = true;
    if (shared.pictures.length || shared.left.length) images.pick(noteRef.current, shared.pictures, shared.left);
  }, []);
  // They are being added again.
  useEffect(() => { if (images.uploading) setLost(undefined); }, [images.uploading]);
  const outside = !!shared || !!kept?.outside || !!back?.outside;
  const settled = useSettled(outside);
  const { busy, error, save, clearError } = useDraftSave(noteRef, SAFE,
    { safe: true, was: !reopened ? "" : reopened.made === undefined ? SAFE : reopened.made ? ALREADY : GONE });
  // Saved without an answer so far; every try has its id. Once the board said it made a ticket of it, that id is used up.
  const unsent = useRef<Unsent | null>(reopened && reopened.made === undefined ? reopened.unsent : null);
  const [made, setMade] = useState(reopened?.made ?? null);
  const settleUnsent = () => {
    if (unsent.current) dropUnsent(unsent.current);
    unsent.current = null;
  };
  // Sharing from another app opens the board anew, in place of this window, and a reload ends it: what is typed here is
  // offered back then.
  const typed = useRef<Parameters<typeof keepDraft>[0]>(() => null);
  typed.current = () => ((!finished && !!slot) || busy || unsent.current ? null : { profile: slug, title: subject, body: note, files, outside, lost });
  const formNow = useRef<() => TicketForm>(null!);
  const closeForm = useRef(onClose);
  closeForm.current = onPutAway ?? onClose;
  /** Closes the form without a question; its words wait for the next one. */
  const putAway = useRef(() => {});
  const checkpoint = useRef<() => boolean | undefined>(() => false);
  const clearCheckpoint = useRef(() => {});
  useLayoutEffect(() => {
    const endDraft = keepDraft(() => typed.current(), kept);
    checkpoint.current = endDraft.checkpoint;
    clearCheckpoint.current = endDraft.drop;
    const follow = followUnsent(() => unsent.current && { unsent: unsent.current, form: formNow.current() });
    if (reopened) {
      dropUnsent(reopened.unsent);
      if (unsent.current) putUnsent(unsent.current = { ...unsent.current, ...here(), busy: false });
    }
    putAway.current = () => {
      follow.leave();
      endDraft(true);
      closeForm.current();
    };
    // Drawn at once: the alert's page opens right after.
    const alert = () => flushSync(() => putAway.current());
    window.addEventListener(ALERT_OPENS, alert);
    return () => {
      window.removeEventListener(ALERT_OPENS, alert);
      follow.stop();
      endDraft();
    };
  }, []);
  useLayoutEffect(() => {
    if (outside && finished && shared && !busy && !unsent.current) checkpoint.current();
  }, [subject, note, files, outside, finished, busy]);
  const [emptying, setEmptying] = useState(false);
  const startEmpty = () => {
    for (const token of uploadTokens(note + files)) images.remove(token);
    images.clearError();
    clearError();
    setLost(undefined);
    setSubject("");
    setNote("");
    setFiles("");
    setEmptying(false);
    setKept(null);
  };
  // Its button is gone: on to the title (after a confirm gave the focus back).
  const wasKept = useRef(!!kept);
  useEffect(() => { if (wasKept.current && !kept) titleRef.current?.focus(); }, [kept]);
  const link = linkTicket(subject, body);
  const pictures = picturesOnly(subject, body);
  // Without a title the first words of the description are sent as one; the field stays empty.
  const named = !subject.trim() && !link && !pictures ? firstWords(body) : "";
  const title = subject.trim() || named;
  /** The one rule for the field, the buttons and the keys. */
  const needsTitle = !title && !link && !pictures;
  // The teammate reads it first: what the ticket is and how it starts aren't the user's to say yet.
  const reads = !!link || !!pictures;
  // Unless the description says what they want: that is the go-ahead.
  const words = reads && ownWords(body, link?.url);
  const then = readsThen(words);
  // Model and effort for this ticket ("" = whoever starts uses their own). Not remembered.
  const [model, setModel] = useState(back?.model ?? "");
  const [effort, setEffort] = useState(back?.effort ?? "");
  const [more, setMore] = useState(!!(back?.model || back?.effort));
  const providers = useProviders();
  const claude = useClaudeDefaults(slug);
  const [pickedName, setPickedName] = useState<string | null>(back?.teammate ?? initial?.teammate ?? null);
  const list = mates?.teammates ?? [];
  const first = startsFirst(list, profile?.provider);
  const picked = pickedName ? list.find((m) => m.name === pickedName) ?? null : first;
  formNow.current = () => ({ title: subject, body: note, files, outside, mode, teammate: pickedName, model, effort });
  // A bot may switch Agents while this form is open. Pins belong to the old Agent, except those a form came back with.
  const pins = useRef(!!back);
  // Without the list the pickers show this AI's models: a pick for it stays when the list names a teammate on that AI.
  const guess = useRef<ProviderId | null>(null);
  if (!mates) guess.current = ticketProvider(null, profile);
  useLayoutEffect(() => {
    if (pins.current) {
      if (picked) pins.current = false;
      if (!picked || !back?.teammate || picked.name === back.teammate) return;
    }
    if (picked) {
      const same = guess.current === picked.runsOn.ai;
      guess.current = null;
      if (same) return;
    }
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
  // Keep two lines on phones even before the keyboard opens, and in short landscape windows.
  const compact = useMedia(`${PHONE_QUERY}, (max-height: 480px) and (orientation: landscape)`);
  useLayoutEffect(() => autoGrow(noteRef.current, 10), [note, compact]);

  // Which board a shared form is for. Not while something of it is on its way, or may be on this board already.
  const pickBoard = outside && !!onBoard && boards.length > 1;
  const boardLocked = busy || images.uploading || !!unsent.current || !!made;
  /** This form on another board, as it is now. The teammate, model and effort stay behind: each board has its own. */
  const takeTo = useRef<(to: string) => void>(() => {});
  takeTo.current = (to) => {
    if (!boardLocked) onBoard?.(to, { title: subject, body: note, files, mode, lost, shared: { pictures: [], left: images.leftOut() } });
  };
  useEffect(() => () => { takeTo.current = () => {}; }, []);
  // Saved for later it starts nothing, so it needs no list; a start does (the default teammate may be resting).
  const locked = (status: Status) => busy || !settled || needsTitle || images.uploading || (!picked && (!!mates || status !== "backlog"));
  const submit = (status: Status) => {
    if (locked(status)) return;
    const form = formNow.current();
    const words = wordsOf(form);
    const now = Date.now();
    // The computer slept past the week the board keeps ids for: the promise is off, the first press only says so.
    const old = !!unsent.current && expired(unsent.current);
    if (old) settleUnsent();
    const before = unsent.current;
    const changed = !!before && (before.sent !== words || before.status !== status);
    const sending: Unsent = { id: before?.id ?? crypto.randomUUID(), profile: slug, form, sent: changed ? "" : words, status, since: before?.since ?? now, at: now, busy: true, ...here() };
    setMade(null);
    const create = (signal: AbortSignal) => onCreate({
      ...(link ? { title: link.name, body: link.body, mode: "interview" as const, fromLink: link.url }
        : pictures ? { title: "", body, mode: "interview" as const, fromPicture: true as const } : { title, body, mode }),
      status,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(picked && (picked.botId || pickedName === picked.name || picked !== boardStarter(list, profile?.provider)) ? { teammate: picked.name } : !mates && pickedName ? { teammate: pickedName } : {}),
    }, signal, { requestId: sending.id, changed });
    void save(async (signal) => {
      if (old) throw Object.assign(new Error(TOO_OLD), { settled: true });
      // Before the request: the phone may put the app away at any moment.
      putUnsent(unsent.current = sending);
      if (shared) clearCheckpoint.current();
      try {
        await create(signal);
        // An answer that came as the time ran out: the form says it is open, so it stays open.
        if (!signal.aborted) settleUnsent();
      } catch (e) {
        const { status: answer } = e as { status?: number };
        if (e instanceof AlreadyMade) {
          settleUnsent();
          setMade(e.ticket);
        } else if (refused(e as object) && (!before || answer === 410)) settleUnsent();
        // After an unclear try the id stays, also when a later one is refused.
        else putUnsent(unsent.current = { ...sending, busy: false });
        throw e;
      }
    });
  };

  return (<>
    <Modal ownAlert title="New ticket" subtitle={outside && !pickBoard && profile?.name} className="new-ticket-modal" onClose={() => { if (!busy) { settleUnsent(); onClose(); } }} guard={!busy && (!!title || !!note.trim() || !!files || images.uploading)}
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
        {failure && <div className="form-error" role="alert">{failure} <button type="button" className="btn" disabled={!settled}
          onClick={() => { setFailure(""); setRetry(n => n + 1); }}>Try again</button></div>}
        {lost && <p id="new-ticket-lost" className="new-ticket-shared">{lostWords(lost)}</p>}
        {pickBoard && (
          <fieldset disabled={boardLocked} key={"board:" + boardLocked} style={{ display: "contents" }} {...(boardLocked && { inert: "" })}>
            <div className="new-ticket-board">
              <span className="field-label">Board</span>
              <Select ariaLabel="Board" value={slug} menuClassName="new-ticket-run-menu"
                options={orderBoards(boards).map((b) => ({ value: b.slug, label: b.name }))}
                // Once the list's own Back step is gone, or it would stay behind under the new form.
                onChange={(to) => { if (to !== slug) afterBackSteps(() => takeTo.current(to)); }} />
            </div>
          </fieldset>
        )}
        <div className="new-ticket-title">
          <label className="field-label" htmlFor="new-ticket-title">Title, link or picture</label>
          <input id="new-ticket-title" ref={titleRef} aria-describedby={[kept && "new-ticket-kept", outside && "new-ticket-shared", lost && "new-ticket-lost"].filter(Boolean).join(" ") || undefined} required={needsTitle} autoFocus readOnly={busy} placeholder={named ? "Empty: your first words become the title" : "What needs doing?"}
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
        </div>
        <div className="new-ticket-link" role="status">
          {link && <p><b>{link.name[0].toUpperCase() + link.name.slice(1)}.</b> {who} reads it, {then}</p>}
          {pictures > 0 && <p>{who} looks at the {pictures > 1 ? "pictures" : "picture"}, {then}</p>}
        </div>
        <div className="new-ticket-description">
          <label className="field-label" htmlFor="new-ticket-note">Description <span className="muted">(optional)</span></label>
          <DescriptionEditor readOnly={busy} slug={slug} value={note} setValue={setNote} images={images} inputRef={noteRef}
            rows={compact ? 2 : 3} placeholder="Add details"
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
        <FormError>{error && made && onOpenTicket ? <>{error} <button type="button" className="link-btn" onClick={() => { putAway.current(); onOpenTicket(made); }}>Open the ticket</button></> : error}</FormError>
        {/* One main button and a quiet "Save for later". */}
        <div className="form-actions new-ticket-actions">
          <button type="button" className="btn ghost" disabled={locked("backlog")} onClick={() => submit("backlog")} title={`Put it in Backlog; nothing runs until you start it (${MOD}S)`}>Save for later<KeyHint keys="⌘S" /></button>
          <button type="button" className="btn primary icon-label" onClick={() => submit(startStatus)} disabled={locked(startStatus)}
            title={!mates ? "Wait for the teammates, or save it for later" : how === "link" ? `Goes to Planning: ${who} reads the link now` : how === "picture" ? `Goes to Planning: ${who} looks at the picture now` : asks ? `Goes to Planning: ${who} asks the questions now` : canStart ? "Goes to In Progress, or waits its turn if every slot is busy" : "Waits in Ready and starts by itself"}>
            <span aria-live="polite">{images.uploading ? "Uploading…" : busy ? "Saving…" : !mates ? "Loading teammates…" : !picked ? "Choose a teammate" : startLabel(picked, (iso) => clockTime(iso), how)}</span>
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
