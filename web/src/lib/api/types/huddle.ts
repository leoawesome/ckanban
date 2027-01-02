import type { Attention } from "./helper";
import { copy } from "../request";
import type { PlanUsed } from "./usage";
import type { ProviderModel } from "./providers";
import type { ProviderId } from "../../models";
import type { TeammateJob } from "./teammates";
export type { TeammateJob };

/** Where a teammate or template is saved (src/core/layers.ts): built-in, for every board (global) or this board. */
export type LayerSource = "builtin" | "global" | "board";
/** A saved level. */
export type Level = "global" | "board";

export interface LayerInfo {
  /** The level whose version is in effect. */
  source: LayerSource;
  /** The version Reset falls back to; null: deleting removes it. */
  base: LayerSource | null;
  /** The name is a built-in. */
  builtin: boolean;
}

/** A huddle role preset, a "teammate" in the UI (src/huddle/huddle-presets.ts). */
export interface HuddlePreset extends LayerInfo {
  botId?: string;
  /** The @handle: the teammate's only name. */
  name: string;
  /** Gone from the server (the handle is the only name); older daemons and proposal cards may still send it. */
  role?: string;
  prompt: string;
  /** The AI it runs on (null only for @main, the host ticket's own session). */
  provider?: ProviderId | null;
  /** That AI's model and effort, in its own names; null: the AI's default. */
  model: string | null;
  effort?: string | null;
  /** The plain name on the nameplate ("QA tester"); null: the handle as words. */
  label?: string | null;
  /** One line on what it does, for lists; null: worked out from the prompt. */
  does?: string | null;
  /** The user picked the AI by hand (false: it came from the gallery's default). */
  providerPicked?: boolean;
  /** The gallery entry it was made from (e.g. "designer"); null: made from scratch. */
  gallery?: string | null;
  /** An automatic review or a squad added it by itself (with when); null: the user did. */
  addedBy?: "review" | "squad" | null;
  addedAt?: string | null;
  /** When it was last saved or renamed. */
  updatedAt?: string | null;
  /** The first sentence of the prompt (computed by the server for lists). */
  about?: string;
  mode: "tagged" | "monitor";
  lead: boolean;
  canEdit: boolean;
  workspace: "shared" | "own";
}

/** One AI as GET /teammate-gallery gives it: whether it can run now and its models, for the Runs on sheet. */
export interface TeamAi {
  id: ProviderId;
  name: string;
  /** Installed, signed in and not at its usage limit. */
  canRun: boolean;
  /** Installed and signed in. */
  ready: boolean;
  /** Plain words when it isn't ready ("Codex isn't signed in."). */
  why: string | null;
  atLimit: boolean;
  resetAt: string | null;
  models: ProviderModel[];
  /** Its effort names for a model it doesn't list. */
  efforts: string[];
}

/** The AI, model and effort a new teammate from the gallery starts on, and why. */
export interface GalleryDefault {
  provider: ProviderId;
  model: string | null;
  effort: string | null;
  /** "because Claude is signed in", "because this board only has Codex". */
  reason: string;
  standIn: ProviderId | null;
  standInText: string;
}

/** A built-in teammate in the gallery. `have`: the user's teammate made from it (open it instead of adding). */
export interface GalleryEntry extends GalleryDefault {
  name: string;
  prompt: string;
  about: string;
  avatar: { animal: string; tile: string } | null;
  mode: "tagged" | "monitor";
  workspace: "shared" | "own";
  lead: boolean;
  canEdit: boolean;
  have: { name: string; scope: Level } | null;
}

export interface TeammateGallery {
  faces?: Record<string, import("../../../features/avatar/avatarLook").AvatarLook>;
  default: GalleryDefault;
  ais: TeamAi[];
  entries: GalleryEntry[];
}

/** A teammate Claude proposed (src/huddle/teammate-proposal.ts): fields it left out keep an existing teammate's values. */
export type TeammateProposal = Pick<HuddlePreset, "name" | "prompt"> & Partial<Pick<HuddlePreset, "provider" | "model" | "effort" | "mode" | "lead" | "canEdit" | "workspace">> & { why: string };

export interface TeammateCardState {
  state: "saved" | "dismissed";
  name?: string;
  scope?: Level;
  at: string;
}

/** A whole-huddle template (src/huddle/huddle-templates.ts): a roster and its rules. */
export interface HuddleTemplate extends LayerInfo {
  name: string;
  label: string;
  description: string;
  roster: RosterEntry[];
  /** Rounds of discussion before the lead wraps up; null: no limit. */
  rounds: number | null;
  /** Budget in USD; null: the default. */
  maxCostUsd: number | null;
  /** Report format ("" for none). */
  report: string;
  /** The host's process rules ("" for none; older daemons leave it out). */
  hostRules?: string;
}

/** A squad's fields (a template without its level info), as cards carry and the save route takes. */
export type SquadDraft = Omit<HuddleTemplate, keyof LayerInfo>;

/** A squad card's data (src/huddle/squad.ts): from propose_squad or "Save as squad…". */
export interface SquadProposal {
  squad: SquadDraft & { hostRules: string };
  /** One line: why this squad, or where it came from. */
  why: string;
  /**
   * People with no preset, by roster index: saving saves each as a teammate `name` at the same scope, unless a
   * teammate of that name exists (then it is used as is). Check the board's teammates to mark the new ones.
   */
  newTeammates: { index: number; name: string; role: string }[];
}

/** What the user did with a squad card. */
export interface SquadCardState {
  state: "saved" | "dismissed";
  name?: string;
  scope?: Level;
  /** Teammates the save made, and existing ones it used as they are. */
  teammates?: { created: string[]; reused: string[] };
  at: string;
}

/** "Save as squad…" (POST .../huddles/:id/generic-squad): the card, or the error and the setup for the filled-in editor. */
export interface GenericSquadResult {
  proposal: SquadProposal | null;
  error: string | null;
  /** The huddle's roster as it was (nothing made generic). */
  setup: SquadDraft & { hostRules: string };
  costUsd: number;
}

/** Where a saved squad card goes: a ticket chat's card, or a huddle agent's proposal under Learnings. */
/** `chat`: a card in a teammate's own chat, which the page marks itself (lib/pageCard.ts). */
export type SquadCardRef = { ticketId: string; uuid: string } | { huddleId: string; learningId: string } | { chat: string; id: string };

/** One line of a huddle roster (src/huddle/huddle-roster.ts): `count` participants from a preset or a free-form role. */
export interface RosterEntry {
  botId?: string;
  roleId?: string;
  unavailable?: boolean;
  /** Creation only. Omit to use the saved effort. */
  huddleEffort?: string;
  preset?: string;
  role?: string;
  count?: number;
  focus?: string;
  model?: string | null;
  mode?: HuddleMode;
  workspace?: "shared" | "own";
  lead?: boolean;
  canEdit?: boolean;
  handle?: string;
  /** Runs the huddle instead of @main (one entry, count 1; made a lead). */
  host?: boolean;
  prompt?: string;
  /** Pins the teammate that fills this seat (the start form's swap). */
  teammate?: string;
  /** Who fills the seat (GET /huddle-templates only; never saved or sent). */
  fill?: SeatFill;
}

/** A squad seat's filling (contracts/api.md "Squads: seats name teammates"). */
export interface SeatFill {
  state: "teammate" | "gallery" | "missing" | "one-off";
  teammate: string | null;
  /** The gallery entry when a teammate of another name fills it ("in place of Designer"). */
  inPlaceOf: string | null;
  /** The user's teammates made from that entry, edited last first. */
  choices: string[];
  gallery?: string | null;
}

export type HuddleMode = "tagged" | "monitor";

/** A huddle participant as the daemon shows it (src/huddle/huddle.ts ParticipantView). */
export interface HuddleParticipant {
  botId?: string;
  roleId?: string;

  handle: string;
  role: string;
  preset: string | null;
  focus?: string;
  model: string | null;
  mode: HuddleMode;
  lead: boolean;
  canEdit: boolean;
  workspace: "shared" | "own";
  /** done: finished its job (only a lead, @main or the user wakes it). blocked: waiting on something (statusReason).
   *  paused: its AI can't run now; it waits or is paused until `ai.until` (statusReason says why). */
  status: "working" | "idle" | "stopped" | "failed" | "done" | "blocked" | "paused";
  statusReason?: string | null;
  kind: "agent" | "ticket-main" | "human";
  ticketId?: string | null;
  joinedAt: string;
  lastActivity?: string | null;
  costUsd?: number;
  /** ≈ cost of the turn it is in now, not yet in costUsd. */
  liveCostUsd?: number;
  /** A helper agent's plan % (agents only). */
  planUsed?: PlanUsed;
  /** Its conversation's size at its latest step (tokens Claude re-reads every step). */
  contextTokens?: number;
  error?: string | null;
  running: boolean;
  /** Read-only agent: the host branch and commit its snapshot shows. */
  snapshot?: { branch: string | null; sha: string } | null;
  sessionId?: string | null;
  /** May change files: its own copy of the ticket's folder, once made. */
  copy?: { kind: "git" | "folder"; dir: string; at: string } | null;
  /** The AI its conversation runs on (agents). */
  provider?: ProviderId | null;
  /** A helper's AI: saved against now, and why they differ (agents only; contracts/api.md "Huddles: a helper's AI"). */
  ai?: SeatAi | null;
  /** Its teammate was deleted while the huddle went on: the seat stays, under the name it had. */
  gone?: boolean;
  /** What it is doing, in a few words ("Reading a.rs", "Found 3 things", "Rests till 16:00"); helpers only. */
  doing?: string | null;
}

/** What a helper runs on (null model or effort: the board's for that AI). */
export interface SeatChoice {
  provider: ProviderId;
  model: string | null;
  effort: string | null;
}

/** A helper's AI in a running huddle (the server's `seat_ai::view`). */
export interface SeatAi {
  /** Its teammate's pick (`picked`: chosen by hand), or the gallery's AI for a one-off seat. */
  saved: SeatChoice & { picked: boolean; from: "teammate" | "gallery" };
  /** What it runs on now (before its first run: the saved choice). */
  now: SeatChoice;
  /** fallback: on another AI for the rest of the huddle; waiting/paused: until `until`. */
  state: "saved" | "fallback" | "waiting" | "paused";
  until: string | null;
  /** "Codex hit its usage limit". */
  reason: string | null;
  /** The status line for the screen; null when on its saved AI. */
  line: string | null;
  /** Runs on an AI other than Claude: on the user's plan, no dollars. */
  onPlan: boolean;
  /** Its teammate was added from the gallery by itself just before it joined. */
  newFromGallery: boolean;
  /** Paused only because the whole meeting waits for everyone to have credit (`waitUntil` on the huddle). */
  meeting?: boolean;
}

/** Changes a helper handed in from its copy (src/core/types.ts HandIn). */
export interface HandIn {
  id: string;
  from: string;
  summary: string;
  files: { path: string; change: "added" | "changed" | "removed" }[];
  status: "waiting" | "accepted" | "rejected" | "conflict";
  at: string;
  by?: string | null;
  decidedAt?: string | null;
  reason?: string | null;
  conflicts?: string[];
}

/** One step of a huddle participant's session (src/huddle/huddle-session.ts SessionStep). */
export interface SessionStep {
  i: number;
  kind: "text" | "tool" | "post" | "wake";
  text: string;
  at: string | null;
  id?: string;
  out?: string;
  error?: true;
  pending?: true;
  seq?: number;
}

/** A participant's own session for the read-only viewer (src/huddle/huddle-session.ts ParticipantSession). */
export interface ParticipantSession {
  handle: string;
  kind: HuddleParticipant["kind"];
  role: string;
  model: string | null;
  mode: HuddleMode;
  status: HuddleParticipant["status"];
  live: boolean;
  costUsd: number;
  sessionId: string | null;
  /** Set for a helper on another AI than Claude, whose steps aren't read yet: say so instead of "No steps". */
  stepsNote?: string | null;
  snapshot: { branch: string | null; sha: string } | null;
  ticketId: string | null;
  file: string | null;
  steps: SessionStep[];
  total: number;
  hasMore: boolean;
  current: number | null;
}

export interface HuddleFinding {
  id: string;
  text: string;
  by: string;
  status: "open" | "resolved";
  resolvedBy: string | null;
  at: string;
}

export interface Huddle {
  id: string;
  hostTicket: string;
  hostTitle: string | null;
  status: "live" | "stopped" | "closed";
  maxParticipants: number;
  participants: HuddleParticipant[];
  findings: HuddleFinding[];
  invited: string[];
  /** Highest message seq so far (the message count). */
  seq: number;
  /** Spending limit; the huddle stops when it is spent (default 20). Counts Claude runs only. */
  maxCostUsd?: number;
  /** Claude reached the cap while a helper on another AI was still at work: the Claude helpers stopped, the huddle runs on. */
  claudeCapped?: boolean;
  /** What its helper agents used, in plan %. */
  planUsed?: PlanUsed;
  /** maxCostUsd as plan % at the recent rate; null: no window history (show dollars). */
  planBudget?: PlanUsed | null;
  /** Why it stopped by itself: budget spent, message limit, or too long without the user (routing paused). */
  stopReason?: "budget" | "messages" | "loop" | null;
  /** The budget stopped it after its work was finished: Close is the next step, not Resume. */
  finishedAtStop?: boolean;
  /** @main or a lead asked the user to close the huddle (its summary is in the host's outputs). */
  /** @main or a lead asked to close. `closeAt`: a user huddle closes by itself then (once nothing waits for you); Keep open drops it. */
  closeRequest?: { by: string; at: string; reason: string; closeAt?: string; keptOpenAt?: string } | null;
  /** While `closeAt` is set: what still keeps it open, in plain words (null: nothing). */
  closeWaitsFor?: string | null;
  /** The lead that runs the huddle instead of @main (it gets the idle nudges, notes and hand-ins); null: @main runs it. */
  host?: string | null;
  /** Live, nobody working, no unanswered tags, no open findings; idleSince: the last message or turn. */
  quiet?: boolean;
  idleSince?: string | null;
  /** Messages tagging @you since the user last posted, acted (Stop, Resume…) or viewed the latest message; forYouSince: that seq. */
  forYou?: number;
  forYouSince?: number;
  /** Pinned brief (goal, decisions) at the head of every digest. */
  brief?: { text: string; by: string; at: string } | null;
  /** Squad (template) it was started from. */
  template?: string | null;
  /** What it was started on (a squad's topic), and the squad's host rules then. */
  topic?: string | null;
  hostRules?: string | null;
  /** Lessons agents proposed when they turned done; only the user saves them as role notes. */
  learnings?: HuddleLearning[];
  /** Learnings waiting for review (they count in forYou). */
  learningsPending?: number;
  /** Changes helpers handed in, oldest first. */
  handIns?: HandIn[];
  /** Its summary, relative to the host ticket's outputs folder (huddles/<id>/summary.md, or the older huddle-summary.md); null while there is none. */
  summary?: string | null;
  /** How many helpers are done: "4 of 6 done"; while it waits for everyone, when it starts. */
  progress?: { done: number; total: number; line: string };
  /** A meeting that waits until everyone has credit: when it starts (close it to call it off). Null once it started. */
  waitUntil?: string | null;
  /** Started without these people, and when each can come again (null: not known). */
  leftOut?: { handle: string; name: string; restsTill: string | null; why: string | null }[];
  /** The board or its AI started it (a review before landing), not the user. */
  auto?: { reason: string } | null;
  /** Called off before it started. */
  cancelledAt?: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt?: string | null;
}

/** A meeting's answer: one list without repeats, each line with who found it (the huddle's `result`). */
export interface MeetingResult {
  items: { n: number; level: "must" | "should" | "could" | null; text: string; by: string[] }[];
  /** The summary file in the ticket's outputs, when one was written. */
  summary: string | null;
}

/** About how much of Claude's 5-hour credit, from what these teammates cost before. */
export interface CreditShare { fiveHourPct: number; estimate: true }

export interface MeetingPerson {
  botId?: string;
  roleId?: string;
  role?: string;
  handle: string;
  name: string;
  ai: ProviderId;
  lead: boolean;
  canCome: boolean;
  /** When its AI can run again; null: it can now, or nobody knows when. */
  restsTill: string | null;
  why: string | null;
  credit: CreditShare | null;
}

export interface MeetingSquad {
  unavailable?: boolean;
  name: string;
  label: string;
  /** What it is good for, in one plain line. */
  purpose: string;
  people: MeetingPerson[];
  of: number;
  canCome: number;
  /** When all of them can come; null: they can now, or nobody knows when. */
  allAt: string | null;
  credit: CreditShare | null;
  /** Only those who can come now. */
  creditNow: CreditShare | null;
}

/** GET /tickets/:id/meeting/options: who can be called to this ticket's desk. */
export interface MeetingOptions {
  ticketId: string;
  squads: MeetingSquad[];
  teammates: MeetingPerson[];
  /** The ticket's open meeting (one at a time). */
  open: { id: string; waitUntil: string | null } | null;
}

/** A lesson an agent proposed (src/core/types.ts). target: "_all", a preset name, or "new" (a preset from the ad-hoc role). */
export interface HuddleLearning {
  id: string;
  from: string;
  role: string;
  preset: string | null;
  text: string;
  evidence: string;
  scope: "general" | "repo";
  status: "pending" | "saved" | "discarded";
  target: string;
  at: string;
  newRole?: boolean;
  /** A teammate the agent proposed instead of a lesson (text: its why; scope general: all boards, repo: this board). */
  teammate?: TeammateProposal;
  /** A squad the agent proposed (propose_squad; text: its why). Save it with api.saveSquad and card { huddleId, learningId }, or discardLearning. */
  squad?: SquadProposal;
}

export interface HuddleMessage {
  id: string;
  seq: number;
  ts: string;
  from: string;
  text: string;
  mentions: string[];
  kind: "message" | "finding" | "system" | "handin";
  /** Where a post came in from: the board UI, the MCP server/CLI, or a request with neither header. */
  source?: "ui" | "mcp" | "none";
  /** kind handin: the hand-in it shows. */
  handIn?: string;
  /** A helper's message: the AI and model its run was on when it posted (null model: that AI's default). Older
   *  messages, @main's and yours have none. */
  provider?: string;
  model?: string | null;
}

/** One teammate from GET /teammates: who it is, what it runs on and whether it can work now. */
export interface Teammate {
  origin?: ProviderId | null;
  botId?: string;
  handle?: string;
  eligibleDefault?: boolean;
  editTarget?: string;
  version?: string | null;
  /** Permanent ID for saved bots. */
  name: string;
  /** The plain name on the nameplate. */
  label: string;
  /** One line on what it does. */
  does: string;
  /** The face the user picked; null: its default look. */
  face: { animal?: string | null; tile?: string | null } | null;
  runsOn: { ai: ProviderId; aiName: string; model: string | null; effort: string | null; modelLabel: string | null };
  /** The AI whose own teammate this is, also after a rename; null: one the user added. */
  aiOf: ProviderId | null;
  scope: Level;
  shared?: boolean;
  gallery: string | null;
  isDefault: boolean;
  canWork: boolean;
  /** When its credit comes back (ISO), when that is known; null also for an AI that isn't signed in. */
  restsTill: string | null;
  /** Why it can't work now, one plain line. */
  why: string | null;
  /** Its instructions and how it joins meetings (what the editor needs; older servers leave them out). */
  prompt?: string;
  mode?: "tagged" | "monitor";
  lead?: boolean;
  canEdit?: boolean;
  workspace?: "shared" | "own";
  /** The jobs it does (contracts/api.md "Jobs"). */
  jobs?: TeammateJob[];
  /** Where it is right now, counted by kind ("Right now"). */
  counts?: PlaceCounts;
  /** Whether it may do jobs that read text from outside (alerts, small jobs), and why not. */
  outsideJobs?: { alerts?: boolean; can: boolean; why: string | null };
}

export interface PlaceCounts { desks: number; visiting: number; meetings: number; tasks: number; chats?: number; needsYou: number }

/** GET /api/profiles/:slug/teammates: the board's teammates, the default one first. */
export interface Teammates {
  defaultProblem?: string | null;
  legacyOwners?: { botId?: string | null; origin?: ProviderId | null; name: string; handle?: string; label: string; hidden: boolean; deleted?: boolean }[];
  coreAgent?: string | null;
  coreRevision?: number;
  boardOverride?: string | null;
  default: string | null;
  /** Nobody has been picked yet: setup's "Meet your first teammate" shows. */
  needsFirst?: boolean;
  teammates: Teammate[];
  /** Every job of the board, alerts and small first. */
  jobs?: TeammateJob[];
}

/** One place a teammate is now (GET teammates/:name/now). */
export interface TeammatePlace {
  attention?: Attention | null;
  planReady?: boolean;
  outcome?: string | null;
  kind: "desk" | "task" | "visit" | "meeting" | "chat";
  ticketId: string | null;
  huddleId: string | null;
  chatId?: string | null;
  title: string;
  state: string;
  note: string | null;
  step: number | null;
  steps: number | null;
  restsTill: string | null;
  since?: string | null;
}

export interface TeammateNow {
  name: string;
  canWork: boolean;
  restsTill?: string | null;
  why?: string | null;
  places: TeammatePlace[];
  counts: PlaceCounts;
}

/** Someone who may take a job or desk in a hand-over. */
export interface HandoverPerson {
  name: string;
  handle?: string;
  label: string;
  face: { animal?: string | null; tile?: string | null } | null;
  ai: string;
  canWork: boolean;
  restsTill: string | null;
  why: string | null;
  /** Why it can't do the jobs that read text from outside; null: it can. */
  outsideJobs: string | null;
}

export interface HandoverItem {
  attention?: Attention | null;
  planReady?: boolean;
  key: string;
  kind: string;
  title: string;
  note?: string;
  /** Null for the two jobs that cover every board. */
  board: string | null;
  boardName: string | null;
  suggested: string | null;
  takers: string[];
  ticketId?: string;
  status?: string;
  outcome?: string | null;
  state?: string;
  restsTill?: string | null;
  step?: number | null;
  steps?: number | null;
  running?: boolean;
  /** `tasks`: the kinds of task it does by default. */
  tasks?: string[];
}

/** GET teammates/:name/handover: what deleting it needs. */
export interface Handover {
  sharedVersion?: string | null;
  version?: string | null;
  name: string;
  handle?: string;
  label: string;
  scope: string;
  reset: boolean;
  canDelete: boolean;
  why: string | null;
  default: {
    versions: Record<string, [Level, boolean, string | null]>;
    effective: Record<string, unknown>;
    everywhere: boolean; boards: { board: string; boardName: string }[]; suggested: string | null; takers: string[] } | null;
  jobs: HandoverItem[];
  desks: HandoverItem[];
  leaves: { meetings: { board: string; boardName: string; ticketId: string; huddleId: string; title: string }[]; 
    /** `answers`: an answer still comes; `unanswered`: messages kept for it while it rests, which nobody answers then. */
    visits: { board: string; boardName: string; ticketId: string; title: string; answers: boolean; unanswered: number }[] };
  squads: { name: string; label: string; board: string | null; goes: boolean }[];
  people: HandoverPerson[];
}

/** Where a line of the memory came from: the user on the page or in a chat, a correction on a ticket, a meeting. */
export interface MemorySource { kind: "user" | "chat" | "teammate" | "meeting" | "ticket" | "older"; by?: string | null; ticket?: string | null; huddle?: string | null }

interface MemoryBase {
  id: string;
  text: string;
  scope: "board" | "all";
  source: MemorySource;
  date: string | null;
  /** Only in the answer of a change: what Undo takes back, and the titles of rules that became facts to make room. */
  changeId?: string | null;
  moved?: string[];
}
/** How to work: in the prompt in full; with `withUser` only in runs the user talks to. */
export interface MemoryRule extends MemoryBase { kind: "rule"; withUser?: boolean }
/** Something true about the project: only its title is in the prompt. */
export interface MemoryFact extends MemoryBase { kind: "fact"; topic: string; title: string; opened: number }
/** One line of the shared memory (contracts/api.md "Memory"). */
export type MemoryLine = MemoryRule | MemoryFact;
/** A file of Claude's own memory of the project, to read only. `opened` misses Claude's own reads: it opens these files itself. */
export interface MemoryOwn { id: string; kind: "claude"; title: string; about: string; opened: number }

export interface MemoryView {
  rules: MemoryRule[];
  facts: MemoryFact[];
  claude: MemoryOwn[];
  cap: number;
  ruleMax: number;
  factMax: number;
  titleMax: number;
  topicMax: number;
}
export interface MemoryPatch { kind?: "rule" | "fact"; text?: string; title?: string; topic?: string; scope?: "board" | "all"; withUser?: boolean }

export interface HuddleRoles {
  bots: { botId: string; name: string; label: string }[];
  roles: { roleId: string; label: string }[];
  defaultBotId: string | null;
}
