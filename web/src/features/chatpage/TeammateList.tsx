import { DndContext, DragOverlay, MouseSensor, useDraggable, useDroppable, useSensor, useSensors, type CollisionDetection } from "@dnd-kit/core";
import { boxKey, sharedLabel, useBox } from "../board/sharedDraft";
import { createContext, useContext, Fragment, useState, type ReactNode } from "react";
import { afterBackSteps } from "../../app/backEntry";
import { ChevronDownIcon, GearIcon, PlusIcon, StarIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { toast } from "../../components/toast";
import { api, type PageChat, type PageQuestion, type PageTicket } from "../../lib/api";
import { reducedMotion } from "../../lib/motion";
import { fullTime, plainPreview } from "../../lib/time";
import { AllTicketsRow } from "./TicketsLine";
import { Line } from "../team/TeammatePage";
import { BotEditor } from "../team/BotProfile";
import { byBoard, newReply, oneLine, rowTime } from "./chatRows";
import { makeMain } from "./makeMain";
import { defaultTitle, modelWords } from "./modelWords";
import { MateFace } from "./TicketRows";
import { askWords, countGroups, countsFor, inGroup, needsText, pausedItself, STATE_WORDS, worksOn } from "./ticketWords";
import type { ChatPageData } from "./useChatPage";
import { asking, useQuestionList } from "./useQuestions";
import { useSteady } from "./useSteady";

/** What stands in bold before a row's last message, in its own colour. */
interface RowStatus { kind: "needs" | "check" | "working" | "done" | "rest"; words: string }

const DONE: RowStatus = { kind: "done", words: STATE_WORDS.done };

/** How a ticket is now, in a row whose last line is about it. Not what `leadWords` counts: a ticket that needs the user or runs
 *  counts with one teammate, and only that one's row says so. */
function ticketStatus(t: PageTicket): RowStatus | null {
  if (pausedItself(t)) return { kind: "rest", words: "Paused" };
  switch (t.state) {
    case "check": return { kind: "check", words: STATE_WORDS.check };
    case "done": return DONE;
    case "snoozed": case "waiting": return { kind: "rest", words: STATE_WORDS[t.state] };
    default: return null;
  }
}

/** The last thing said, in one line; nothing yet: what the teammate does. The board's own line names its ticket, with how that
 *  is now (`tickets`: the page's list). One missing there needs nobody any more, whatever the board said then. */
export function lastLine({ last, does }: PageChat, tickets: PageTicket[] | null): { text: string; status: RowStatus | null } {
  const plain = (text: string) => ({ text, status: null });
  if (!last) return plain(does || "No messages yet");
  if (last.from === "you") return plain(`You: ${plainPreview(last.text)}`);
  if (last.from === "teammate") return plain(oneLine(last.text));
  if (last.what === "reminder") return { text: last.text, status: { kind: "rest", words: "Reminder" } };
  const now = tickets?.find((x) => x.board === last.board && x.id === last.ticketId);
  return { text: last.text, status: now ? ticketStatus(now) : last.what === "done" ? DONE : null };
}

/** What the newest of the things that need the user asks: the row says it instead of the last message. Null: nothing waits. */
function askNow(c: PageChat, tickets: PageTicket[] | null, questions: PageQuestion[], mates?: ReadonlySet<string>): string | null {
  const all = [
    ...questions.map((q) => ({ at: q.at, text: q.question })),
    ...(tickets ?? []).filter((t) => inGroup(t) === "needs" && countsFor(t, c.bot, mates)).map((t) => ({ at: t.at ?? "", text: askWords(t) ?? t.title ?? "" })),
  ];
  return all.reduce<(typeof all)[number] | null>((a, b) => (a && a.at >= b.at ? a : b), null)?.text || null;
}

interface Mates {
  page: ChatPageData;
  /** The chat showing. */
  chat: PageChat | null;
  /** For "1 needs you", the tickets this chat handed out (`countsFor`), for the dot and "2 working", those the teammate itself is on (`worksOn`), and for how the last line's ticket is now. */
  tickets: PageTicket[] | null;
  onPick: (bot: string) => void;
}

const count = (n: number) => n > 99 ? "99+" : n;

/** Its row gets the green dot: a new reply in a chat that isn't open. With news the red count alone says that something waits. */
const unread = (c: PageChat, open: boolean) => !open && c.fresh === 0 && newReply(c);

/** "Wren", "Wren and Moss", "Wren, Moss and Rosa". */
const names = (l: string[]) => l.length > 1 ? `${l.slice(0, -1).join(", ")} and ${l.at(-1)}` : l.join("");

/** What the button to the teammates says about the chats that aren't open: how much news they have, else that one of them
 *  answered. `mark`: the red count or the green dot; `words`: the same for a screen reader. */
export function othersNews(chats: PageChat[], open: PageChat | null) {
  const others = chats.filter((c) => c.bot !== open?.bot);
  const news = others.reduce((n, c) => n + c.fresh, 0);
  if (news) return { mark: <span className="chatp-fresh">{count(news)}</span>, words: `. ${news} new from others` };
  const replied = others.filter((c) => unread(c, false)).map((c) => c.label);
  return replied.length ? { mark: <span className="chatp-newreply" />, words: `. New reply from ${names(replied)}` } : { mark: null, words: "" };
}

/** "Needs you", "2 need you", "Working", "2 working". Needing the user wins, and both win over the last line's own status. */
function leadWords(needs: number, working: number): RowStatus | null {
  if (needs) return { kind: "needs", words: needs === 1 ? STATE_WORDS.asks : needsText(needs) };
  return working ? { kind: "working", words: working === 1 ? STATE_WORDS.working : `${working} working` } : null;
}

const onTickets = (n: number) => `on ${n} ${n === 1 ? "ticket" : "tickets"}`;

const DraftHome = createContext("");
interface MateProps { c: PageChat; tickets: PageTicket[] | null; open: boolean; /** Everybody in the list, for the main one's count. */ mates?: ReadonlySet<string> }

/** The face, with a blue dot while it works on a ticket. The name with its count or dot, then what waits or runs, the last message and its time. Which model it runs on and
 *  where it is at home show on pointing at the row (`rowTip`) and over the open chat. */
function RowInside({ c, tickets, open, mates }: MateProps) {
  const questions = useQuestionList().list;
  const n = tickets ? countGroups(tickets, c.bot, mates) : null;
  const works = tickets ? worksOn(tickets, c.bot).length : 0;
  const asked = asking(questions, c.bot), ask = askNow(c, tickets, asked, mates);
  const said = c.running ? { text: "Writing…", status: null } : lastLine(c, tickets);
  const mark = useBox(boxKey(useContext(DraftHome), c.bot)).marks?.at(-1);
  const lead = leadWords((n?.needs ?? 0) + asked.length, works);
  const unsent = mark && !c.running && lead?.kind !== "needs";
  const status = unsent ? { kind: "rest", words: "Not sent" } : lead ?? said.status;
  const needs = status?.kind === "needs", text = unsent ? sharedLabel(mark) : needs && !c.running && ask ? oneLine(ask) : said.text;
  const model = modelWords(c.runsOn), replied = unread(c, open);
  return <>
    <span className="chatp-mate-face"><MateFace who={c.bot} size={40} />{works > 0 && <span className="chatp-works" />}</span>
    <span className="chatp-mate-text">
      <span className="chatp-mate-line">
        <span className="chatp-mate-name"><b>{c.label}</b>{c.main && <span className="chatp-main" title="Main teammate"><StarIcon size={12} aria-hidden /><span className="sr-only">, Main teammate</span></span>}</span>
        {model && <span className="sr-only">, on {model}</span>}
        {works > 0 && <span className="sr-only">, working {onTickets(works)}</span>}
        {c.fresh > 0 && <span className="sr-only">, {c.fresh} new</span>}
        {replied && <span className="sr-only">, new reply</span>}
        {c.last && <><span className="sr-only">, </span><time dateTime={c.last.at} title={fullTime(c.last.at)}>{rowTime(c.last.at)}</time></>}
      </span>
      <span className={`chatp-mate-line${needs ? " asks" : ""}`}>
        <span className="sr-only">, </span>
        <small>{status && <span aria-hidden={status.kind === "working" || undefined}><i className={status.kind}>{status.words}</i> · </span>}{text}</small>
        {c.fresh > 0 && <span className="chatp-fresh" aria-hidden>{count(c.fresh)}</span>}
        {replied && <span className="chatp-newreply" aria-hidden />}
      </span>
    </span>
  </>;
}

/** So many titles fit on pointing at a row. */
const TIP_TICKETS = 5;

/** On pointing at a row: its name in full, what it runs on and its home board, the last message, and the tickets it works on.
 *  A screen reader has heard how many in the row itself, so its description only names them. */
function rowTip(c: PageChat, tickets: PageTicket[] | null) {
  const works = worksOn(tickets ?? [], c.bot), more = works.length - TIP_TICKETS;
  const about = [
    c.main ? `${c.label}, your main teammate` : c.label,
    [modelWords(c.runsOn), c.homeBoard && `at home on ${c.homeBoard.name}`].filter(Boolean).join(" · "),
    c.running ? "Writing…" : lastLine(c, tickets).text,
  ].filter(Boolean);
  if (!works.length) return { title: about.join("\n") };
  const names = [...works.slice(0, TIP_TICKETS).map((t) => t.title ?? t.id), ...(more > 0 ? [`and ${more} more`] : [])];
  return { title: [...about, `Working ${onTickets(works.length)}:`, ...names].join("\n"), "aria-description": [...about, ...names].join("\n") };
}

const rowClass = (c: PageChat, open: boolean) => `chatp-mate${!c.last && !c.running ? " quiet" : ""}${unread(c, open) ? " unread" : ""}`;

/** One of the others. In the computer's column it can be dragged onto the main one's tile. */
function MateRow({ c, tickets, open, onPick }: MateProps & { onPick: (bot: string) => void }) {
  // Without its attributes: for the keyboard and for touch there is "Make main" on the teammate’s page.
  const { setNodeRef, listeners, isDragging } = useDraggable({ id: c.bot });
  return (
    <button ref={setNodeRef} type="button" className={`${rowClass(c, open)}${isDragging ? " lifted" : ""}`} aria-current={open ? "true" : undefined} {...rowTip(c, tickets)} onClick={() => onPick(c.bot)} {...listeners}>
      <RowInside c={c} tickets={tickets} open={open} />
    </button>
  );
}

/** The main teammate: above the others, whatever its home board. `dragged`: who a drop here would make main. */
function MainTile({ c, tickets, mates, open, onPick, dragged }: MateProps & { onPick: (bot: string) => void; dragged: PageChat | null }) {
  const { setNodeRef, isOver } = useDroppable({ id: "main" });
  return (
    <button ref={setNodeRef} type="button" className={`chatp-mate chatp-lead${unread(c, open) ? " unread" : ""}`} aria-current={open ? "true" : undefined} {...rowTip(c, tickets)} onClick={() => onPick(c.bot)}>
      <RowInside c={c} tickets={tickets} open={open} mates={mates} />
      {dragged && <span className={`chatp-drop${isOver ? " over" : ""}`} aria-hidden><StarIcon size={16} /><span>Make {dragged.label} main</span></span>}
    </button>
  );
}

/** The tile where it stands now: it stays in view while the list scrolls under a drag. */
const underPointer: CollisionDetection = ({ droppableContainers, pointerCoordinates: p }) => droppableContainers.filter(({ node }) => {
  const r = node.current?.getBoundingClientRect();
  return p && r && p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
}).map(({ id }) => ({ id }));

const ON_MOVE = { activationConstraint: { distance: 6 } };
// The message after a change is what a screen reader hears; the drag itself is for the mouse.
const nothing = () => undefined;
const SILENT = { screenReaderInstructions: { draggable: "" }, announcements: { onDragStart: nothing, onDragOver: nothing, onDragEnd: nothing, onDragCancel: nothing } };

/** After Escape the button is still down: letting go over the same row is no click. */
function skipClick() {
  const stop = (e: Event) => e.stopPropagation();
  const off = () => window.removeEventListener("click", stop, true);
  window.addEventListener("click", stop, true);
  window.addEventListener("mouseup", () => setTimeout(off), { once: true, capture: true });
  window.addEventListener("mousedown", off, { once: true, capture: true });
}

/** The main teammate's tile, then the others under their home boards. `settings`: the phone's, where the order stays as long as it shows and nothing
 *  is dragged. */
function MateRows({ page, chat, tickets, onPick, settings }: Mates & { settings?: ReactNode }) {
  const [drag, setDrag] = useState<string | null>(null);
  const { list, hold } = useSteady(page.state?.chats ?? [], !!settings || drag !== null);
  const sensors = useSensors(useSensor(MouseSensor, ON_MOVE));
  // Who is main shows at once, also while the order holds still.
  const main = list.find((c) => c.main);
  const others = list.filter((c) => c !== main);
  const dragged = others.find((c) => c.bot === drag) ?? null;
  const rows = (
    <DraftHome.Provider value={page.state?.home ?? ""}><div className={`chatp-mates-list${dragged ? " dragging" : ""}`} {...hold}>
      {main && <MainTile c={main} tickets={tickets} mates={new Set(list.map((c) => c.bot))} open={main.bot === chat?.bot} onPick={onPick} dragged={dragged} />}
      {main && main.bot === chat?.bot && settings}
      {byBoard(others).map(({ slug, name, chats }) => (
        <Fragment key={slug ?? ""}>
          {name !== null && <h3 className="chatp-others">{name}</h3>}
          {chats.map((c) => (
            <Fragment key={c.bot}>
              <MateRow c={c} tickets={tickets} open={c.bot === chat?.bot} onPick={onPick} />
              {c.bot === chat?.bot && settings}
            </Fragment>
          ))}
        </Fragment>
      ))}
    </div></DraftHome.Provider>
  );
  if (settings) return rows;
  return (
    <DndContext accessibility={SILENT} sensors={sensors} collisionDetection={underPointer} autoScroll={false}
      onDragStart={(e) => setDrag(String(e.active.id))}
      onDragCancel={() => { setDrag(null); skipClick(); }}
      onDragEnd={(e) => { setDrag(null); if (e.over && dragged) void makeMain(page, dragged); }}>
      {rows}
      <DragOverlay dropAnimation={reducedMotion() ? null : undefined}>
        {dragged && <div className={`${rowClass(dragged, dragged.bot === chat?.bot)} chatp-ghost`} aria-hidden><RowInside c={dragged} tickets={tickets} open={dragged.bot === chat?.bot} /></div>}
      </DragOverlay>
    </DndContext>
  );
}

/** The + : a new teammate at once. The user then tells it its job in its chat, which opens. */
function NewTeammate({ page, onMade, onClose }: { page: ChatPageData; onMade: (bot: string) => void; onClose: () => void }) {
  const made = async (bot: string) => {
    try {
      page.put(await api.chatPage());
      onClose();
      afterBackSteps(() => onMade(bot));
    } catch (e) {
      // It is made; the list has it as soon as the board answers again.
      toast((e as Error).message, { tone: "error" });
      onClose();
    }
  };
  return <BotEditor slug={page.state!.home!} ais={null} onClose={onClose} saved={(id) => void made(id)} />;
}

/** Computers: the left column. */
export function TeammateList({ foot, ...mates }: Mates & { /** What stands under the list. */ foot?: ReactNode }) {
  const [making, setMaking] = useState(false);
  return (
    <nav className="chatp-mates" aria-label="Teammates">
      <header className="chatp-head">
        <h2>Teammates</h2>
        {mates.page.state?.home && <button type="button" className="icon-btn" aria-label="New teammate" title="New teammate" onClick={() => setMaking(true)}><PlusIcon size={16} /></button>}
      </header>
      <MateRows {...mates} />
      {foot}
      {making && <NewTeammate page={mates.page} onMade={mates.onPick} onClose={() => setMaking(false)} />}
    </nav>
  );
}

/** Phones: who is open, whether it is the main one, its model, its home board, and how much news the others have or that one of them answered. A tap opens all teammates as a sheet. */
export function TeammateButton(mates: Mates & { onSettings: (bot: string) => void }) {
  const [shown, setShown] = useState<"list" | "new" | null>(null);
  const { page, chat } = mates;
  if (!chat) return null;
  const close = () => setShown(null);
  const { mark, words } = othersNews(page.state?.chats ?? [], chat);
  const model = modelWords(chat.runsOn);
  const runs = model && <span title={defaultTitle(chat.runsOn)}>{model}</span>, home = chat.homeBoard?.name;
  // The end is cut on a narrow phone: after "Main" the board goes first.
  const under = (chat.main ? [<span className="chatp-main"><StarIcon size={12} aria-hidden />Main</span>, home, runs] : [runs, home]).filter(Boolean);
  return (
    <>
      <button type="button" className="chatp-open" aria-haspopup="dialog" onClick={() => setShown("list")}
        aria-label={`Teammates. Open: ${[chat.label, chat.main && "main teammate", model, chat.homeBoard && `at home on ${chat.homeBoard.name}`].filter(Boolean).join(", ")}${words}`}>
        <MateFace who={chat.bot} size={32} />
        <span className="chatp-open-text">
          <span className="chatp-open-name"><b>{chat.label}</b><ChevronDownIcon size={14} aria-hidden />{mark}</span>
          {under.length > 0 && <small>{under.map((x, i) => <Fragment key={i}>{i > 0 && " · "}{x}</Fragment>)}</small>}
        </span>
      </button>
      {shown === "list" && (
        <Modal title="Teammates" onClose={close} focusDialog className="chatp-sheet is-mates"
          beforeClose={<button type="button" className="btn ghost chatp-new" aria-label="New teammate" onClick={() => setShown("new")}><PlusIcon size={16} aria-hidden /> New</button>}>
          <MateRows {...mates} onPick={(bot) => { close(); afterBackSteps(() => mates.onPick(bot)); }}
            settings={<Line lead={<GearIcon size={20} aria-hidden />} title={`${chat.label}'s settings`} sub="Name, face, memory, main teammate"
              onClick={() => { close(); afterBackSteps(() => mates.onSettings(chat.bot)); }} />} />
          <AllTicketsRow close={close} />
        </Modal>
      )}
      {shown === "new" && <NewTeammate page={page} onMade={mates.onPick} onClose={close} />}
    </>
  );
}
