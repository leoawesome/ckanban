// The Chat page: one ongoing chat per teammate, for all boards (contracts/api.md, "Chat page").
import type { Status } from "../../../features/board/columns";
import type { QuickChat, SessionEntry } from "./chat";
import type { BoardTeammate } from "./teammates";
import type { Question, SendCard, SignInPause, Ticket } from "./ticket";

/** What a teammate or a ticket runs on, in the Team list's shape. */
export type RunsOn = BoardTeammate["runsOn"];

/** GET /api/chat-page. `chats` is empty while the page is off. */
export interface ChatPageState {
  on: boolean;
  /** The board the chats are kept on; on a new install the main teammate's own (lib/ownBoard.ts). Null: there is no teammate yet. */
  home: string | null;
  homeName: string | null;
  /** Every teammate: the main one, those with news or a reply on its way, the other chats by time, then the ones without a word yet. */
  chats: PageChat[];
  /** The board's lines the user hasn't seen, all chats together: the Chat button's count. */
  fresh: number;
}

export interface PageChat {
  /** The teammate's id. Its face is `teammate:<bot>`, its live events carry the chat id `home<bot>` on the home board. */
  bot: string;
  handle: string;
  label: string;
  does: string;
  /** The page's own main teammate, else the default one. */
  main: boolean;
  /** On the board its replies run on. `modelDefault`: nobody chose this model for the teammate, it is the board's or its AI's now. */
  runsOn: RunsOn & { modelDefault?: true };
  /** The board its replies here run on; null (or missing from an older board): none, it visits a board for each request. */
  homeBoard?: { slug: string; name: string } | null;
  running: boolean;
  /** The newest thing said; `what` only with "board", `board` and `ticketId` only of a line about a ticket. Null: nothing yet. */
  last: { at: string; from: "you" | "teammate" | "board"; text: string; what?: ChatNews["what"] | "reminder"; board?: string; ticketId?: string } | null;
  /** The board's lines after `seenAt`, the user's last look (null: none yet; missing from an older board). A teammate's reply
   *  after it is new (`newReply` in chatRows.ts): the row's green dot, no count. */
  fresh: number;
  seenAt?: string | null;
}

/** GET /api/chat-page/chats/:bot: the newest entries before `before`, oldest first. */
export interface PageChatView {
  bot: string;
  home: string;
  /** The chat as the floating chat gets it (running, activity, accountBlock...). Null before the first message. */
  chat: QuickChat | null;
  entries: ChatEntry[];
  /** Pass it as `before` for older entries; null at the beginning. */
  older: string | null;
  /** Every ticket the entries name, as it is now, by `<board>/<id>`. */
  tickets: Record<string, PageTicket>;
  /** The teammate's visits to other boards that have no answer yet, oldest first; not those the user stopped. */
  trips?: PageVisit[];
  /** The newest fresh start (`/clear`), also when its line stands in older entries; null: none. */
  line?: { id: string; at: string; undo: boolean } | null;
  /** The messages to someone else it offered (offer_message), oldest first. */
  sends?: SendCard[];
}

/** A teammate's visit to another board (the server's word is trip). `chat`: its own chat there. */
export interface PageVisit {
  board: string; name: string; chat: string;
  /** The turn that sent it (`ChatReply.asked`): it stands under that reply. */
  asked: number;
  state: "away" | "back" | "failed";
  since: string; ended: string | null;
  activity: string | null;
  /** It rests at a usage limit until then and goes on by itself. */
  until: string | null;
  /** Why it failed. */
  why: string | null;
  signInPause: SignInPause | null;
  /** The browser it waits for in line, and who has that now. */
  waits: { browser: string; by: { title: string | null; since: string | null } | null } | null;
  /** Its chat is another teammate's: this one wrote to them. `messages`: how many there are in the exchange. */
  to?: { bot: string; label: string };
  messages?: number;
  /** The teammate it asked in turn and waits for. */
  helper?: string;
  /** The sign-in is needed in that one's chat. */
  signInAt?: { board: string; chat: string };
}
/** One that has its answer, on that answer. `took` in ms. */
export interface VisitDone { board: string; name: string; chat: string; state: "back" | "failed" | "stopped"; took: number | null; why?: string; to?: { bot: string; label: string } }

export type ChatEntry = ChatSaid | ChatReply | ChatNews | ChatReminder | ChatAsked | ChatFresh;
export interface ChatSaid {
  uuid: string; at: string; kind: "user"; text: string;
  /** Sent while a reply was on its way: it goes when that one is done. */
  queued?: true;
  /** The title of the saved question it answers. */
  answered?: string;
  /** These are a form's answers; the form above shows them too. */
  form?: true;
}
/** A teammate's own question that waits for the user, without a ticket (contracts/api.md, "Saved questions"). */
export interface PageQuestion {
  id: string;
  bot: string;
  /** Goes up when the teammate changes it: an answer names the one the user saw. */
  rev: number;
  at: string;
  title: string;
  question: string;
  choices: string[];
  /** What it is about, such as the draft of a mail; "": nothing. */
  background: string;
  /** The uuid of the reply that asked it. */
  reply: string;
  /** Several questions in one form: they stand on its card in the chat, and only there can it be answered. */
  form?: { card: string; count: number } | null;
  /** Null: it waits for the user now. */
  snoozedUntil: string | null;
}
export interface ChatReply {
  uuid: string; at: string; kind: "reply";
  /** Null with `incomplete`: the reply was cut off. `retry` sends the question again (only on the last one). */
  text: string | null;
  incomplete?: true;
  retry?: string | null;
  /** The tickets this reply handed out or wrote to. */
  tickets: { board: string; ticketId: string; title: string }[];
  /** What it saved for later, or took out ("No longer kept: ..."), in words. */
  saved: string | null;
  /** The turn it answered, and the visits it is the answer to. */
  asked?: number | null;
  visited?: VisitDone[];
  /** What it did, the newest ones; `stepsLeft`: how many came before them. */
  steps?: { id: string; text: string; error?: true }[];
  stepsLeft?: number;
  /** The short messages before its answer; `at`: how many of `steps` came before each. */
  said?: { at: number; text: string }[];
  /** The form and cards it showed. */
  cards?: PageCard[];
}
/** Where a card's work goes: each names its board, the chat is for all of them. */
interface OnBoard { board: string; boardName: string }
type Shown<K extends keyof SessionEntry> = NonNullable<SessionEntry[K]>;
/** A card as a ticket's chat shows it, one of these fields filled. `uuid` is its address for the user's press. */
export interface PageCard {
  uuid: string;
  questions?: Question[];
  /** The form's own title. */
  title?: string;
  /** `teammateName`: who will do it, as "@pip". */
  proposal?: Shown<"proposal"> & OnBoard & { teammateName?: string };
  /** Of the ticket it copies. */
  branch?: Shown<"branch"> & OnBoard & { ticketId: string; title: string };
  teammate?: Shown<"teammate"> & OnBoard;
  squad?: Shown<"squad"> & OnBoard;
  huddle?: Shown<"huddle"> & OnBoard & { ticketId: string; title: string };
  automation?: Shown<"automation"> & OnBoard;
  deletion?: Shown<"deletion"> & OnBoard;
  scheduleDeletion?: Shown<"scheduleDeletion"> & OnBoard;
  snippet?: OnBoard & { name: string; text: string };
  keys?: Shown<"keys"> & OnBoard;
  connect?: Shown<"connect"> & OnBoard;
  /** The saved question of an open form: an answer names it. `sending`: one is on its way. */
  ask?: { id: string; rev: number; sending: boolean };
  /** The user skipped the form: this brings it back. */
  reopen?: string;
  done?: PageCardDone;
}
/** How a card ended, once. */
export interface PageCardDone {
  state: "answered" | "dismissed" | "closed" | "replied" | "replaced" | "created" | "backlog" | "copied" | "deleted" | "started" | "saved" | "connected" | "skipped" | "carried";
  at?: string;
  /** A form's answers, as the message that carried them; why the teammate closed it. */
  text?: string; why?: string;
  /** What was saved or made. */
  name?: string; scope?: "global" | "board"; board?: string; ticketId?: string; title?: string; huddleId?: string; loopId?: string; ids?: string[];
  /** A key box: the names saved, never a value; `self`: the user does it. */
  saved?: string[]; self?: boolean;
}
/** A card's address: whose chat, and which card. */
export interface ChatCardRef { chat: string; id: string }
/** The board's own line about a ticket this chat handed out, or asked by the teammate who works on it; how the ticket is now is in
 *  `tickets`. `asking`: the question stands in another teammate's chat (`PageTicket.asksIn`), so this line is no news and counts nowhere. */
export interface ChatNews { uuid: string; at: string; kind: "news"; what: "asks" | "asking" | "ready" | "stuck" | "done"; board: string; ticketId: string; title: string; text: string }
export type ReminderState = { rev: number } & ({ state: "open" | "done" | "returned" } | { state: "waiting"; until: string; job: string });
export interface ChatReminder { reminder?: ReminderState; uuid: string; at: string; kind: "reminder"; what: "reminder"; text: string }

/** Another teammate wrote to this one: one line for the whole exchange, no news. `state` is how it stands now; `gone`: its record was removed. */
export interface ChatAsked {
  uuid: string; at: string; kind: "asked"; from: { bot: string; label: string }; board: string; chat: string; text: string;
  state: "away" | "back" | "failed" | "stopped" | "gone"; ended: string | null;
}
/** The user started the chat afresh (`/clear`): what stands above it is out of the teammate's sight, not gone. `id`: for Undo,
 *  which `undo` says is still possible. `queued`: it waits for the reply before it. */
export interface ChatFresh { uuid: string; at: string; kind: "fresh"; id: string; undo: boolean; queued?: true }
/** GET .../talks/:board/:chat, oldest first. `by`: who wrote first; `byUser`: a message of the user started it. */
export interface Exchange { board: string; chat: string; by: string; byUser: boolean; entries: ExchangeLine[]; older: number | null }
export interface ExchangeLine { n: number; at: string; what: "said" | "failed" | "stopped"; from: string; fromName: string; to: string; toName: string; text: string }

/** `check`: ready to check. `snoozed`: the user put it off. `waiting`: nothing runs and it needs nobody (Backlog, a pause). `gone`: deleted. */
export type PageTicketState = "asks" | "check" | "stuck" | "snoozed" | "working" | "waiting" | "done" | "gone";
export interface PageTicket {
  board: string;
  boardName: string;
  id: string;
  /** Null when it is gone. */
  title: string | null;
  state: PageTicketState;
  status: Status | null;
  /** The Inbox's words for what it needs ("Needs your answer"), null when it needs nothing. */
  label: string | null;
  /** Only with `snoozed`: when it comes back. */
  snoozedUntil?: string | null;
  /** Only with `waiting`: its next check, when it comes back by itself. */
  followUp?: Pick<NonNullable<Ticket["followUp"]>, "dueAt" | "wait"> | null;
  /** What it asks, in one line; of one at work, what it does now; of a finished one, its result. */
  ask: string | null;
  /** Only in a chat's rows, with an open form once work has begun: what its last reply says first, and what it tells the user to do;
   *  or of a plan that waits for Start work: what it says beside its request (`ask` null). */
  said?: { text: string; ask: string | null } | null;
  /** Who sits at its desk: a teammate's id, or an AI's when no teammate does. */
  who: string | null;
  /** When it started to be so. */
  at: string | null;
  /** Only when it runs on something else than the teammate at its desk (its own model). */
  runsOn?: RunsOn | null;
  /** What the user can answer without opening the ticket. Null: nothing, or it needs the ticket itself (a message to send, a key). */
  answer?: TicketAnswer | null;
  /** It stands at a usage limit, over at `until` (null: not known). `auto`: it goes on by itself and needs nobody (`waiting`); else it needs the user (`stuck`). */
  rests?: { until: string | null; auto: boolean } | null;
  /** The teammate (id) whose chat handed it out; null: no chat did. `byAt`: when, only in a chat's rows. */
  by?: string | null;
  byAt?: string;
  /** Only with `asks`: the teammate (id) in whose chat its question stands. Null: it stands wherever the ticket is named. */
  asksIn?: string | null;
  /** The name of who asks, when that is a teammate without a chat here. */
  whoName?: string | null;
}

/** `ticketId`: the chat that gets the answer (a task's, when the task asks). `id` goes back with it, so an older question can't
 *  be answered. `form`: the open form, `key` as the ticket saves its picks under; null: it asks in words. `buttons`: the quick
 *  buttons its own chat shows now, the main one first. `words` false: nothing to write, only its button. */
export interface TicketAnswer { ticketId: string; id: string; form: { key: string; questions: Question[] } | null; buttons?: QuickButton[]; words?: false }
/** `say`: a suggested reply. `retry`: after a failed run. `check`: the done check again. `tryNow`: at a usage limit.
 *  `open`: a card has to be read first, so the ticket opens at it. */
export type QuickButton = { do: "start"; oneSession?: true } | { do: "say"; text: string } | { do: "retry" | "check" | "tryNow" | "open" };

export interface ChatSearchHit { uuid: string; at: string; kind: ChatEntry["kind"]; text: string; /** `before` of the page with it and up to 20 newer entries. */ before: string }
/** GET .../search. `next` (null: the whole chat was read) goes into `from` to look further back, also when this part had no hit. */
export interface PageChatSearch { hits: ChatSearchHit[]; more: boolean; next: string | null }
/** What the user told a teammate to keep for this page. `undo`: the `target` of an undo that takes the last change back, null when there is none. */
export interface ChatRules { revision: number; text: string; undo: number | null }
