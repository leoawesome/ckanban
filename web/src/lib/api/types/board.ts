import type { ShareAddress, ShareEndedWhy, ShareMe, ShareMessage, ShareView } from "./share";
import type { AiTool } from "./aiTools";
import type { Loop } from "../../../features/schedules/automationTypes";
import type { Status } from "../../../features/board/columns";
import type { ProviderId, TaskModels } from "../../models";
import type { BrowserPick } from "./browsers";
import type { QuickChat, SessionSummary } from "./chat";
import type { McpState } from "./connections";
import type { Huddle, HuddleMessage } from "./huddle";
import type { Job, Schedule } from "./schedules";
import type { Ticket, Workspace } from "./ticket";
import type { DiskAccess } from "./diskAccess";
import type { DiskSpace, FreeUp, RestartState, UpdateInstall } from "./disk";
import type { ClaudeSignInState } from "./claudeSignin";

export type { Status } from "../../../features/board/columns";

export { BOARD_COLUMNS, COLUMNS, waitsForSlot } from "../../../features/board/columns";

export interface Health {
  claude: boolean;
  git: boolean;
  gh: boolean;
  /** Server can run the embedded terminal (Bun ≥ 1.3.5). */
  pty?: boolean;
}

/** A folder's version history: none (plain), git without commits (empty), commits without a remote (local), or a remote. */
export type RepoKind = "plain" | "empty" | "local" | "remote";

export interface VersionHistory {
  pending?: true;
  /** git is installed (the offer is hidden without it). */
  git: boolean;
  /** Null: the folder doesn't exist or git isn't installed. */
  repo: RepoKind | null;
}

/** One thing at work on a board, as `GET /api/profiles/:slug/working` lists it. */
export interface BoardWork {
  kind: "run" | "visitor" | "question" | "huddle" | "quickChat" | "job" | (string & {});
  id?: string;
  title?: string | null;
  /** The meeting a teammate works in (kind "huddle"; `id` is its ticket). */
  huddle?: string;
}

export interface Profile {
  name: string;
  slug: string;
  /** This is a teammate's own board (lib/ownBoard.ts), by the teammate's permanent id. In no list of boards. */
  ofTeammate?: string;
  path: string;
  baseBranch: string;
  /** Ignored (older profiles may still have it): runs start as soon as they are ready. */
  maxParallel?: number;
  model?: string | null;
  /** "Main ticket model": main tickets' runs (their own /model still wins); null: the board's model. */
  mainModel?: string | null;
  /** A cold main or feature chat over this many tokens starts its next turn fresh. Missing: 150,000. */
  freshChatTokens?: number | null;
  effort?: string | null;
  /** Ultracode by default: tickets' work runs plan a workflow of helper agents for every substantial task. */
  ultracode?: boolean;
  /** Default Chrome for its runs: a deviceId from the Browsers window, "ask", or none. */
  chrome?: string | null;
  /** The browsers its runs may use, with notes (wins over chrome when set; see BrowserPick). */
  browsers?: BrowserPick[] | null;
  createdAt: string;
  /** Git-ignored files copied into each new worktree (paths or globs relative to the folder). */
  copyFiles?: string[];
  /** Installs dependencies in a ticket's worktree, only when its Claude asks for it. */
  setupCommand?: string;
  /** Lines past which a ticket's change shows "N lines to review" (0: off; missing: 400). */
  reviewLimit?: number;
  /** The done check command (empty or missing: off). */
  doneCheck?: string;
  /** Runs in a worktree before it is removed. */
  cleanupCommand?: string;
  /** What auto-detection last found (values equal to it show an "Auto-detected" badge). */
  setupDetected?: SetupDetection | null;
  /** While this board has work going, the daemon keeps the Mac from idle sleep. Missing: on. */
  keepAwake?: boolean;
  /** Tickets that change the board's folder in place take turns (one at a time). Missing: off, they run at the same time. */
  folderTurns?: boolean;
  /** Moved to the board picker's folded "Less used" group: listed after the main boards, no 1…9 key. Missing: a main board. */
  lessUsed?: boolean;
  /** claude.ai artifacts for runs; missing/null: on, only false turns it off. */
  artifacts?: boolean;
  /** The user dismissed the one-time offer to set up proactive check-ins. */
  checkinOfferDismissed?: boolean;
  /** Minutes without output before a run counts as stalled; 0: off. Missing: 20. */
  stallMinutes?: number;
  /** Where new runs work: a worktree per ticket (missing: this) or the project folder itself. */
  workspace?: Workspace;
  /** Connectors from the claude.ai account this board's runs get: "all" (missing), "none" or the names to keep ("Slack"). */
  claudeAiConnectors?: "all" | "none" | string[];
  /** "Who does tasks": teammate, model and effort per kind of task, only the kinds the user changed (models.ts TaskModels). */
  taskModels?: TaskModels | null;
  /** The board's default AI for its tickets; missing or null: Claude. */
  provider?: ProviderId | null;
  /** The AI of the board's huddle helpers; missing or null: Claude. */
  huddleProvider?: ProviderId | null;
  /** The AI of the board's short helper answers (naming, Say it simpler...); missing or null: Claude. */
  helperProvider?: ProviderId | null;
  /** Codex model for Codex tickets without their own; null: Codex's own default. */
  codexModel?: string | null;
  /** Codex reasoning effort for Codex tickets without their own; null: Codex's own default. */
  codexEffort?: string | null;
  /** Gemini model for Gemini tickets without their own; null: Gemini's own default. */
  geminiModel?: string | null;
  /** Gemini thinking level for Gemini tickets without their own; null: Gemini's own default. */
  geminiEffort?: string | null;
  /** Grok model for Grok tickets without their own; null: Grok's own default. */
  grokModel?: string | null;
  /** Grok reasoning effort for Grok tickets without their own; null: Grok's own default. */
  grokEffort?: string | null;
  pathExists?: boolean;
  running?: number;
}

export interface SetupDetection {
  at: string;
  copyFiles: string[];
  setupCommand: string;
  setupFrom: string[];
}

/** What the board did to prepare a new worktree before Claude started. */
export interface SetupResult {
  copied: string[];
  missing: string[];
  command: string;
  ok: boolean | null;
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  durationMs: number;
}

/** Reusable prompt text, inserted by typing `@name` in a composer. scope: "global" or a board slug. */
export interface Snippet {
  id: string;
  name: string;
  text: string;
  scope: string;
  /** The old "Show as button" flag: still in older files and kept by the server, no longer set or shown here. */
  button?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type SnippetInput = Pick<Snippet, "name" | "text" | "scope">;

export type BusEvent =
  | { type: "ticket.updated"; profile: string; ticket: Ticket }
  | { type: "ticket.deleted"; profile: string; id: string }
  | { type: "run-undo"; profile: string; id: string }
  | { type: "activity"; profile: string; id: string; run: number; event: any }
  | { type: "core-agent.updated" }
  | { type: "ais.updated" }
  | { type: "avatars.updated" }
  | { type: "profile.updated"; slug: string; profile: Profile | null }
  | { type: "session.updated"; profile: string; id: string; session: SessionSummary }
  | { type: "draft"; profile: string; id: string; text: string; final?: string }
  | { type: "mcp.updated"; state: McpState }
  | { type: "snippets.updated" }
  | { type: "sent-messages.updated" }
  | { type: "devices.updated" }
  | { type: "browsers.updated" }
  | { type: "schedule.updated"; profile: string; id: string; schedule: Omit<Schedule, "summary" | "active"> | null }
  | { type: "loop.updated"; profile: string; id: string; loop: Loop | null }
  | { type: "integration.updated" }
  | { type: "job.updated"; profile: string; id: string; job: Job | null }
  | ({ type: "restart.updated" } & RestartState)
  | ({ type: "update.updated" } & UpdateInstall)
  | { type: "ai-tools.updated"; tools: AiTool[] }
  | { type: "awake.updated"; held: boolean }
  | { type: "disk.space"; space: DiskSpace }
  | { type: "disk.freeup"; status: FreeUp }
  | { type: "disk-access.updated"; access: Omit<DiskAccess, "here"> }
  | { type: "claude-signin.updated"; state: ClaudeSignInState }
  /** The Claude account in use, the list or its usage changed. */
  | { type: "claude-accounts.updated" }
  | { type: "helper.updated" }
  /** An upload still on its way (every 2 s): how many of its bytes are at the board. */
  | { type: "upload.arrived"; id: string; bytes: number }
  /** ticket: the one ticket the message is about (the toast's Open goes there), null or missing when none. chat: its
   *  question stands in this teammate's chat on the Chat page (Open goes there). */
  | { type: "helper.message"; id: string; level: string; oneLine: string; ticket?: { board: string; ticketId: string } | null; chat?: string | null }
  /** unread: urgent alerts still waiting on the user; alerts: the same number (newer servers send both). */
  | { type: "messages.updated"; unread: number; alerts?: number }
  | { type: "learned.updated"; profile: string | null }
  /** `date`: the day that changed; null: the settings did. */
  | { type: "dreaming.updated"; date: string | null }
  | { type: "suggestions.updated"; profile: string }
  /** `bot`: the teammate whose chat got a line or was seen; null: the settings or the list of chats changed. */
  | { type: "chatpage.updated"; bot: string | null; reminder?: string }
  | { type: "huddle.updated"; profile: string; huddle: Huddle }
  | { type: "huddle.message"; profile: string; huddleId: string; message: HuddleMessage }
  | { type: "huddle.activity"; profile: string; huddleId: string; handle: string; lastActivity: string | null; liveCostUsd?: number; contextTokens?: number }
  | { type: "huddle.session"; profile: string; huddleId: string; handle: string }
  /** Shared tickets: all of them, on every change. */
  | { type: "shares.updated"; shares: ShareView[]; address: ShareAddress; ownerName: string | null; unsaved?: boolean }
  /** On the user's board with the ticket's place; on a colleague's page the message alone. */
  | { type: "share.message"; profile?: string; ticketId?: string; message: ShareMessage }
  // Only on a colleague's page (features/sharepage).
  | ({ type: "share.me" } & ShareMe)
  | { type: "share.ended"; why: ShareEndedWhy }
  | { type: "share.people"; owner: { name: string; here: boolean }; people: { id: string; name: string; color: number; here: boolean }[] }
  | { type: "chat.updated"; profile: string; id: string; chat: QuickChat | null }
  | { type: "floating-ais.updated" }
  | { type: "chat.draft"; chatFace?: string; profile: string; id: string; text: string; final?: string }
  | { type: "chat.activity"; profile: string; id: string; activity: string | null }
  /** A teammate's visit from the Chat page (`PageVisit.chat`). */
  | { type: "trip.activity"; profile: string; id: string; activity: string | null }
  | { type: "context.updated"; profile: string; kind: "ticket" | "chat"; id: string };

/** A ticket on any board, as the ⌘K command bar lists it. */
export interface TicketRow {
  profile: string;
  profileName: string;
  id: string;
  title: string;
  status: Status;
  running: boolean;
  updatedAt: string;
  body: string;
  /** Its last result summary (Claude's last comment), capped. */
  summary: string;
  prUrl: string | null;
  /** An open ticket on Tracking only. Open rows only, as familyWorks. */
  tracking?: true;
  /** Finished, and waits for the board's restart (columns.ts waitsForRestart). */
  waitsForRestart?: true;
  /** Stopped by a usage limit, and it goes on by itself (columns.ts restsAtLimit). */
  restsAtLimit?: true;
  /** A main ticket whose tasks work (columns.ts familyBusy), so its card can sit in In Progress. */
  familyWorks?: true;
  /** A hidden tool ticket: its main ticket, over which the bar opens it. */
  mainTicket?: { id: string; title: string } | null;
}

/** Some of a board's tickets and how many cards the Done column has in all. */
export interface TicketPage {
  tickets: Ticket[]; doneTotal: number;
  /** All of the board's tags, most used first, with how many cards have each (older servers: missing). */
  tags?: { name: string; count: number }[];
  /** A Done search: how many Done cards it finds; `tickets` is one page of those, with what belongs to them (older servers: only for tags alone). */
  matched?: number;
  /** Asked with after: Done's fingerprint down to it (null: not in Done). */ doneHead?: string | null;
}
