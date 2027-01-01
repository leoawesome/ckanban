// The shared ticket's chat, as someone the owner let in sees it: the board's own rows (chat/) to read, their messages in
// between, and a box whose messages wait for the owner. Built from the pieces instead of the board's Chat.tsx, whose
// work (queue, stop, rewind, cards that change the board) is all the owner's.
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { api as board, subscribe, type OutputFile, type ShareMessage } from "../../lib/api";
import { BellIcon, CheckIcon, ClockIcon, CloseIcon, FileCodeIcon } from "../../components/icons";
import { tapFailed } from "../../components/tapFailed";
import { TicketText } from "../../components/TicketText";
import { toast } from "../../components/toast";
import { useChatFollow } from "../../hooks/useChatFollow";
import { useNow } from "../../hooks/useNow";
import { usePersistentState } from "../../hooks/usePersistentState";
import { useMedia } from "../../hooks/usePhone";
import { authorName, useOwnerName } from "../../hooks/botNames";
import { formKey } from "../../lib/drafts";
import { enterSends } from "../../lib/enterSends";
import { useImagePaste } from "../../lib/imagePaste";
import { liveView } from "../../lib/liveReply";
import { liveProgress } from "../../lib/pendingBubbles";
import { downloadFile } from "../../lib/share";
import { fullTime, timeAgo } from "../../lib/time";
import { avatarColor } from "../avatar/avatar";
import { AgentRows } from "../chat/AgentRow";
import { ChatComposer } from "../chat/ChatComposer";
import { CARDS, ChatFiles, group, speaker, UserText, WakeNote } from "../chat/ChatParts";
import { jumpAfterScroll } from "../chat/chatFollow";
import { laterCounts } from "../chat/chatMemo";
import { chatTimeline, huddleRuns, placeByTime } from "../chat/chatTurns";
import { ChatTeammate, LetterAvatar, ReplyActions, ReplyAnnouncer, StepsLine, TimeDivider, Turn, useWorkingRing, WorkingRow } from "../chat/ConvTurn";
import { guestParts, GuestPartView, useGuests } from "../chat/GuestTurn";
import { JumpLatest } from "../chat/JumpLatest";
import { ToolRows } from "../chat/ToolRows";
import { Markdown } from "../chat/Transcript";
import { TryItCard } from "../chat/TryItCard";
import { WorkflowBlocks } from "../chat/WorkflowBlock";
import { filesByReply } from "../files/fileCards";
import { recentOutputs } from "../files/outputsOnce";
import { ReadHuddle } from "../huddle/HuddleDigest";
import { OwnBubble, PersonTurn } from "../share/PersonMessage";
import { entryMessages, needsOlder, shareRows } from "../share/shareRows";
import { clock } from "../share/shareText";
import type { MessageList } from "../share/useShareActions";
import { closedHere } from "../family/family";
import { LiveTabCard } from "../ticket/LiveTabCard";
import { formStates } from "../ticket/questionForms";
import { QuestionsForm } from "../ticket/QuestionsForm";
import { blankReply, replyText } from "../ticket/simplifyText";
import type { SharedTicket, ShareClient } from "./api";
import { ownerDecides, noteFor, splitFiles } from "./pageText";
import { SharedKeys } from "./SharedKeys";
import { useConversation } from "./useConversation";

type Block = ReturnType<typeof group>[number];

/** What writing needs; a task's chat has none (it is read only). */
export interface Say {
  client: ShareClient;
  list: MessageList & { add: (got: ShareMessage[]) => void };
  me: { id: string; name: string; auto?: boolean };
  /** The page can't reach the owner's computer. */
  off: boolean;
  draftKey: string;
  /** Where the page remembers that they closed the hello box. */
  helloKey: string;
}

export function SharedChat({ slug, ticket, ai, owner, phone, say, hello, foot, mate, onOutput }: {
  slug: string; ticket: SharedTicket;
  /** The id of the teammate at the ticket's desk; null: nobody sits there. */
  mate: string | null;
  /** Who works on the ticket, as "@pip". */
  ai: string; owner: string; phone: boolean; say: Say | null;
  /** What the page is: right above the message box until they write or close it, then first in the log. */
  hello?: ReactNode;
  /** In the message box's place. */
  foot?: ReactNode;
  onOutput: (name: string) => void;
}) {
  const running = !!ticket.running;
  const { page, entries, error, again, live, waiting, earlier, loadEarlier } = useConversation(slug, ticket.id, running);
  const guests = useGuests(slug, ticket);
  const botName = useOwnerName();
  const log = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const [jump, setJump] = useState<{ fresh: boolean } | null>(null);
  const { stickToBottom, noteScroll, endOf } = useChatFollow(log, () => setJump({ fresh: true }));
  const toBottom = () => { const el = log.current; if (!el) return; stickToBottom.current = true; el.scrollTop = endOf(el); setJump(null); };
  useNow();

  // "Load earlier" adds rows above: what is being read stays where it is.
  const from = useRef<{ start: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = log.current;
    if (!el || !page) return;
    const was = from.current;
    if (was && page.start < was.start && !stickToBottom.current) el.scrollTop += el.scrollHeight - was.height;
    from.current = { start: page.start, height: el.scrollHeight };
  });

  const messages = say?.list.messages ?? NO_MESSAGES;
  const older = say?.list.older;
  useEffect(() => { if (older && needsOlder(messages, entries)) older(); }, [messages, entries, older]);

  const [files, setFiles] = useState<OutputFile[]>([]);
  useEffect(() => {
    let on = true;
    const load = () => void recentOutputs(slug, ticket.id, 2000).then((f) => { if (on) setFiles(f); }, () => {});
    load();
    const off = subscribe((e) => { if (e.type === "ticket.updated" && e.profile === slug && e.ticket.id === ticket.id) load(); });
    return () => { on = false; off(); };
  }, [slug, ticket.id]);
  const cards = useMemo(() => filesByReply(entries, files), [entries, files]);

  const blocks0 = useMemo(() => group(entries), [entries]);
  const streaming = !!live || waiting.length > 0;
  const { blocks, layout, deferredAt } = chatTimeline<Block>(blocks0, speaker,
    (b) => b.kind === "entry" && b.e.role === "assistant" && b.e.kind === "text" && !b.e.commandOutput && !!replyText(b.e.text), streaming, undefined,
    (b) => b.kind === "entry" && blankReply(b.e, !!cards.get(b.e.uuid)?.length));
  const blockAts = blocks.map((b) => (b.kind === "entry" ? b.e : b.items[0]).at ?? "");
  const place = page && { start: page.start };
  const ready = page !== null && (!say || say.list.loaded);
  const peopleAt = placeByTime(shareRows(messages, entries), blockAts, place, ready);
  const guestAt = placeByTime(guestParts(guests.turns), blockAts, place, ready);
  const triesAt = placeByTime(ticket.tryIts ?? [], blockAts, place, ready);

  // A huddle's messages with nothing shown between them are one box, as in the owner's chat.
  const huddleBoxes = huddleRuns(blocks, (i) => i === deferredAt || !!layout[i].divider || triesAt.has(i) || guestAt.has(i) || !!peopleAt.get(i)?.some((r) => r.kind === "message"),
    (b) => b.kind !== "entry" || (b.e.kind === "board" ? !!(b.e.wake || b.e.text) : !blankReply(b.e, !!cards.get(b.e.uuid)?.length)));

  const [helloShut, setHelloShut] = usePersistentState<boolean>(say?.helloKey ?? null, () => false, (v) => !v, (v) => typeof v === "boolean");
  // Too low for it beside the message box (a phone held sideways, the keyboard open): it stays in the log.
  const low = useMedia("(max-height: 500px)");
  // Known only once their messages are here, so the box doesn't jump.
  const helloAt = !hello ? null : helloShut || low ? "log" : !say?.list.loaded ? null : messages.some((m) => m.from === say.me.id) ? "log" : "box";
  const helloBox = (shut: ReactNode) => <div className={shut ? "shp-hello new" : "shp-hello"}>{hello}{shut}</div>;

  const openForms = formStates(entries, false, new Set(closedHere(ticket)));
  const { lastKeys } = useMemo(() => laterCounts(entries), [entries]);
  const lastBlock = blocks0.at(-1)?.kind;
  const lastOwner = blocks.findLastIndex((b) => speaker(b) === "user");
  const { stepsLive, workingRow } = liveProgress({ running, streaming, lastBlock, userAfter: lastOwner >= 0 && lastOwner === blocks.length - 1, waitingOn: false, stalled: false });
  useWorkingRing(log, running || !!live);
  const activity = ticket.lastActivity ?? null;

  const drawMessage = (m: ShareMessage) => (say && m.from === say.me.id
    ? <Own key={m.id} m={m} say={say} owner={owner} ai={ai} />
    : <PersonTurn key={m.id} from={{ name: m.from === "owner" ? owner : m.name, color: m.from === "owner" ? "owner" : m.color }} at={m.at} text={m.text} files={m.files}
        sub={m.state === "direct" ? "only for you" : m.state === "waiting" ? `waiting for ${owner}` : m.form ? "answers the questions" : undefined} />);

  const peer = (seed: string) => ({ "--peer": avatarColor(seed) }) as CSSProperties;
  const drawEntry = (b: Extract<Block, { kind: "entry" }>, i: number) => {
    const e = b.e;
    const l = layout[i];
    if (e.kind === "board") {
      if (e.wake) return <WakeNote entry={e} old={false} />;
      return e.text ? <div className="chat-note"><TicketText text={e.text} />{e.at && <span title={fullTime(e.at)}> · {timeAgo(e.at)}</span>}</div> : null;
    }
    if (e.huddleId) {
      const run = huddleBoxes.get(b) ?? [e];
      return run.length ? <ReadHuddle entries={run} /> : null;
    }
    if (e.share?.ids.length) {
      const list = entryMessages(e, messages);
      if (list) return <>{list.map(drawMessage)}</>;
      return <PersonTurn from={{ name: owner, color: "owner" }} at={e.at} text={e.text} files={[]} />;
    }
    const other = e.peer?.ticketId ? { seed: e.peer.ticketId, name: e.peer.title || "Another ticket", sub: "another ticket" }
      : e.peer?.automation ? { seed: `automation:${e.peer.automation}`, name: e.peer.automation, sub: "automation" }
      : e.peer?.outside ? { seed: "outside", name: e.peer.outside, sub: "outside the board" } : null;
    if (other) {
      return (
        <Turn start={l.start} at={e.at} className="peer-turn" style={peer(other.seed)} avatar={<LetterAvatar seed={other.seed} name={other.name} />} name={other.name} sub={other.sub}>
          <div className="peer-bubble"><Markdown text={e.text.split("<ckanban-context")[0].trim()} /></div>
        </Turn>
      );
    }
    if (e.role === "user") {
      return <OwnerSays name={owner} at={e.at}><UserText text={e.text} commands={null} command={e.command} /></OwnerSays>;
    }
    if (e.commandOutput) return <div className="conv-msg assistant command-output"><Markdown text={e.text} /></div>;
    const text = replyText(e.text);
    const own = !b.card || !text;
    const mine = own ? cards.get(e.uuid) : undefined;
    if (!b.card && blankReply(e, !!mine?.length)) return null;
    const asks = b.card ? CARDS.filter((k) => e[k] && k !== "questions" && k !== "keys") : [];
    return (
      <Turn start={l.start} at={e.at} entry={own ? e.uuid : undefined}>
        {!b.card && text && <div className="reply-text"><Markdown text={text} drafts /></div>}
        {!b.card && text && <ReplyActions text={() => text} newest={i === blocks.length - 1} lastOfTurn={l.lastReply} />}
        {b.card && e.questions && drawForm(e.uuid, b.index, e.questions)}
        {b.card && e.keys && <SharedKeys uuid={e.uuid} ask={e.keys} card={ticket.keyCards?.[e.uuid]} old={lastKeys > b.index} client={say?.client ?? null} off={!!say?.off} ai={ai} owner={owner} />}
        {asks.map((k) => <div key={k} className="shp-decides" role="note">{ownerDecides(k, ai, owner)}</div>)}
        {own && e.mockups && (
          <div className="chat-mockups">
            {e.mockups.map((m) => <button key={m} type="button" className="chat-mockup" onClick={() => onOutput(`mockups/${m}`)} title="Preview in the Outputs tab"><FileCodeIcon size={14} /> Mockup <b>{m}</b></button>)}
          </div>
        )}
        {!!mine?.length && (
          <ChatFiles files={mine} canCopy={false} pictureUrl={(f) => `${board.outputUrl(slug, ticket.id, f.name)}?v=${encodeURIComponent(f.updatedAt)}`}
            onOpen={onOutput} onMore={onOutput} onCopy={() => {}} onDownload={(n) => downloadFile(slug, ticket.id, n)} />
        )}
      </Turn>
    );
  };

  const loadMockup = useMemo(() => (m: string) => board.outputText(slug, ticket.id, m.startsWith("mockups/") ? m : `mockups/${m}`), [slug, ticket.id]);
  function drawForm(entry: string, index: number, questions: NonNullable<(typeof entries)[number]["questions"]>) {
    const f = openForms.get(index) ?? { state: "answered" as const };
    // A filled-in form is a message that waits like any other; until the AI has it the form shows what was answered.
    const sent = f.state === "open" ? messages.findLast((m) => m.form === entry && m.state !== "skipped") : undefined;
    return (
      <QuestionsForm questions={questions} answered={f.state === "answered" || !!sent} answer={sent?.text ?? (f.state === "answered" && f.by !== undefined ? entries[f.by]?.text : undefined)}
        replaced={f.state === "replaced" ? f : undefined} closed={f.state === "closed"} replied={f.state === "replied"}
        disabled={!say || say.off || running} storageKey={f.state === "open" && say ? formKey(slug, ticket.id, f.key) : undefined}
        onSubmit={async (text) => {
          if (!say) return;
          try {
            const { message } = await say.client.say({ text, form: entry, requestId: crypto.randomUUID() });
            say.list.add([message]);
            toast(`${owner} has your answers`, { tone: "ok" });
          } catch (e) { tapFailed(e, "send your answers"); }
        }} loadMockup={loadMockup} />
    );
  }

  const row = (b: Block, i: number) => {
    const first = b.kind === "entry" ? b.e : b.items[0];
    return (
      <Fragment key={b.kind === "entry" && b.card ? `${first.uuid}-card` : first.uuid}>
        {beside(i)}
        {layout[i].divider && <TimeDivider label={layout[i].divider!} />}
        {b.kind === "tools" ? (
          <Turn start={layout[i].start} at={first.at}>
            <StepsLine items={b.items} live={i === blocks.length - 1 ? stepsLive : false} activity={activity}>
              <ToolRows slug={slug} ticketId={ticket.id} live={running} items={b.items.map((t) => ({ key: t.uuid, label: t.text, toolUseId: t.toolUseId, error: t.error }))} />
            </StepsLine>
          </Turn>
        ) : b.kind === "agents" ? <Turn start={layout[i].start} at={first.at}><AgentRows slug={slug} ticketId={ticket.id} items={b.items} old={false} /></Turn>
          : b.kind === "workflows" ? <Turn start={layout[i].start} at={first.at}><WorkflowBlocks slug={slug} ticketId={ticket.id} items={b.items} old={false} /></Turn>
          : drawEntry(b, i)}
      </Fragment>
    );
  };
  const beside = (i: number) => (
    <>
      {triesAt.get(i)?.map((t) => <TryItCard key={`try-${t.at}`} item={t} outputs={files} />)}
      {guestAt.get(i)?.map((p) => <GuestPartView key={`${p.turn.id}-${p.part}`} p={p} ticketAi={ai} load={guests.answers} />)}
      {peopleAt.get(i)?.map((r) => (r.kind === "message" ? drawMessage(r.m) : null))}
    </>
  );
  const last = blocks.at(-1);
  let tail = !!last && speaker(last) === "claude";
  const tailStart = () => { const start = !tail; tail = true; return start; };
  const writing = (text: string, key: string, busy: boolean) => {
    const v = liveView(text);
    if (!v.text && !v.preparing) return null;
    return (
      <Turn key={key} start={tailStart()} className="live">
        <div aria-busy={busy || undefined}>
          {v.text && <div className={`reply-text${busy ? " writing" : ""}`}><Markdown text={v.text} drafts /></div>}
          {v.preparing && <div className="preparing-line"><span className="live-action">{v.preparing}</span></div>}
        </div>
      </Turn>
    );
  };

  return (
    <ChatTeammate.Provider value={mate ? { handle: mate, name: authorName(botName, mate) } : null}>
      <LiveTabCard slug={slug} ticketId={ticket.id} running={running} />
      <div className="chat ticket-chat">
        <div className="chat-log" data-conversation={entries.length ? "" : undefined} ref={log} role="log" aria-live="off" aria-label="Conversation"
          onScroll={(e) => { const { gap, movedUp } = noteScroll(e.currentTarget); setJump((j) => jumpAfterScroll(gap, j, movedUp)); }}>
          {helloAt === "log" && helloBox(null)}
          {page === null && !error && <div className="muted"><span className="spinner" /> Loading the conversation…</div>}
          {error && <div className="banner error inline load-error" role="alert">Couldn't load the conversation: {error} <button type="button" className="link-btn" onClick={again}>Retry</button></div>}
          {page && page.start > 0 && <button type="button" className="btn ghost small load-earlier" onClick={() => void loadEarlier()} disabled={earlier}>{earlier ? "Loading…" : `Load earlier (${page.start} more)`}</button>}
          {page && !entries.length && !messages.length && !running && <p className="chat-note">{say ? "No conversation yet." : "This task hasn't started yet."}</p>}
          {blocks.slice(0, deferredAt).map(row)}
          {beside(blocks.length)}
          {waiting.map((h) => writing(h.text, `held-${h.at}`, false))}
          {live && writing(live, "live", true)}
          {blocks.slice(deferredAt).map((b, i) => row(b, deferredAt + i))}
          {workingRow && <WorkingRow start={tailStart()} startedAt={ticket.runStartedAt} activity={activity} />}
          <ReplyAnnouncer live={!!live} />
        </div>
        <div className="chat-jump">{jump && <JumpLatest fresh={jump.fresh} onClick={toBottom} />}</div>
        {helloAt === "box" && helloBox(
          <button type="button" className="icon-btn" aria-label="Close this explanation" onClick={() => { setHelloShut(true); if (!phone) box.current?.focus(); }}><CloseIcon size={16} /></button>,
        )}
        {say ? <Box say={say} target={box} phone={phone} owner={owner} ai={ai} onSent={toBottom} /> : foot}
      </div>
    </ChatTeammate.Provider>
  );
}

const NO_MESSAGES: ShareMessage[] = [];

/** The owner's words to the AI, on the left: here the reader is on the right. */
function OwnerSays({ name, at, children }: { name: string; at: string; children: ReactNode }) {
  return <PersonTurn from={{ name, color: "owner" }} at={at} text="" files={[]} body={children} />;
}

/** The reader's own message with where it is now, and a reminder while it waits. */
function Own({ m, say, owner, ai }: { m: ShareMessage; say: Say; owner: string; ai: string }) {
  const [busy, setBusy] = useState(false);
  const n = noteFor(m, owner, ai, clock);
  const remind = async () => {
    setBusy(true);
    try {
      const { message } = await say.client.remind(m.id);
      say.list.add([message]);
      toast(`${owner} got another alert`, { tone: "ok" });
    } catch (e) { tapFailed(e, `remind ${owner}`); } finally { setBusy(false); }
  };
  return (
    <OwnBubble m={m} note={<span className={n.ok ? "person-note ok" : "person-note"}>{n.ok ? <CheckIcon size={12} aria-hidden /> : n.waits ? <ClockIcon size={12} aria-hidden /> : null}{n.text}</span>}>
      {n.waits && <button type="button" className="btn ghost shp-remind" disabled={busy || say.off} onClick={() => void remind()}><BellIcon size={14} aria-hidden /> Remind {owner}</button>}
    </OwnBubble>
  );
}

function Box({ say, target, phone, owner, ai, onSent }: { say: Say; target: React.RefObject<HTMLTextAreaElement>; phone: boolean; owner: string; ai: string; onSent: () => void }) {
  const [draft, setDraft] = usePersistentState<string>(say.draftKey, () => "", (v) => !v, (v) => typeof v === "string");
  const [sending, setSending] = useState(false);
  const images = useImagePaste(setDraft, "inline", { key: say.draftKey, text: draft, target });
  // The same tap tried again after a lost answer is the same message.
  const attempt = useRef<{ draft: string; id: string } | null>(null);
  useLayoutEffect(() => {
    const el = target.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [draft]);
  const send = async () => {
    const { text, files } = splitFiles(draft);
    if ((!text && !files.length) || sending || say.off || images.uploading || images.interrupted) return;
    if (attempt.current?.draft !== draft) attempt.current = { draft, id: crypto.randomUUID() };
    setSending(true);
    try {
      const { message } = await say.client.say({ text, ...(files.length ? { files } : {}), requestId: attempt.current.id });
      attempt.current = null;
      say.list.add([message]);
      setDraft("");
      requestAnimationFrame(onSent);
    } catch (e) {
      tapFailed(e, "send it");
    } finally {
      setSending(false);
    }
  };
  return (
    <ChatComposer images={images} target={target} running={false} stopping={false} onStop={() => {}} onSend={() => void send()} sendOff={sending || say.off}
      phone={phone} draft={draft} setDraft={setDraft} hint={null} context={null}
      field={{
        placeholder: say.off ? `${owner}'s computer is offline` : `Write to ${ai} or @${owner}`, "aria-label": `Message for ${ai} or ${owner}`, disabled: say.off, maxLength: 20_000,
        onKeyDown: (e) => { if (!phone && enterSends(e)) { e.preventDefault(); if (!e.repeat) void send(); } },
      }} />
  );
}
