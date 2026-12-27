import type { AutomationProposal } from "../../../features/schedules/automationTypes";
import type { ChatCacheInfo } from "../../../features/chat/cacheNote";
import type { ProviderId } from "../../models";
import type { SetupResult } from "./board";
import type { ConnectAsk, KeysAsk } from "./connections";
import type { AccountBlock } from "./floatingAis";
import type { RosterEntry, SquadProposal, TeammateProposal } from "./huddle";
import type { Handoff, Proposal, Question } from "./ticket";

/** A quick chat with Claude in the board's folder, no ticket (src/chat/quickchat.ts QuickChatView). */
export interface QuickChat {
  runningFace?: string;
  id: string;
  /** A teammate's home chat, shown on the Chat page and never by a face. */
  botId?: string;
  sessionId: string;
  /** Manual or generated title, falling back to the opening line. */
  title: string;
  titlePreview?: boolean;
  renamed: boolean;
  firstMessage: string | null;
  createdAt: string;
  updatedAt: string;
  /** Claude saved the conversation (Make ticket needs it). */
  started: boolean;
  /** Make ticket turned it into this ticket; the conversation continues there. */
  ticketId: string | null;
  error: string | null;
  running: boolean;
  /** A teammate's home chat: the id of the reply that runs now, for Stop. */
  reply?: string;
  /** What Claude is doing now. */
  activity: string | null;
  /** Messages waiting for a board restart to finish. */
  waiting: number;
  /** Who it is with: a `FloatingAi` id. */
  face: string;
  /** A side question about a ticket (Ask aside): on a copy of its conversation from `at`. over: it moved to a teammate
   *  who hasn't read that copy. */
  side?: { ticketId: string; title: string; at: string; over?: boolean };
  /** The plain name of the deleted teammate it was with (it is with that teammate's AI now). */
  goneTeammate?: string;
  /** A reply that couldn't start or stopped because it rests or is signed out; `unsent` the message that would go on. Cleared by the next message. */
  accountBlock?: (AccountBlock & { unsent: string }) | null;
  /** Key boxes (ask_keys) answered, by entry uuid: the names saved, or self for "I'll do it myself". */
  keyCards?: Record<string, { saved: string[]; self?: boolean; at: string }>;
  /** Connect boxes (ask_connection) answered, by entry uuid: connected, or skipped by the user. */
  connectCards?: Record<string, ConnectCard>;
}

/** A Connect box's answer. carried: the user wrote in the chat while it waited, so it closed and Claude wasn't told. */
export interface ConnectCard { state: "connected" | "skipped" | "carried"; service: string; at: string }

export interface QueuedMessage {
  id: string;
  text: string;
  at: string;
  /** "held": the user's message to a resting teammate, read once it is back (or someone carries on). */
  state: "queued" | "unsent" | "held";
  /** From another session (a huddle's messages): text is the full prompt. */
  peer?: boolean;
  /** Sent by another ticket's Claude: which one (shown with that ticket's name, not as yours). */
  from?: { ticketId: string; title: string };
  /** A later item of an automation's thread: which automation (shown with its name, not as yours). */
  automation?: { loopId: string; name: string };
  /** Sent by a Claude session outside the board (Claude Code in a terminal...): its name; shown on the left, not as yours. */
  outside?: { host: string };
  /** A slash command: Claude Code runs it as its own turn, after the current one. */
  slash?: "prompt" | "local";
  /** A Connect box's or key box's "carry on" message from the board: Claude reads it, the chat never shows it. */
  boardResume?: boolean;
  /** People's messages the user sent on, on their way to the AI: the chat draws those, not this one. */
  share?: { ids: string[] };
}

export interface SessionMessage {
  role: "user" | "assistant";
  text: string;
  at: string;
  /** A user-role message the user didn't write: a huddle digest, or an automation's item. */
  from?: "huddle" | "automation";
  /** Claude's quiet reply to such a message. */
  peerReply?: boolean;
}

export interface SessionSummary {
  title: string | null;
  lastMessage: SessionMessage | null;
  artifacts: { url: string; label: string; at: string }[];
  updatedAt: string;
  openQuestions: number;
  /** The newest form without an answer in the chat, by its entry's uuid; also after it was skipped or closed. */
  openFormId?: string | null;
  /** When it was asked; missing in a summary an older version saved. */
  openFormAt?: string | null;
  pendingProposal: { title: string; description: string } | null;
  /** The pending card's id (its propose_ticket call), only with a pending proposal. */
  pendingProposalId?: string;
  pendingTeammates?: string[];
  /** Squad cards since the user's last message (Ticket.squadCards says which were answered). */
  pendingSquads?: string[];
  /** Conversation size and cache time at Claude's last reply, for the old-chat line and Send ask (cacheNote.ts). */
  cache?: ChatCacheInfo | null;
}

export interface SessionEntry {
  /** Quick chat session author or recipient. Unavailable in some older history. */
  chatFace?: string | null;
  uuid: string;
  at: string;
  role: "user" | "assistant";
  /** agent: a subagent Claude started (its own row with status, steps and result). */
  kind: "text" | "tool" | "board" | "agent" | "workflow";
  text: string;
  /** Tool rows: the tool_use id (api.tool loads its full input and output). */
  toolUseId?: string;
  /** Tool rows whose result was an error. */
  error?: true;
  /** A plain message of the user's: the chat can rewind to it. */
  rewind?: true;
  /** A user message sent while the run still worked (steer): it doesn't close that run's questions form. */
  steer?: true;
  /** Another ticket's message, or one a teammate passed on from the Chat page, sent while a questions form waited for the user: it leaves that form open. */
  keepsForm?: true;
  /** In a copy whose own chat carries the copied messages (Grok's Branch): whether this entry is one of them. Set only
   *  there, where it decides what came before the branch instead of the times (Grok's have whole minutes). */
  copied?: boolean;
  agent?: AgentInfo;
  /** A workflow Claude started (kind "workflow"): its phases and helper agents. */
  workflow?: WorkflowInfo;
  /** People's messages the user sent on (features/share): the chat draws those here instead of the entry's text. */
  share?: { ids: string[] };
  questions?: Question[];
  proposal?: Proposal;
  /** Claude offered to branch this ticket (Branch button). */
  branch?: { reason: string };
  /** Claude proposed a huddle (propose_huddle): the roster card with Start. */
  huddle?: { roster: RosterEntry[]; reason: string; template?: string; maxCostUsd?: number; topic?: string };
  /** Claude asked to delete tickets (propose_delete): the card with Cancel / Delete. */
  /** cancelJobs: Claude proposed cancelling the tickets' waiting jobs too (true: all; else job ids); the user's click decides. */
  deletion?: { ids: string[]; reason: string; cancelJobs?: true | string[] };
  /** Claude asked to delete a schedule (delete_schedule in a board chat or run): the card with Keep / Delete. */
  scheduleDeletion?: { id: string; reason: string };
  /** Claude suggested a line for what the helper knows about the user (propose_helper_rule): the card with Not now / Add. */
  helperRule?: { text: string; reason: string };
  /** Claude proposed a teammate (propose_teammate): the card with Save teammate / Edit first / Dismiss. */
  teammate?: TeammateProposal;
  /** Claude proposed a squad (propose_squad): the card with Save for this board / Save for all boards / Edit first / Dismiss. */
  squad?: SquadProposal;
  /** Claude proposed an automation (propose_automation): the card with Connect and Save automation. */
  automation?: AutomationProposal;
  /** Claude asked for keys (ask_keys): a key box. Names only, never values. */
  keys?: KeysAsk;
  /** Claude asked to connect one of its tools (ask_connection): a connect box. */
  connect?: ConnectAsk;
  /** Mockups Claude sent in this reply, saved as outputs/mockups/<name>. */
  mockups?: string[];
  /** Quick replies Claude suggested for this message (1 to 3, likely first): buttons under the latest message. */
  replies?: string[];
  moved?: "planning";
  /** A board block whose JSON couldn't be read (left visible as text). "tickets": an old reply's proposed tickets (no Resend). */
  unreadable?: "questions" | "proposal" | "tickets";
  /** A message from outside the user (a huddle digest): in = into this session. */
  /** ticketId and title: a message another ticket's Claude sent (text is just the message); ticketId null: a huddle digest. */
  peer?: { dir: "in" | "out"; ticketId: string | null; title?: string; automation?: string; outside?: string };
  /** Huddle messages delivered to this ticket's session (a peer entry too): the huddle's id. text is the digest. */
  huddleId?: string;
  /** Worktree setup that ran before this prompt (shown as a row before it). */
  setup?: SetupResult;
  /** A user message that ran this slash command (name without the slash). */
  command?: string;
  /** Output of a built-in command (/context), not a reply from Claude. */
  commandOutput?: boolean;
  /** A chat left behind by a hand-off to another AI (kind "board"): one entry stands for the whole old chat. */
  handoff?: Handoff;
  /** A teammate's turn the user undid (kind "board"): one entry stands for its chat. earlier: its index in earlierSessions. */
  undone?: { who: string | null; provider?: ProviderId | null; earlier: number };
  /** A message the board sent by itself (status refresh, tool ticket updates; kind "board"): its one-line summary. text is the full message. */
  wake?: string;
}

export type SubagentStatus = "running" | "done" | "failed" | "stopped";

/** One thing a subagent did: a tool call or a message it wrote. */
export interface AgentStep {
  kind: "tool" | "text";
  text: string;
  /** Tool calls: the tool_use id (api.tool loads its full input and output). */
  id?: string;
  error?: true;
}

/** One tool call in full, loaded when its row is opened. */
export interface ToolDetail {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** null while the call has no result yet (or the session lost it). */
  output: string | null;
  isError: boolean;
  truncated: boolean;
}

export interface AgentInfo {
  /** Codex gives the child path instead of a transcript. */
  path?: string;
  chatIndex?: number;
  /** The parent's Agent tool_use id. */
  toolUseId: string;
  description: string;
  type: string | null;
  background: boolean;
  status: SubagentStatus;
  startedAt: string;
  endedAt: string | null;
  updatedAt: string;
  /** In the conversation: only the last steps; stepCount counts all. */
  steps: AgentStep[];
  stepCount: number;
  current: string | null;
  result: string | null;
  error: string | null;
}

export type WorkflowStatus = "running" | "done" | "failed" | "stopped";
export type WorkflowAgentStatus = "waiting" | "running" | "done" | "failed" | "stopped";

export interface WorkflowAgent {
  /** null for an agent still waiting to start. */
  agentId: string | null;
  label: string;
  /** "" when the script named no phase. */
  phase: string;
  status: WorkflowAgentStatus;
  startedAt: string | null;
  endedAt: string | null;
  updatedAt: string | null;
  costUsd: number;
  current: string | null;
  stepCount: number;
}

/** One helper agent in full: what it did and what it handed back. */
export interface WorkflowAgentDetail extends WorkflowAgent {
  steps: AgentStep[];
  result: string | null;
}

export interface WorkflowInfo {
  /** The Workflow tool_use id. */
  toolUseId: string;
  runId: string | null;
  taskId: string | null;
  name: string;
  description: string;
  /** Phase titles in script order. */
  phases: string[];
  status: WorkflowStatus;
  startedAt: string;
  endedAt: string | null;
  updatedAt: string;
  agents: WorkflowAgent[];
  costUsd: number;
  error: string | null;
}

export interface ClaudeProject {
  path: string;
  name: string;
  lastUsed: string | null;
  hasProfile: boolean;
}

export interface ClaudeSession {
  id: string;
  title: string | null;
  firstPrompt: string | null;
  lastActive: string;
  live: boolean;
  ticket: { id: string; title: string } | null;
}

/** One message ⌘K's chat search found (`GET /api/chat-search`). */
export interface ChatHit {
  board: string;
  ticketId: string;
  title: string;
  status: string;
  /** A task without a card of its own opens in this ticket's chat (its main ticket). */
  openIn?: string;
  uuid: string;
  at: string;
  who: "you" | "claude";
  snippet: string;
}

export interface ChatSearch {
  hits: ChatHit[];
  total: number;
  /** The daemon is still reading chats for the first time: some aren't searched yet. */
  indexing: boolean;
}
