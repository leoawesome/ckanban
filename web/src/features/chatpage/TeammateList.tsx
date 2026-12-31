import { DndContext, DragOverlay, MouseSensor, useDraggable, useDroppable, useSensor, useSensors, type CollisionDetection } from "@dnd-kit/core";
import { Fragment, useState, type ReactNode } from "react";
import { afterBackSteps } from "../../app/backEntry";
import { ChevronDownIcon, PlusIcon, StarIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { toast } from "../../components/toast";
import { api, type PageChat, type PageQuestion, type PageTicket } from "../../lib/api";
import { reducedMotion } from "../../lib/motion";
import { fullTime, plainPreview, sentTime } from "../../lib/time";
import { BotEditor } from "../team/BotProfile";
import { newReply, oneLine } from "./chatRows";
import { makeMain } from "./makeMain";
import { defaultTitle, modelWords } from "./modelWords";
import { MateFace } from "./TicketRows";
import { countGroups, needsText, pausedItself, STATE_WORDS } from "./ticketWords";
import type { ChatPageData } from "./useChatPage";
import { asking, useQuestionList } from "./useQuestions";
import { useSteady } from "./useSteady";

/** The last thing said, in one line; nothing yet: what the teammate does. The board's own line names its ticket, so it says what happened with it.
 *  When that ticket needed the user or was ready to check, and is another way by now (`tickets`: the page's list), it says how it is now. */
export function lastText({ last, does }: PageChat, tickets: PageTicket[] | null): string {
  if (!last) return does || "No messages yet";
  if (last.from === "you") return `You: ${plainPreview(last.text)}`;
  if (last.from === "teammate") return oneLine(last.text);
  const t = last.text;
  if (last.what === "asks" || last.what === "stuck" || last.what === "ready") {
    const now = tickets?.find((x) => x.board === last.board && x.id === last.ticketId);
    if (now) return `${pausedItself(now) ? "Paused" : STATE_WORDS[now.state]}: ${t}`;
  }
  switch (last.what) {
    case "asks": return `Needs you: ${t}`;
    case "ready": return `Ready to check: ${t}`;
    case "stuck": return `Stuck: ${t}`;
    case "done": return `Done: ${t}`;
    case "reminder": return `Reminder: ${t}`;
    default: return t;
  }
}

/** Today the time, another day only the day: the column is narrow. */
const when = (at: string) => sentTime(at).text.split(",")[0];

interface Mates {
  page: ChatPageData;
  /** The chat showing. */
  chat: PageChat | null;
  /** For "1 needs you" and "2 working", the tickets this chat handed out (`by`; the main one's also those nobody here did), and for how the last line's ticket is now. */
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

/** What a teammate's row and the main one's tile both say. `open`: its chat shows, so its reply isn't new. */
function mateWords(c: PageChat, tickets: PageTicket[] | null, questions: PageQuestion[], open: boolean, mates?: ReadonlySet<string>) {
  const n = tickets ? countGroups(tickets, c.bot, mates) : null;
  const needs = (n?.needs ?? 0) + asking(questions, c.bot).length;
  const model = modelWords(c.runsOn);
  return {
    said: <>{c.homeBoard && <><em>{c.homeBoard.name}</em> · </>}{c.running ? "Writing…" : lastText(c, tickets)}</>,
    model: model && <span className="chatp-model" title={defaultTitle(c.runsOn)}><span className="sr-only">, on </span>{model}</span>,
    time: c.last && <time dateTime={c.last.at} title={fullTime(c.last.at)}>{when(c.last.at)}</time>,
    state: needs ? <i className="needs">{needsText(needs)}</i> : n?.working ? <i className="working">{n.working} working</i> : null,
    fresh: c.fresh > 0 && <><span className="chatp-fresh" aria-hidden>{count(c.fresh)}</span><span className="sr-only">, {c.fresh} new</span></>,
    dot: unread(c, open) && <span className="chatp-newreply" aria-hidden />,
    replied: unread(c, open) && <span className="sr-only">, new reply</span>,
  };
}

interface MateProps { c: PageChat; tickets: PageTicket[] | null; open: boolean }

function RowInside({ c, tickets, open }: MateProps) {
  const { said, model, time, state, fresh, dot, replied } = mateWords(c, tickets, useQuestionList().list, open);
  return <>
    <span className="chatp-mate-face"><MateFace who={c.bot} size={40} /></span>
    <span className="chatp-mate-text">
      <span className="chatp-mate-line"><b>{c.label}</b>{model}{time}</span>
      <span className="chatp-mate-line"><small>{said}</small>{state}{fresh}{dot}{replied}</span>
    </span>
  </>;
}

const rowClass = (c: PageChat, open: boolean) => `chatp-mate${!c.last && !c.running ? " quiet" : ""}${unread(c, open) ? " unread" : ""}`;

/** One of the others. In the computer's column it can be dragged onto the main one's tile. */
function MateRow({ c, tickets, open, onPick }: MateProps & { onPick: (bot: string) => void }) {
  // Without its attributes: for the keyboard and for touch there is "Make main" in the chat's menu.
  const { setNodeRef, listeners, isDragging } = useDraggable({ id: c.bot });
  return (
    <button ref={setNodeRef} type="button" className={`${rowClass(c, open)}${isDragging ? " lifted" : ""}`} aria-current={open ? "true" : undefined} onClick={() => onPick(c.bot)} {...listeners}>
      <RowInside c={c} tickets={tickets} open={open} />
    </button>
  );
}

/** The main teammate: a tile of its own above the others. `mates`: everybody in the list. `dragged`: who a drop here would make main. */
function MainTile({ c, tickets, mates, open, onPick, dragged }: MateProps & { mates: ReadonlySet<string>; onPick: (bot: string) => void; dragged: PageChat | null }) {
  const { setNodeRef, isOver } = useDroppable({ id: "main" });
  const { said, model, time, state, fresh, dot, replied } = mateWords(c, tickets, useQuestionList().list, open, mates);
  return (
    <button ref={setNodeRef} type="button" className={`chatp-mate chatp-lead${unread(c, open) ? " unread" : ""}`} aria-current={open ? "true" : undefined} onClick={() => onPick(c.bot)}>
      <span className="chatp-mate-face"><MateFace who={c.bot} size={40} /></span>
      <span className="chatp-mate-text">
        <span className="chatp-mate-line"><b>{c.label}</b><span className="chatp-main"><StarIcon size={12} aria-hidden /><span className="sr-only">, </span><span className="chatp-main-word">Main</span><span className="sr-only"> teammate</span></span>{model}{time}</span>
        <span className="chatp-mate-line"><small className="chatp-said"><span className="sr-only">, </span>{said}</small>{state}{fresh}{dot}{replied}</span>
      </span>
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

/** The main teammate's tile, then the others. `sheet`: the phone's, where the order stays as long as it shows and nothing
 *  is dragged. */
function MateRows({ page, chat, tickets, onPick, sheet }: Mates & { sheet?: boolean }) {
  const [drag, setDrag] = useState<string | null>(null);
  const { list, hold } = useSteady(page.state?.chats ?? [], sheet || drag !== null);
  const sensors = useSensors(useSensor(MouseSensor, ON_MOVE));
  // Who is main shows at once, also while the order holds still.
  const main = list.find((c) => c.main);
  const others = list.filter((c) => c !== main);
  const dragged = others.find((c) => c.bot === drag) ?? null;
  const rows = (
    <div className={`chatp-mates-list${dragged ? " dragging" : ""}`} {...hold}>
      {main && <MainTile c={main} tickets={tickets} mates={new Set(list.map((c) => c.bot))} open={main.bot === chat?.bot} onPick={onPick} dragged={dragged} />}
      {main && others.length > 0 && <h3 className="chatp-others">Others</h3>}
      {others.map((c) => <MateRow key={c.bot} c={c} tickets={tickets} open={c.bot === chat?.bot} onPick={onPick} />)}
    </div>
  );
  if (sheet) return rows;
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
export function TeammateButton(mates: Mates) {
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
        <MateFace who={chat.bot} size={40} />
        <span className="chatp-open-text">
          <span className="chatp-open-name"><b>{chat.label}</b><ChevronDownIcon size={14} aria-hidden />{mark}</span>
          {under.length > 0 && <small>{under.map((x, i) => <Fragment key={i}>{i > 0 && " · "}{x}</Fragment>)}</small>}
        </span>
      </button>
      {shown === "list" && (
        <Modal title="Teammates" onClose={close} focusDialog className="chatp-sheet"
          beforeClose={<button type="button" className="btn ghost chatp-new" aria-label="New teammate" onClick={() => setShown("new")}><PlusIcon size={16} aria-hidden /> New</button>}>
          <MateRows {...mates} sheet onPick={(bot) => { close(); afterBackSteps(() => mates.onPick(bot)); }} />
        </Modal>
      )}
      {shown === "new" && <NewTeammate page={page} onMade={mates.onPick} onClose={close} />}
    </>
  );
}
