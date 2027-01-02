import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api, type Loop, type LoopColumn, type LoopInput, type LoopPatch, type LoopTest, type Pass, type Profile, type Ticket } from "../../lib/api";
import { addsPass, COLUMN_LABEL, COLUMN_MEANING, EVERY_CHOICES, everyLabel, groupLastItems, hasCommand, loopStatus, loopSubtitle, saveBlocker } from "./automations";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { FeaturePicker } from "../board/FeaturePicker";
import { ChevronDownIcon, ChevronLeftIcon, LoopIcon, MoreIcon, PenIcon, PlusIcon, SparkIcon } from "../../components/icons";
import { EmptyState, FormError, LoadState, SaveButton } from "../../components/formParts";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { tabKeys } from "../../lib/tabKeys";
import { MenuSheet } from "../../components/MenuSheet";
import { HeaderMenu } from "../../app/HeaderMenu";
import { Pager, useRoutinePage, ListFeedback, RoutinePage, RoutineDetail, RoutineItem } from "./RoutinePage";
import { ALL_BOARDS, BoardErrors, BoardMark, boardOf, byBoard, itemKey, itemOf, ownBoard, useAskBoard, useBoardTickets } from "./boards";
import { Modal } from "../../components/Modal";
import { Select } from "../../components/Select";
import { timeAgo } from "../../lib/time";
import { KeyHint } from "../../components/KeyHint";
import { usePhone } from "../../hooks/usePhone";
import { useBackEntry } from "../../app/backEntry";
import { useSaveSend } from "./saveSend";
import { formChanges } from "./formChanges";
import { runTime } from "./runEnding";
import { Markdown } from "../chat/Transcript";

type Tab = "settings" | "last" | "how";
/** Its state in the page's words, the same as a schedule's. */
const word = (l: Parameters<typeof loopStatus>[0]) => ({ On: "Active", Off: "Paused" })[loopStatus(l).label] ?? loopStatus(l).label;
type SeenItem = Loop["lastItems"][number];

const NEW_SCRIPT = `# Prints the items to watch as JSON, one per line: {"id": "...", "title": "...", "text": "...", "link": "...", "thread": "..."}
# Items with the same "thread" (for example the issue a comment is on) go into one ticket. Print the oldest first.
# Call a connected service with: ckanban call <service> <tool> '<json arguments>'
`;
const DEFAULT_TEXT = "Look at this item from {{service}} and do what it needs.\n\nLink: {{link}}";
const COLUMNS = ["backlog", "planning", "ready"] as const;
const INTRO = "An automation checks a service on a timer, by itself and for free, and turns each new item into a ticket here.";

/**
 * The board's automations: a check script the board runs on a timer, without Claude; each item it finds for the first
 * time becomes a ticket. Most people set one up with Claude (a Planning chat); the editor here shows and fine-tunes it.
 * Desktop: the list on the left, the picked one on the right (tickets, latest check, setup). Phone: the list fills
 * the screen; tapping one opens its own screen with a back arrow.
 * refreshKey: bumps when an automation or a pass changed on the server.
 */
export function AutomationsDialog({ head, scope: shown, onDirty, profile, boards, tickets, refreshKey, initialId, onOpenTicket, onOpenConnections }: {
  /** The page's tabs. */
  head?: ReactNode;
  /** Whose automations to show: a board, or ALL_BOARDS (default: the top bar's board). */
  scope?: string;
  /** Whether an edit here is unsaved. */
  onDirty?: (dirty: boolean) => void;
  /** The top bar's board. */
  profile: Profile;
  /** Every board, for the all-boards list and "Copy to board". */
  boards: Profile[];
  /** The top bar's board's tickets, for "Where each new ticket goes". */
  tickets: Ticket[];
  refreshKey: number;
  /** Open on this automation of the top bar's board (on a phone: its own screen) instead of the first one. */
  initialId?: string | null;
  /** Opens a ticket on its board (the setup chat, a ticket an automation made). */
  onOpenTicket: (id: string, board: string) => void;
  onOpenConnections: () => void;
}) {
  const home = profile.slug;
  const scope = shown ?? home;
  const all = scope === ALL_BOARDS;
  const phone = usePhone();
  const [err, setErr] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(initialId ? itemKey({ board: home, id: initialId }) : null);
  /** Phone only: the picked automation's screen is showing (else the list). */
  const [phoneOpen, setPhoneOpen] = useState(!!initialId);
  useEffect(() => {
    if (initialId) { setSelected(itemKey({ board: home, id: initialId })); setPhoneOpen(true); }
  }, [initialId]);
  const [busy, setBusy] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  /** The open editor has unsaved edits: closing, picking another or going back asks first. */
  const [dirty, setDirty] = useState(false);
  const ask = useDiscardAsk(dirty);
  useEffect(() => onDirty?.(dirty), [dirty]);
  useEffect(() => () => onDirty?.(false), []);

  const listOnly = phone && !phoneOpen;
  const read = useRoutinePage(scope + ":" + selected + ":" + listOnly, refreshKey, async offset => {
    const item = itemOf(selected);
    const [p, page] = await Promise.all([api.passes(), all ? api.allLoops(offset, item, listOnly)
      : api.loopPage(scope, offset, item?.id, listOnly).then(own => ({ ...ownBoard(own, scope), boards: undefined }))]);
    return { ...page, passes: p.passes };
  });
  const data = read.page;
  const reload = () => read.load();
  const load = () => { setErr(null); void reload(); };

  const { pickBoard, askBoard } = useAskBoard(scope, home, boards);
  const setUpWithTeammate = () => pickBoard("Set up with your teammate", async board => {
    setSettingUp(true);
    setErr(null);
    try {
      const t = await api.automationSetup(board);
      onOpenTicket(t.id, board);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSettingUp(false);
    }
  });

  /** The board a new automation is being made on. */
  const [creating, setCreating] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const closeEditor = () => { setCreating(null); setEditing(false); setDirty(false); };
  const back = () => setPhoneOpen(false);
  useBackEntry(phone && phoneOpen, back, { keep: true });
  const loop = data?.detail && (!selected || selected === itemKey(data.detail)) ? data.detail : undefined;
  const choose = (id: string) => { setSelected(id); setPhoneOpen(true); setErr(null); };
  const change = async (check: boolean) => {
    if (!loop || busy) return;
    setBusy(true);
    setErr(null);
    try {
      if (check) await api.checkLoop(loop.board, loop.id);
      else await api.updateLoop(loop.board, loop.id, { enabled: !loop.enabled });
      await reload();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const list = <>
    {all && <BoardErrors boards={data?.boards} retry={read.retry} />}
    {data && <>
      {byBoard(data.rows).map(({ board, rows }) => <Fragment key={board}>
        {all && <h3 className="routine-group"><BoardMark board={boardOf(boards, board)} /> · {data.boards?.find(b => b.slug === board)?.total}</h3>}
        {rows.map(l => <RoutineItem key={l.id} title={l.name} subtitle={loopSubtitle(l, timeAgo)}
          status={word(l)} on={loopStatus(l).tone === "ok"} bad={loopStatus(l).tone === "err"} selected={itemKey(l) === (selected ?? (loop && itemKey(loop)))} onClick={() => choose(itemKey(l))} />)}
      </Fragment>)}
      <Pager label="Automations" page={data} move={to => { setSelected(null); read.move(to); }} />
    </>}
    <ListFeedback name="Automations" read={read} loaded={!!data} />
    {phone && err && <LoadState error={err} onRetry={load} />}
  </>;
  const edit = () => setEditing(true);
  const writeYourself = () => pickBoard("New automation", board => { setCreating(board); edit(); });
  // Only a list that was read in full is empty: loading and unreadable boards say so in the list.
  const empty = data && !data.total && read.current && !read.failed && !data.boards?.some(b => b.error) &&
    <EmptyState icon={<LoopIcon size={20} />} title="No automations yet" actions={<>
      <button className="btn primary icon-label" disabled={settingUp} onClick={setUpWithTeammate}>
        <SparkIcon size={14} aria-hidden /> {settingUp ? "Opening…" : "Set up with your teammate"}
      </button>
      <button className="btn" disabled={settingUp} title="New automation (Shift+N)" data-new onClick={writeYourself}>Write it yourself</button>
      <FormError>{err}</FormError>
    </>}>{INTRO}</EmptyState>;
  const editor = creating ? null : loop;
  const editBoard = creating ?? loop?.board ?? home;
  const { tickets: editTickets } = useBoardTickets(editing ? editBoard : null, home, tickets);
  const openHere = (id: string) => { if (loop) onOpenTicket(id, loop.board); };
  const deleted = async () => {
    closeEditor();
    back();
    setSelected(null);
    read.move(data?.offset ?? 0);
  };
  return <>
    <RoutinePage title="Automations" item={loop?.name} head={head} list={list} back={phone && phoneOpen && data && !empty ? back : undefined} empty={empty}
      action={<HeaderMenu theme={false} label="New automation" title="New automation (Shift+N)" isNew keyHint={<KeyHint keys="⇧N" />} disabled={!data || settingUp}
        trigger={<><PlusIcon size={14} aria-hidden /> {settingUp ? "Opening…" : phone ? "New" : "New automation"} <ChevronDownIcon size={12} aria-hidden /></>}
        items={[
          { label: "Set up with your teammate", sub: "Say what to watch in a chat", icon: <SparkIcon size={16} />, onSelect: setUpWithTeammate },
          { label: "Write it yourself", sub: "Open the form and its script", icon: <PenIcon size={16} />, onSelect: writeYourself },
        ]} />}>
      {(!phone || phoneOpen) && data && <>
        {phone && loop && read.failed && <ListFeedback name="Automations" read={read} loaded />}
        {err && <FormError>{err} <button className="link-btn" onClick={load}>Retry</button></FormError>}
        {loop ? <RoutineDetail key={itemKey(loop)} kind="loop" id={loop.id} slug={loop.board} board={boardOf(boards, loop.board)} refresh={loop.board === home ? tickets : refreshKey}
          onOpenTicket={openHere} name={loop.name} status={word(loop)} on={loopStatus(loop).tone === "ok"} bad={loopStatus(loop).tone === "err"}
          subtitle={<>Every {everyLabel(loop.everyMinutes)} · {loop.service}</>}
          last={loop.lastCheckedAt ? timeAgo(loop.lastCheckedAt) : "Not checked"}
          next={!loop.enabled ? "Paused" : loop.state !== "ok" ? "Needs attention" : loop.lastError ? "Waiting" :
            loop.lastCheckedAt ? new Date(Date.parse(loop.lastCheckedAt) + loop.everyMinutes * 60000).toLocaleTimeString([], {hour:"numeric", minute:"2-digit"}) : "Pending"}
          actions={<>
            <button className="btn primary" disabled={busy || !loop.enabled || loop.state !== "ok"} onClick={() => change(true)}>Check now</button>
            <button className="btn" disabled={busy || loop.state !== "ok"} onClick={() => change(false)}>{loop.enabled ? "Pause" : "Resume"}</button>
            <button className="btn" disabled={busy} onClick={edit}>Edit</button>
          </>}
          issue={<>
            {loop.problems.map(p => <div className="mcp-msg" key={p}>{p}</div>)}
            {loop.lastError ? <div className="mcp-msg">Last check failed: {loop.lastError}</div> :
              loop.lastFailure && <div className="muted small">Last failure {runTime(loop.lastFailure.at)}: {loop.lastFailure.error}</div>}
          </>}
          history={<LastCheck loop={loop} busy={null} onOpenTicket={openHere} />}
          setup={<div className="sched-setup">
            <h3>New tickets go to {loop.partOfTitle || COLUMN_LABEL[loop.column]}</h3>
            <Markdown tagsAsTyped wholeLinks text={loop.instructions} />
            {loop.passViews.map(p => <div key={p.id}>{p.name} · {p.status}</div>)}
            <button className="btn" onClick={edit}>Edit setup and check script</button>
          </div>} /> : selected ? read.failed || !read.current ?
            <ListFeedback name="Automations" read={read} loaded={false} /> : <p>This automation no longer exists.</p> : null}
      </>}
    </RoutinePage>
    {askBoard}
    {editing && data && editor !== undefined && <Modal title={`${editor?.name ?? "New automation"} · ${boardOf(boards, editBoard).name}`} onClose={closeEditor}
      wide className="auto-modal" bare={phone} guard={dirty} guardKind="changes">
      {editor?.state === "unsupported" ?
        <UnsupportedLoop slug={editBoard} loop={editor} phone={phone} onBack={closeEditor}
          onSaved={async () => { await reload(); }} onDeleted={deleted} /> :
        <LoopEditor key={editor ? itemKey(editor) : "new"} onDirty={setDirty} slug={editBoard} passes={data.passes} tickets={editTickets} loop={editor}
          otherBoards={boards.filter(b => b.slug !== editBoard)} phone={phone} onBack={() => ask.leave(closeEditor)}
          onOpenTicket={id => ask.leave(() => { closeEditor(); setTimeout(() => onOpenTicket(id, editBoard)); })} onOpenConnections={onOpenConnections}
          onChecked={async () => { await reload(); }}
          onSaved={(l, open) => {
            if (open) {
              closeEditor();
              if (creating) choose(itemKey({ board: creating, id: l.id }));
            }
            read.refresh();
          }}
          onDeleted={deleted} />}
      {ask.dialog}
    </Modal>}
  </>;
}

/** A phone screen's top bar: back to the list, the name, and an optional ⋯ button. */
export function PhoneBar({ title, onBack, children }: { title: string; onBack: () => void; children?: ReactNode }) {
  return (
    <div className="auto-phone-bar">
      <button type="button" className="icon-btn" onClick={onBack} aria-label="Back to the list"><ChevronLeftIcon size={20} /></button>
      <h3>{title}</h3>
      {children}
    </div>
  );
}

/** A field's label with a round "?" that shows its help underneath (the help stays folded until asked for). */
function FieldHead({ label, help, id, htmlFor }: { label: string; help: ReactNode; id?: string; htmlFor?: string }) {
  const [open, setOpen] = useState(false);
  const helpId = useId();
  return (
    <>
      <div className="auto-key">
        {htmlFor ? <label id={id} htmlFor={htmlFor}>{label}</label> : <span id={id}>{label}</span>}
        <button type="button" className="auto-help-btn" aria-label={`About ${label}`} aria-expanded={open} aria-controls={helpId} onClick={() => setOpen((v) => !v)}>?</button>
      </div>
      {/* Under the label on a phone; on a computer under the whole row (styles.css). */}
      {open && <div id={helpId} className="auto-tip">{help}</div>}
    </>
  );
}

/** The header chip for a saved automation: whether it works, in plain words. */
function statusChip(l: Loop): { label: string; tone: string } {
  const st = loopStatus(l);
  if (st.tone === "ok") return { label: "Working", tone: "ok" };
  if (st.tone === "err") return { label: "Last check failed", tone: "blocked" };
  return st;
}

function LoopEditor({ slug, passes, tickets, loop, otherBoards = [], phone, onBack, onChecked, onSaved, onDeleted, onOpenTicket, onOpenConnections, onDirty }: {
  slug: string;
  passes: Pass[];
  tickets: Ticket[];
  loop: Loop | null;
  otherBoards?: Profile[];
  phone: boolean;
  onBack: () => void;
  /** After "Check now": show what it found. */
  onChecked: () => Promise<void>;
  /** `open`: this window is still showing, so it can close now. */
  onSaved: (l: Loop, open: boolean) => void;
  onDeleted: () => void | Promise<void>;
  onOpenTicket: (id: string) => void;
  onOpenConnections: () => void;
  /** Whether the form has edits that aren't sent. */
  onDirty?: (dirty: boolean) => void;
}) {
  const ids = useId();
  const [name, setName] = useState(loop?.name ?? "");
  const [enabled, setEnabled] = useState(loop?.enabled ?? true);
  const [service, setService] = useState(loop?.service ?? "");
  const [passIds, setPassIds] = useState<string[]>(loop?.passes ?? []);
  const [script, setScript] = useState(loop?.script ?? NEW_SCRIPT);
  const [every, setEvery] = useState(loop?.everyMinutes ?? 15);
  const [column, setColumn] = useState<LoopColumn>(loop?.column ?? "backlog");
  const [autoStart, setAutoStart] = useState(loop?.autoStart ?? false);
  const [askOn, setAskOn] = useState(loop?.askClaude?.on ?? false);
  const [askPrompt, setAskPrompt] = useState(loop?.askClaude?.prompt ?? "");
  const [instructions, setInstructions] = useState(loop?.instructions ?? DEFAULT_TEXT);
  const [partOf, setPartOf] = useState(loop?.partOf ?? "");
  const changed = loop?.state === "script_changed";
  // A new one starts on its script; a changed script file opens that tab by itself.
  const [tab, setTab] = useState<Tab>(!loop || changed ? "how" : "settings");
  const [test, setTest] = useState<LoopTest | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [menu, setMenu] = useState<null | "main" | "boards">(null);
  useEffect(() => { if (changed) setTab("how"); }, [changed]);
  const svc = service.trim() || passes.find((p) => p.id === passIds[0])?.name || "the service";
  const everyOptions = [...new Set([...EVERY_CHOICES, every])].sort((a, b) => a - b).map((m) => ({ value: String(m), label: everyLabel(m) }));
  // A connection was added: the script (an AI may have written it) would run with its rights, so it is read first.
  const added = addsPass(loop?.passes, passIds);
  const readNote = useRef<HTMLDivElement>(null);
  useEffect(() => { if (added) readNote.current?.scrollIntoView?.({ block: "nearest" }); }, [added]);
  const canTest = hasCommand(script);
  const testId = useRef(0);
  const [testError, setTestError] = useState<string | null>(null);
  const clearTest = () => {
    testId.current++;
    setTest(null);
    setTestError(null);
    setBusy(current => current === "test" ? null : current);
  };

  // Only the current test owns its result, error and busy flag. An edit frees the form immediately.
  const runTest = async () => {
    const id = ++testId.current;
    setBusy("test");
    setTest(null);
    setTestError(null);
    setErr(null);
    setNote(null);
    try {
      const result = await api.testLoop(slug, script, passIds);
      if (id === testId.current) setTest(result);
    } catch (e: any) {
      if (id === testId.current) setTestError(e.message);
    } finally {
      if (id === testId.current) setBusy(null);
    }
  };

  const act = async (key: string, fn: () => Promise<void>) => {
    testId.current++;
    setTestError(null);
    setBusy(key);
    setErr(null);
    setNote(null);
    try {
      await fn();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(null);
    }
  };

  const input = (): LoopInput => ({
    name: name.trim(), enabled, service: service.trim(), passes: passIds, script, everyMinutes: every,
    column, autoStart: column !== "backlog" && autoStart, askClaude: { on: askOn, prompt: askPrompt }, instructions,
    partOf: partOf || null,
  });

  const [opened, setOpened] = useState(input);
  const blocker = saveBlocker({ name, script, column, autoStart, openedScript: loop ? opened.script : undefined });
  const reason = blocker ?? (!canTest ? "Add a command under How it checks. Lines starting with # don't run." : null);
  /** The script on show already waited for the user to read it. */
  const [reading, setReading] = useState(changed);
  /** The script changed meanwhile and the new text took the old one's place, which the user hadn't touched. */
  const [swapped, setSwapped] = useState(false);
  /** The script as it is saved now, when that is neither the text the form opened with nor the one in the box. */
  const newer = loop?.script != null && loop.script !== opened.script && loop.script !== script ? loop.script : null;
  const showNewer = (text: string) => {
    setScript(text);
    setOpened((o) => ({ ...o, script: text }));
    setReading(changed);
    clearTest();
    setSwapped(true);
  };
  // Never under the user's hands: not over an edit, nor when Save would let a script run that they read before it changed.
  const held = script !== opened.script || added || reading || busy === "save";
  useEffect(() => { if (newer !== null && !held) showNewer(newer); }, [newer, held]);
  /** Only what changed here since the form opened (formChanges). */
  const patch = (now: LoopInput): LoopPatch => {
    const { askClaude, column, autoStart, ...rest } = formChanges(now, opened);
    return {
      ...rest,
      // One choice in two fields: the board refuses a column that starts work without "start by itself".
      ...((column !== undefined || autoStart !== undefined) && { column: now.column, autoStart: now.autoStart }),
      ...(askClaude && { askClaude: formChanges(now.askClaude, opened.askClaude) }),
      // Saving is how the user accepts a changed script file, and a script that runs with other connections: what they
      // read here goes along, touched or not.
      ...((changed || rest.passes) && { script: now.script }),
    };
  };

  const send = useSaveSend();
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    if (blocker || busy) return;
    const sent = input();
    let l: Loop;
    void send(sent.name, async () => { l = loop ? await api.updateLoop(slug, loop.id, patch(sent)) : await api.createLoop(slug, sent); }, {
      start: () => { setBusy("save"); setTestError(null); setErr(null); setNote(null); },
      failed: m => { setErr(m); setBusy(null); },
      saved: open => onSaved(l, open),
    });
  };

  const copyTo = (to: string) => act("copy", async () => {
    await api.copyLoop(slug, loop!.id, to);
    setNote(`Copied to ${otherBoards.find((b) => b.slug === to)?.name ?? to}, switched off. Switch it on there.`);
  });

  const checkNow = () => act("check", async () => { await api.checkLoop(slug, loop!.id); await onChecked(); });

  const pickColumn = (c: LoopColumn) => {
    setColumn(c);
    if (c === "backlog") setAutoStart(false);
  };

  const togglePass = (id: string) => {
    clearTest();
    setPassIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
  };
  const usable = passes.filter((p) => p.kind !== "key" || p.envName || p.url);
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: "settings", label: "Settings" },
    ...(loop ? [{ id: "last" as const, label: "Last check", count: loop.lastFound }] : []),
    { id: "how", label: "How it checks" },
  ];
  const chip = loop && statusChip(loop);
  // Unsaved: differs from the form as it opened. Once sent, closing can't discard it; a failed save brings the question back.
  const saving = busy === "save";
  const unsaved = !saving && JSON.stringify(input()) !== JSON.stringify(opened);
  useEffect(() => { onDirty?.(unsaved); }, [unsaved]);
  useEffect(() => () => onDirty?.(false), []);
  const footNote = err ?? testError ?? note ?? (busy ? null : reason) ?? (saving ? "Saving continues if you close this window." : "Changes apply after you save.");

  return (
    <form className="auto-form" onSubmit={save}>
      {phone && (
        <PhoneBar title={loop?.name || "New automation"} onBack={onBack}>
          {loop && (
            <button type="button" className="icon-btn" aria-label="More" aria-haspopup="menu" aria-expanded={!!menu} disabled={saving} onClick={() => setMenu("main")}>
              <MoreIcon size={20} />
            </button>
          )}
        </PhoneBar>
      )}
      {menu && loop && (
        <MenuSheet onClose={() => setMenu(null)}>
          <div className="auto-menu" role="menu">
            {menu === "main" ? (
              <>
                {otherBoards.length > 0 && (
                  <button type="button" role="menuitem" className="menu-item" onClick={() => setMenu("boards")}>
                    <span className="menu-label">Copy to board…</span>
                  </button>
                )}
                <button type="button" role="menuitem" className="menu-item danger" onClick={() => { setMenu(null); setConfirm(true); }}>
                  <span className="menu-label">Delete</span>
                </button>
              </>
            ) : (
              <>
                <div className="menu-heading">Copy to board</div>
                {otherBoards.map((b) => (
                  <button key={b.slug} type="button" role="menuitem" className="menu-item" onClick={() => { setMenu(null); copyTo(b.slug); }}>
                    <span className="menu-label">{b.name}</span>
                  </button>
                ))}
              </>
            )}
          </div>
        </MenuSheet>
      )}

      {/* What was sent is what is saved: no edits while it saves. */}
      <fieldset disabled={saving} style={{ display: "contents" }} {...(saving && { inert: "" })}>
      <div className="auto-scroll">
        <div className="auto-top">
          <label className="field-label auto-name-label" htmlFor={`${ids}-name`}>Name<span className="req" aria-hidden>*</span></label>
          <div className="auto-title">
            <input id={`${ids}-name`} aria-required="true" className="auto-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. Linear: assigned to me" aria-label="Automation name" />
            <label className="auto-switch">
              <input type="checkbox" role="switch" className="switch" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} aria-label="On" />
              <span aria-hidden>{enabled ? "On" : "Off"}</span>
            </label>
          </div>
          {loop && chip && (
            <div className="auto-status">
              <span className={`auto-status-dot ${chip.tone}`} aria-hidden>●</span> {chip.label} · {loop.lastCheckedAt ? `checked ${timeAgo(loop.lastCheckedAt)}` : "not checked yet"}
            </div>
          )}
          {loop && loop.state !== "ok" && <div className="mcp-msg">{loop.problems.map((p) => <div key={p}>{p}</div>)}</div>}
          {loop?.state === "ok" && loop.lastError && <div className="mcp-msg">Last check failed: {loop.lastError}</div>}
        </div>

        <div className="tabs auto-tabs" role="tablist" aria-label="Automation" onKeyDown={tabKeys(tabs.map((t) => t.id), tab, setTab, `${ids}-tab-`)}>
          {tabs.map((t) => (
            <button key={t.id} type="button" role="tab" id={`${ids}-tab-${t.id}`} aria-controls={`${ids}-pane`} aria-selected={tab === t.id}
              tabIndex={tab === t.id ? 0 : -1} className={tab === t.id ? "active" : ""} onClick={() => setTab(t.id)}>
              {t.label}{t.count ? <span className="auto-count">{t.count}</span> : null}
            </button>
          ))}
        </div>

        <div className="auto-pane" role="tabpanel" id={`${ids}-pane`} aria-labelledby={`${ids}-tab-${tab}`}>
          {tab === "settings" && (
            <>
              <div className="auto-field">
                <FieldHead label="Watch" htmlFor={`${ids}-service`} help="Only items that show up after it's switched on count. Each one becomes a ticket. Checking is free; only the tickets it makes use your plan." />
                <div className="auto-val">
                  <div className="auto-line">
                    <input id={`${ids}-service`} className="auto-service" value={service} onChange={(e) => setService(e.target.value)} placeholder={svc} aria-label="What it checks" />
                    <span>every</span>
                    <Select<string> value={String(every)} ariaLabel="How often" options={everyOptions} onChange={(v) => setEvery(Number(v))} />
                  </div>
                </div>
              </div>

              <div className="auto-field">
                <FieldHead label="New tickets go to" id={`${ids}-col`}
                  help={COLUMNS.map((c) => `${COLUMN_LABEL[c]}: ${COLUMN_MEANING[c]}`).join(" ")} />
                <div className="auto-val">
                  <div className="auto-seg" role="radiogroup" aria-labelledby={`${ids}-col`}>
                    {COLUMNS.map((c) => (
                      <label key={c} className={column === c ? "on" : ""}>
                        <input type="radio" name={`${ids}-column`} checked={column === c} onChange={() => pickColumn(c)} />
                        <span>{COLUMN_LABEL[c]}</span>
                      </label>
                    ))}
                  </div>
                  {column !== "backlog" && (
                    <>
                      <label className={`auto-check${autoStart ? "" : " need"}`}>
                        <input type="checkbox" checked={autoStart} onChange={(e) => setAutoStart(e.target.checked)} />
                        <span>Let the work start by itself</span>
                      </label>
                      <div className="auto-hint">{autoStart
                        ? `Anyone who can write in ${svc} can start work here.`
                        : `Needed for ${COLUMN_LABEL[column]}. Without it, pick Backlog.`}</div>
                    </>
                  )}
                </div>
              </div>

              <div className="auto-field">
                <FieldHead label="Put it in" help={partOf
                  ? `Each new ticket becomes a task of that feature, in its Tasks tab, not its own card. ${autoStart && column !== "backlog"
                    ? "It starts right away."
                    : "It waits until you or the main ticket start it (pick Planning or Ready to start it right away)."} The main chat hears only when a task needs you, is blocked, failed or hit the usage limit. If the main ticket is in Done, each new task moves it back to Review.`
                  : "Each new ticket gets its own card on the board. Pick a feature to make them its tasks instead."} />
                <div className="auto-val auto-where">
                  <FeaturePicker tickets={tickets} value={partOf} saved={loop?.partOf ? { id: loop.partOf, title: loop.partOfTitle ?? null } : undefined} onChange={setPartOf} maker="automation" ariaLabel="Where each new ticket goes" />
                </div>
              </div>

              <div className="auto-field">
                <FieldHead label="Each ticket" id={`${ids}-each`} help={askOn
                  ? "Your teammate looks at each new item first and decides whether it needs a ticket (a small cost per new item). Quiet checks cost nothing."
                  : `Free. ${"{{title}}"}, ${"{{link}}"} and ${"{{service}}"} are filled in, and the item's own text is added below, marked as copied from ${svc}.`} />
                <div className="auto-val">
                  <div className="auto-seg" role="radiogroup" aria-labelledby={`${ids}-each`}>
                    <label className={askOn ? "" : "on"}>
                      <input type="radio" name={`${ids}-ask`} checked={!askOn} onChange={() => setAskOn(false)} />
                      <span>Template</span>
                    </label>
                    <label className={askOn ? "on" : ""}>
                      <input type="radio" name={`${ids}-ask`} checked={askOn} onChange={() => setAskOn(true)} />
                      <span>Ask your teammate first</span>
                    </label>
                  </div>
                  {askOn ? (
                    <textarea rows={4} value={askPrompt} onChange={(e) => setAskPrompt(e.target.value)} aria-label="What your teammate should make tickets for"
                      placeholder="e.g. Skip questions and duplicates. Make a ticket for bugs, with the steps to reproduce." />
                  ) : (
                    <textarea rows={4} value={instructions} onChange={(e) => setInstructions(e.target.value)} aria-label="Ticket text" />
                  )}
                </div>
              </div>
            </>
          )}

          {tab === "last" && loop && <LastCheck loop={loop} busy={busy} onCheck={checkNow} onOpenTicket={onOpenTicket} />}

          {tab === "how" && (
            <>
              {newer !== null && held ? (
                <div className="mcp-msg auto-changed" role="status">
                  <p>The script changed while this was open. Below is the text from before; Save keeps that one.</p>
                  <button type="button" className="btn" disabled={saving} onClick={() => showNewer(newer)}>Show the new version</button>
                </div>
              ) : changed ? <div className="mcp-msg auto-changed" role="status">The script file changed since it was saved. Read it below; Save runs this version from now on.</div>
                : swapped && <div className="mcp-msg auto-changed" role="status">The script changed while this was open. This is the new version.</div>}
              <div className="auto-field">
                <FieldHead label="Connections" help="The services the script may call. Connect new ones in Connections." />
                <div className="auto-val">
                  <div className="auto-conns">
                    {usable.map((p) => (
                      <label key={p.id} className={`auto-conn${passIds.includes(p.id) ? " on" : ""}`}>
                        <input type="checkbox" checked={passIds.includes(p.id)} onChange={() => togglePass(p.id)} /> {p.name}
                        {p.status !== "connected" && <span className="badge blocked">needs connecting</span>}
                      </label>
                    ))}
                    {!usable.length && <span className="muted small">None yet.</span>}
                    <button type="button" className="link-btn" onClick={onOpenConnections}>Connections…</button>
                  </div>
                </div>
              </div>
              <div className="auto-field">
                <FieldHead label="Check script" htmlFor={`${ids}-script`} help={<>
                  It prints one JSON item per line: <code>{`{"id": "...", "title": "...", "text": "...", "link": "..."}`}</code>. Only id and title are required.
                  Give items about the same thing the same <code>thread</code> (for example the issue a comment is on): the first one makes a ticket, later ones go into that ticket.
                  It reaches a connection with <code>ckanban call &lt;name&gt; &lt;tool&gt; '&lt;json&gt;'</code>.
                </>} />
                <div className="auto-val">
                  <div ref={readNote} role="status">{added && <div className="mcp-msg">Read the script: it will run with this connection.</div>}</div>
                  <textarea id={`${ids}-script`} rows={9} className="mono auto-script" value={script} onChange={(e) => { clearTest(); setScript(e.target.value); }} spellCheck={false} />
                  <div className="auto-line">
                    <button type="button" className="btn" disabled={!!busy || !canTest} onClick={runTest}
                      aria-describedby={!canTest ? `${ids}-note` : undefined}>
                      {busy === "test" ? "Testing…" : "Test"}
                    </button>
                    {test && <span role="status" className={`small ${test.error ? "danger-text" : "muted"}`}>{test.error ? test.error : `Found ${test.found} item${test.found === 1 ? "" : "s"}`}</span>}
                  </div>
                  {test && test.items.length > 0 && <ul className="auto-found">{test.items.map((i) => <li key={i.id}>{i.title}</li>)}</ul>}
                  {test?.stderr.trim() && <details className="mcp-details"><summary>Error output</summary><pre>{test.stderr}</pre></details>}
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      </fieldset>
      <div className="auto-foot">
        <span id={`${ids}-note`} className={`auto-foot-note${err || testError ? " err" : note ? "" : !busy && reason ? " why" : " idle"}`} role="status">{footNote}</span>
        {!phone && loop && <fieldset disabled={saving} style={{ display: "contents" }}>
          {otherBoards.length > 0 && (
            <Select<string> value="" ariaLabel="Copy to another board" options={otherBoards.map((b) => ({ value: b.slug, label: b.name }))}
              renderValue={() => "Copy to board…"} onChange={copyTo} />
          )}
          <button type="button" className="btn ghost danger" onClick={() => setConfirm(true)}>Delete</button>
        </fieldset>}
        <SaveButton busy={saving} disabled={!!busy || !!blocker} title={blocker ?? undefined}>{changed ? "Save this version" : "Save"}</SaveButton>
      </div>
      {confirm && loop && <DeleteLoop slug={slug} loop={loop} onCancel={() => setConfirm(false)} onDeleted={onDeleted} />}
    </form>
  );
}

/** The Last check tab: Check now, new and skipped items, and the ones that were already there folded into one line. */
function LastCheck({ loop, busy, onCheck, onOpenTicket }: { loop: Loop; busy: string | null; onCheck?: () => void; onOpenTicket: (id: string) => void }) {
  const { shown, first, seen } = groupLastItems(loop.lastItems);
  const canCheck = loop.state === "ok" && loop.enabled;
  return (
    <div className="auto-last">
      <div className="auto-lhead">
        <b>{loop.lastCheckedAt ? `Checked ${timeAgo(loop.lastCheckedAt)}` : "Not checked yet"}</b>
        {onCheck && <button type="button" className="btn" disabled={!!busy || !canCheck} onClick={onCheck}>{busy === "check" ? "Checking…" : "Check now"}</button>}
      </div>
      {!loop.enabled && <div className="auto-hint">It's off, so it doesn't check. Switch it on and save first.</div>}
      {!loop.lastItems.length && !loop.lastError && canCheck && (
        <div className="auto-hint">{loop.lastCheckedAt ? "The last check found nothing." : "The first check notes what is already there; it makes no tickets."}</div>
      )}
      {shown.length > 0 && <ul className="auto-items">{shown.map((i) => <ItemRow key={i.id} item={i} onOpenTicket={onOpenTicket} />)}</ul>}
      {first.length > 0 && (
        <Folded items={first} text={first.length === 1 ? "was already there when it started, so it didn't become a ticket." : "were already there when it started, so they didn't become tickets."} />
      )}
      {seen.length > 0 && <Folded items={seen} text={seen.length === 1 ? "was already known from an earlier check, so it didn't become a new ticket." : "were already known from earlier checks, so they didn't become new tickets."} />}
      {loop.lastFound > loop.lastItems.length && <div className="auto-hint auto-more">and {loop.lastFound - loop.lastItems.length} more</div>}
    </div>
  );
}

function ItemRow({ item: i, onOpenTicket }: { item: SeenItem; onOpenTicket?: (id: string) => void }) {
  return (
    <li className="auto-li">
      {i.id.length <= 20 && <span className="auto-li-key" title={i.id}>{i.id}</span>}
      {i.link ? <a className="auto-li-title" href={i.link} target="_blank" rel="noreferrer" title={i.title}>{i.title}</a>
        : <span className="auto-li-title" title={i.title}>{i.title}</span>}
      {i.state === "new" && <span className="auto-tag">ticket made</span>}
      {i.state === "added" && <span className="auto-tag">added to its ticket</span>}
      {i.state === "waiting" && <span className="auto-tag skip">waiting</span>}
      {(i.state === "new" || i.state === "added" || i.state === "waiting") && i.ticketId && onOpenTicket && (
        <button type="button" className="link-btn" onClick={() => onOpenTicket(i.ticketId!)}>Open ticket</button>
      )}
      {i.state === "skipped" && <span className="auto-tag skip">Your teammate skipped: {i.note ?? "no ticket"}</span>}
      {(i.state === "new" || i.state === "added" || i.state === "waiting") && i.note && <span className="auto-tag skip">{i.note}</span>}
    </li>
  );
}

/** "11 were already there…" with Show items / Hide items. */
function Folded({ items, text }: { items: SeenItem[]; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="auto-fold">
        <span className="auto-fold-n">{items.length}</span>
        <span className="auto-fold-text">{text}</span>
        <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{open ? "Hide items" : "Show items"}</button>
      </div>
      {open && <ul className="auto-items">{items.map((i) => <ItemRow key={i.id} item={i} />)}</ul>}
    </>
  );
}

/**
 * An automation this version can't run (saved by an older test version or a newer ckanban): only what is wrong, and
 * Switch off / Delete. It reads no other field, since an old file may not have them.
 */
function UnsupportedLoop({ slug, loop, phone, onBack, onSaved, onDeleted }: {
  slug: string; loop: Loop; phone: boolean; onBack: () => void; onSaved: () => Promise<void>; onDeleted: () => void | Promise<void>;
}) {
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="auto-form">
      {phone && <PhoneBar title={loop.name} onBack={onBack} />}
      <div className="auto-scroll">
        <div className="auto-top">
          <div className="auto-title"><b className="auto-name static">{loop.name}</b></div>
          <div className="mcp-msg">{(loop.problems ?? []).map((p) => <div key={p}>{p}</div>)}</div>
        </div>
      </div>
      <div className="auto-foot">
        <span className={`auto-foot-note${err ? " err" : " idle"}`} role="status">{err}</span>
        {loop.enabled && (
          <button className="btn" disabled={busy} onClick={async () => {
            setBusy(true);
            try {
              await api.updateLoop(slug, loop.id, { enabled: false });
              await onSaved();
            } catch (e: any) {
              setErr(e.message);
            } finally {
              setBusy(false);
            }
          }}>Switch off</button>
        )}
        <button className="btn ghost danger" onClick={() => setConfirm(true)}>Delete</button>
      </div>
      {confirm && <DeleteLoop slug={slug} loop={loop} onCancel={() => setConfirm(false)} onDeleted={onDeleted} />}
    </div>
  );
}

function DeleteLoop({ slug, loop, onCancel, onDeleted }: { slug: string; loop: Loop; onCancel: () => void; onDeleted: () => void | Promise<void> }) {
  return (
    <ConfirmDialog title={`Delete ${loop.name}?`} confirmLabel="Delete" busyLabel="Deleting…" onCancel={onCancel}
      onConfirm={async () => {
        await api.deleteLoop(slug, loop.id);
        await onDeleted();
      }}>
      <p>It stops checking. Tickets it already made stay on the board.</p>
    </ConfirmDialog>
  );
}
