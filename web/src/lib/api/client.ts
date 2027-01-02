import type { ActivityKind, ActivityPage, WorkingItem } from "./types/activity";
import { shareSid } from "../shareMode";
import type { Loop, LoopInput, LoopPatch, LoopTest, Pass } from "../../features/schedules/automationTypes";
import type { Status } from "../../features/board/columns";
import type { ContextView } from "../../features/chat/contextText";
import type { TicketKind } from "../../features/family/family";
import type { PrStatus } from "../../features/ticket/prText";
import type { Stays } from "../../features/ticket/rewindText";
import type { SlashCommand } from "../../features/chat/slashText";
import type { TicketUsage, UsageResult } from "../../features/usage/usage";
import type { BoardMove } from "../boardOrder";
import { lane } from "./lane";
import { req } from "./request";
import { boardDown, isNoAnswer, NO_ANSWER } from "../boardDown";
import { uploadAttachment } from "./upload";
import type { TicketHit } from "../ticketLinkContext";

/** `?a=1&b=2` of the values given (none: ""). */
const queryOf = (q: Record<string, number | undefined>): string => {
  const parts = Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`);
  return parts.length ? `?${parts.join("&")}` : "";
};
import type { BoardWork, Health, Profile, RepoKind, SetupDetection, Snippet, SnippetInput, TicketPage, TicketRow, VersionHistory } from "./types/board";
import type { BrowsersState, ChromeProfile, ChromeProfileSite, CopiedLogin, CopyLoginsResult, DeviceView, LoginHealth, VisitedPage, WebPagesState } from "./types/browsers";
import type { DeskOptions, DeskUndone } from "./types/desk";
import type { DiskAccess } from "./types/diskAccess";
import type { ChatCardRef, ChatPageState, ReminderState, ChatRules, Exchange, PageCardDone, PageChatSearch, PageChatView, PageQuestion, PageTicket } from "./types/chatpage";
import type { DreamChange, DreamDay, DreamingState, Suggestions } from "./types/dreaming";
import type { DiskSpace, FreeUp, RestartState, UpdateInstall, VersionInfo } from "./types/disk";
import type { AiRemoval, AiRemoved, AiRestored, ProviderInfo } from "./types/providers";
import type { AiTool } from "./types/aiTools";
import type { GuestOptions, GuestsView, PickedMention } from "./types/guests";
import type { ClaudeDefaults, ProviderId } from "../models";
import type { ClaudeAccounts, ClaudeSignInState } from "./types/claudeSignin";
import type { AgentInfo, ChatSearch, ClaudeProject, ClaudeSession, QuickChat, SessionEntry, ToolDetail, WorkflowAgentDetail } from "./types/chat";
import type { AccountBlock, FloatingAi } from "./types/floatingAis";
import type { AgentStatus, Connection, ConnectionInput, ConnectionPatch, ConnectionsState, McpAddInput, McpConfig, McpState } from "./types/connections";
import type { FileContent, FileEntry, FileRootName, MacPath, OutputFile, TicketDiff, TicketFile } from "./types/files";
import type { RecapAnswer } from "./types/recap";
import type { DroppedPushDevice, InboxItem, NotifyPatch, NotifyState, PushDevice } from "./types/helper";
import type { GenericSquadResult, HandIn, Huddle, HuddleFinding, HuddleLearning, HuddleMessage, HuddleMode, HuddleParticipant, HuddlePreset, HuddleTemplate, LayerInfo, MeetingOptions, MeetingResult, TeammateGallery, Teammate, Teammates, TeammateNow, Handover, MemoryLine, MemoryOwn, MemoryPatch, MemoryView, Level, ParticipantSession, RosterEntry, SquadCardRef, SquadCardState, SquadDraft, TeammateCardState } from "./types/huddle";
import type { AllBoards, BoardCount, BoardItem, CronPreview, Job, LoopListRow, RoutineRun, Schedule, ScheduleHistoryItem, ScheduleInput, ScheduleListRow } from "./types/schedules";
import type { BugBlock, BugBlockId, BugReportResult, MemoryChange, MemoryChanges, RemoteState, CfState, RemoteAgentsState, RemoteAgent, RemoteAgentLog } from "./types/settings";
import type { AlwaysOk, FamilyViewRow, FeatureStatus, Handoff, HandoffInfo, Proposal, RewindResult, RewindUndoState, RunUndo, RunUndoResult, SendCard, SentComment, Ticket, TicketMode, UndoRewindResult, Workspace } from "./types/ticket";
import type { PlanSessions, PlanTotals, TeamUsage } from "./types/usage";
import type { ShareAddress, ShareMessage, ShareMessagePage, SharesState, ShareVia, ShareView } from "./types/share";

const inTicket = (ticket?: string | null) => (ticket ? `&ticket=${encodeURIComponent(ticket)}` : "");

/** `?a=1&b=2` from the defined values ("" when none). */
const query = (q: Record<string, number | undefined>) => {
  const s = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString();
  return s ? `?${s}` : "";
};
const pageChatAt = (bot: string) => `/api/chat-page/chats/${encodeURIComponent(bot)}`;
const pageCardAt = (bot: string, id: string) => `${pageChatAt(bot)}/cards/${encodeURIComponent(id)}`;
const hud = (slug: string, id?: string) => `/api/profiles/${encodeURIComponent(slug)}/huddles${id ? `/${encodeURIComponent(id)}` : ""}`;

const routineQuery = (offset: number, selected?: string, listOnly?: boolean) =>
  "?offset=" + offset + (selected ? "&selected=" + encodeURIComponent(selected) : "") + (listOnly ? "&listOnly=1" : "");
const all = (kind: string, offset: number, selected?: BoardItem, listOnly?: boolean) =>
  `/api/routines?kind=${kind}&offset=${offset}` + (selected ? `&board=${encodeURIComponent(selected.board)}&selected=${encodeURIComponent(selected.id)}` : "") + (listOnly ? "&listOnly=1" : "");
const sch = (slug: string, id?: string) =>
  `/api/profiles/${encodeURIComponent(slug)}/schedules${id ? `/${encodeURIComponent(id)}` : ""}`;

const lp = (slug: string, id?: string) =>
  `/api/profiles/${encodeURIComponent(slug)}/loops${id ? `/${encodeURIComponent(id)}` : ""}`;

const jb = (slug: string, id?: string) =>
  `/api/profiles/${encodeURIComponent(slug)}/jobs${id ? `/${encodeURIComponent(id)}` : ""}`;

const t = (slug: string, id?: string) =>
  `/api/profiles/${encodeURIComponent(slug)}/tickets${id ? `/${encodeURIComponent(id)}` : ""}`;

const shareUrl = (slug: string, id: string) => `${t(slug, id)}/share`;

/** Asks before a ticket is marked done by hand while someone else is in it (features/share); it throws NotStarted on "Not yet". */
let beforeDone: ((slug: string, id: string) => Promise<() => void> | null) | null = null;
export function setBeforeDone(fn: typeof beforeDone) { beforeDone = fn; }

const floatingUrl = (slug: string | null) => `/api/floating-ais${slug ? `?profile=${encodeURIComponent(slug)}` : ""}`;
const chatsUrl = (slug: string, id?: string) =>
  `/api/profiles/${encodeURIComponent(slug)}/chats${id ? `/${encodeURIComponent(id)}` : ""}`;

const sizes = new Map<string, Promise<number | null>>();
/** `GET /api/screenshot`'s answer; it can't change while the page is open. */
let shotAvailable: Promise<boolean> | undefined;

/** One live picture of a run's browser tab (`api.liveTab`): `src` is an object URL, `at` when it came. */
export interface LiveTabShot { src: string; browserId: string; browser: string; url: string; title: string; at: number }

export type ChatTicketDraft = { title: string; description: string; revision: string };

// A server without preconditions must reject the scope, even before its next restart.
function checkedScope(m: Teammate) {
  return m.scope === "global" ? "checked-global" : m.shared ? "checked-override" : "checked-board";
}

/**
 * Page-load calls that wait for the board's first check of the AI tools: it takes seconds soon after a board start.
 * `teammates` and `floatingAis` wait for it too, but the first setup and the chat faces need their answers, so they
 * never stand in line behind these. A page asks for them three times at most, which leaves a connection free.
 */
const aiLane = lane(1);

/** Whose folders a short path ("docs/plan.md") is looked up in; a full address needs neither. */
export type FilesOf = { board?: string; ticket?: string };
const macFile = (where: FilesOf, path: string) => `/api/mac-files/file?${new URLSearchParams({ ...where, path })}`;

export const api = {
  claudeProjects: () => req<ClaudeProject[]>("GET", "/api/claude/projects"),
  /** Claude's own default model, and the version each alias means as learned from real runs ({ fable: "5.2" }). */
  /** `slug`: with the Claude settings in that board's folder. */
  claudeDefaults: (slug?: string) => req<ClaudeDefaults & { versions?: Record<string, string>; versionsSince?: Record<string, string> }>("GET", `/api/claude/defaults${slug ? `?profile=${encodeURIComponent(slug)}` : ""}`),
  /** Every AI tickets can run on: installed, signed in, models, capabilities (kept by the server, refreshed in the background). */
  providers: () => aiLane(() => req<ProviderInfo[]>("GET", "/api/providers")),
  /** The same list, from a screen that shows plan usage (the usage popover, Settings): the server keeps Gemini's and
   *  Grok's meters polling while someone looks, and polls now when what it kept is old. */
  providersForUsage: () => aiLane(() => req<ProviderInfo[]>("GET", "/api/providers?usage=1")),
  /** "Check again": probes every AI now and answers with the new list. */
  refreshProviders: () => req<ProviderInfo[]>("POST", "/api/providers/refresh", {}),
  /** Each AI tool's installed and newest version, and its update (kept by the server, checked in the background). */
  aiTools: () => req<AiTool[]>("GET", "/api/ai-tools"),
  /** Update an AI tool: the user only; answers every AI's state. */
  updateAiTool: (id: ProviderId) => req<AiTool[]>("POST", `/api/ai-tools/${id}/update`, {}),
  /** Opens the app an AI is part of on the board's computer (Codex in ChatGPT): the user only. */
  openAiTool: (id: ProviderId) => req<{ opened: string }>("POST", `/api/ai-tools/${id}/open`, {}),
  pickFolder: () => req<{ path: string | null; error?: string }>("POST", "/api/pick-folder"),
  versionHistory: (path: string) => req<VersionHistory>("GET", `/api/version-history?path=${encodeURIComponent(path)}`),
  /** Turned on now, or `{pending: true}` while tickets change files in the folder: the board turns it on once they finish. */
  enableVersionHistory: (path: string) => req<{ changed: boolean; sha: string | null; ignored: string[]; repo: RepoKind } | { pending: true }>("POST", "/api/version-history", { path }),
  cancelVersionHistory: (path: string) => req<{ pending: false }>("POST", "/api/version-history", { path, cancel: true }),
  /** Claude plan usage (5h / weekly windows) or a plain-words error. */
  usage: (fresh = false) => req<UsageResult>("GET", `/api/usage${fresh ? "?fresh=1" : ""}`),
  /** The header's plan numbers: 5-hour and week % now, the dollar → % rates, tickets working. */
  planTotals: () => req<PlanTotals>("GET", "/api/plan"),
  /** What used a 5-hour session (`session` null: the one going on). `fresh`: after a new plan check. */
  planSessions: (session: string | null, { offset = 0, limit, fresh }: { offset?: number; limit?: number; fresh?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (session) q.set("session", session);
    if (offset) q.set("offset", String(offset));
    if (limit) q.set("limit", String(limit));
    if (fresh) q.set("fresh", "1");
    return req<PlanSessions>("GET", `/api/plan/sessions${q.size ? `?${q}` : ""}`);
  },
  version: () => req<VersionInfo>("GET", "/api/version"),
  /** Update now: the user only; 202 started, 200 with `alreadyRunning` when one runs or waits for its restart. */
  updateNow: () => req<UpdateInstall & { alreadyRunning: boolean }>("POST", "/api/update", {}),
  health: () => req<Health>("GET", "/api/health"),
  // Older servers repair missing links on GET /remote. Never fall back to that route.
  remoteStatus: () => req<RemoteState>("GET", "/api/remote/status"),
  remote: () => req<RemoteState>("GET", "/api/remote"),
  setRemote: (enabled: boolean) => req<RemoteState>("POST", "/api/remote", { enabled }),
  /** Phone access through Cloudflare: setup answers 202 and runs on; read `cfRemote` until `working` is false. */
  cfRemote: () => req<CfState>("GET", "/api/remote/cloudflare"),
  cfSaveKey: (key: string) => req<CfState>("POST", "/api/remote/cloudflare/key", { key }),
  cfSetup: (hostname: string, emails: string[]) => req<CfState>("POST", "/api/remote/cloudflare/setup", { hostname, emails }),
  cfEmails: (emails: string[]) => req<CfState>("POST", "/api/remote/cloudflare/emails", { emails }),
  cfOff: () => req<CfState>("POST", "/api/remote/cloudflare/off", {}),
  /** AI agents on other computers that use the board through the web address with their own key (user only). */
  remoteAgents: () => req<RemoteAgentsState>("GET", "/api/remote-agents"),
  /** The key comes back once and is never shown again. */
  addRemoteAgent: (name: string) => req<{ agent: RemoteAgent; key: string }>("POST", "/api/remote-agents", { name }),
  /** Revokes the key; `stopped`: the runs it started that the revoke stopped; `queued`: its waiting Ready tickets moved back to Backlog. */
  revokeRemoteAgent: (id: string) => req<{ ok: true; stopped: number; queued: number }>("DELETE", `/api/remote-agents/${encodeURIComponent(id)}`),
  /** A page of the agent's log, newest first; pass the last page's `next` as `before` for older ones. */
  remoteAgentLog: (id: string, before?: string | number | null) =>
    req<RemoteAgentLog>("GET", `/api/remote-agents/${encodeURIComponent(id)}/log${before != null ? `?before=${encodeURIComponent(String(before))}` : ""}`),
  browsers: () => req<BrowsersState>("GET", "/api/browsers"),
  renameBrowser: (deviceId: string, name: string) => req<BrowsersState>("PATCH", `/api/browsers/${encodeURIComponent(deviceId)}`, { name }),
  removeBrowser: (deviceId: string) => req<BrowsersState>("DELETE", `/api/browsers/${encodeURIComponent(deviceId)}`),
  /** Board browsers (server: board-browsers.ts, routes in http.ts /api/board-browsers). */
  addBoardBrowser: (input: { name: string; note?: string; sharing?: "shared" | "single" }) => req<BrowsersState & { added: string }>("POST", "/api/board-browsers", input),
  /** The own-Chrome opt-in: lets a ticket pick the user's own Chrome (Claude only). */
  /** Pages the user visited in any board browser that fit what they type; the last ones when that is empty. */
  browserHistory: (q: string) => req<{ pages: VisitedPage[] }>("POST", "/api/board-browsers/history", { q }),
  setOwnChrome: (on: boolean) => req<BrowsersState>("PATCH", "/api/board-browsers", { ownChrome: on }),
  updateBoardBrowser: (id: string, patch: { name?: string; keepRunning?: boolean; startUrl?: string | null; note?: string | null; sharing?: "shared" | "single"; default?: true; inApp?: boolean }) =>
    req<BrowsersState>("PATCH", `/api/board-browsers/${encodeURIComponent(id)}`, patch),
  /** Deletes its folder and logins; refused while a task uses it. */
  removeBoardBrowser: (id: string) => req<BrowsersState>("DELETE", `/api/board-browsers/${encodeURIComponent(id)}`),
  forgetBoardBrowserSite: (id: string, site: string) => req<BrowsersState>("DELETE", `/api/board-browsers/${encodeURIComponent(id)}/sites/${encodeURIComponent(site)}`),
  /** A paused task's "Sign in": the sign-in window at its page. opened false: it opens once the task using the browser is done. */
  signInPauseOpen: (id: string, slug: string, ticket: string) => req<{ ok: true; opened: boolean; message: string }>("POST", `/api/board-browsers/${encodeURIComponent(id)}/sign-in-pause/open`, { slug, ticket }),
  /** A paused task's "I'm signed in": the window closes and every task waiting on that browser goes on. */
  signInPauseDone: (id: string, slug: string, ticket: string) => req<{ ok: true }>("POST", `/api/board-browsers/${encodeURIComponent(id)}/sign-in-pause/done`, { slug, ticket }),
  /** Look around: the normal window, where tasks keep working. `opened: false`: it waits for a task. */
  openBoardBrowser: (id: string) => req<BrowsersState & { opened: boolean; message: string }>("POST", `/api/board-browsers/${encodeURIComponent(id)}/open`, {}),
  /** Sign in to a site: the sign-in window at `url`; tasks wait until it closes. `opened: false`: it waits for a task. */
  signInBoardBrowser: (id: string, url?: string) => req<BrowsersState & { opened: boolean; message: string }>("POST", `/api/board-browsers/${encodeURIComponent(id)}/sign-in`, url ? { url } : {}),
  /** Cancel: a window queued behind a working task won't open. */
  /** The window that waits behind other work opens at once; that work waits until it closes. */
  openBoardBrowserWindowNow: (id: string) => req<BrowsersState & { opened: boolean; message: string }>("POST", `/api/board-browsers/${encodeURIComponent(id)}/open-now`, {}),
  cancelBoardBrowserWindow: (id: string) => req<BrowsersState & { cancelled: boolean }>("POST", `/api/board-browsers/${encodeURIComponent(id)}/cancel-window`, {}),
  /** "I'm signed in" with no window open (signed in by picture): every task waiting on that browser goes on. */
  boardBrowserSignedIn: (id: string) => req<BrowsersState>("POST", `/api/board-browsers/${encodeURIComponent(id)}/signed-in`, {}),
  /** A live picture of a logged-out browser's login tab (an object URL; revoke it when replaced). */
  boardBrowserScreen: async (id: string): Promise<string> => {
    const r = await fetch(`/api/board-browsers/${encodeURIComponent(id)}/screen`, {
      method: "POST", headers: { "content-type": "application/json", "x-ckanban-source": "ui" }, body: "{}", cache: "no-store",
    });
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `${r.status} ${r.statusText}`);
    return URL.createObjectURL(await r.blob());
  },
  /** The web pages a ticket's agent has or had open, and whether the user can open pages here (features/webview). */
  webPages: (slug: string, id: string) => req<WebPagesState>("GET", `${t(slug, id)}/web-pages`),
  /**
   * The live picture of the tab a ticket's run works in now in a board browser (an object URL; revoke it when
   * replaced), or null when the run has no such tab now. Taken by the board on each call, never kept.
   */
  liveTab: async (slug: string, id: string, big = false): Promise<LiveTabShot | null> => {
    const r = await fetch(`/api/profiles/${encodeURIComponent(slug)}/tickets/${encodeURIComponent(id)}/live-tab${big ? "?size=big" : ""}`, { cache: "no-store" });
    if (r.status === 204) return null;
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `${r.status} ${r.statusText}`);
    const h = (k: string) => { try { return decodeURIComponent(r.headers.get(k) ?? ""); } catch { return ""; } };
    return { src: URL.createObjectURL(await r.blob()), browserId: h("x-browser-id"), browser: h("x-browser-name"), url: h("x-page-url"), title: h("x-page-title"), at: Date.now() };
  },
  /** A tap (x, y as shares of the picture) or typing passed to that login tab. */
  boardBrowserInput: (id: string, ev: { type: "click"; x: number; y: number } | { type: "text"; text: string } | { type: "key"; key: "Enter" | "Backspace" | "Tab" }) =>
    req<{ ok: true }>("POST", `/api/board-browsers/${encodeURIComponent(id)}/input`, ev),
  /** Chrome profiles on this Mac and a profile's signed-in sites (no cookie values), to copy logins from. */
  chromeProfiles: () => req<{ profiles: ChromeProfile[] }>("GET", "/api/chrome-profiles"),
  chromeProfileSites: (folder: string) => req<{ profile: ChromeProfile; sites: ChromeProfileSite[] }>("GET", `/api/chrome-profiles/${encodeURIComponent(folder)}/sites`),
  /** A one-time copy of the ticked sites' logins into a board browser (the Mac asks for its password; Google never copied). */
  copyLogins: (id: string, profile: string, sites: string[]) =>
    req<CopyLoginsResult>("POST", `/api/board-browsers/${encodeURIComponent(id)}/copy-logins`, { profile, sites }),
  /** Its copied sites and, for those and its hand sign-ins, whether each login still holds (read when its page opens). */
  copiedLogins: (id: string) => req<{ sites: CopiedLogin[]; health?: Record<string, LoginHealth> }>("GET", `/api/board-browsers/${encodeURIComponent(id)}/copied-logins`),
  closeBoardBrowser: (id: string) => req<BrowsersState & { closed: boolean; message: string }>("POST", `/api/board-browsers/${encodeURIComponent(id)}/close`),
  devices: () => req<DeviceView[]>("GET", "/api/devices"),
  saveDevice: (input: { name: string; description?: string; capacity?: number }) => req<DeviceView[]>("POST", "/api/devices", input),
  deleteDevice: (name: string) => req<DeviceView[]>("DELETE", `/api/devices/${encodeURIComponent(name)}`),
  freeDevice: (name: string, profile: string, id: string) => req<DeviceView[]>("POST", `/api/devices/${encodeURIComponent(name)}/free`, { profile, id }),
  notify: () => req<NotifyState>("GET", "/api/notify"),
  setNotify: (patch: NotifyPatch) => req<NotifyState>("POST", "/api/notify", patch),
  testNotify: (profile: string | null) =>
    req<{ ok: boolean; error: string | null; webhook: boolean; devices: number; state: NotifyState }>("POST", "/api/notify/test", profile ? { profile } : {}),
  push: () => req<{ publicKey: string; devices: PushDevice[]; dropped: DroppedPushDevice[] }>("GET", "/api/push"),
  pushSubscribe: (subscription: PushSubscriptionJSON, label: string, replaces?: string) =>
    req<PushDevice>("POST", "/api/push/subscribe", replaces ? { subscription, label, replaces } : { subscription, label }),
  pushRemove: (key: { id: string } | { endpoint: string }) => req<{ removed: boolean; devices: PushDevice[] }>("POST", "/api/push/remove", key),
  pushTest: (id: string, profile: string | null) => req<{ ok: boolean; error: string | null }>("POST", "/api/push/test", profile ? { id, profile } : { id }),
  pushVisible: (endpoint: string, visible: boolean) => req<{ ok: boolean }>("POST", "/api/push/visible", { endpoint, visible }),
  /** pending: the restart holds new runs (backstop or Restart now) until the `waiting` active runs finish; mode
   * "quiet": it waits for a moment with no run active and holds nothing; null: no restart wanted. */
  restartState: () => req<RestartState>("GET", "/api/restart"),
  /** Restart now (the user only): restarts at once; runs cut off carry on after the restart. */
  restartNow: () => req<{ running: number }>("POST", "/api/restart/now", {}),
  awakeState: () => req<{ held: boolean }>("GET", "/api/awake"),
  /** Free space for the low-disk banner. */
  diskSpace: () => req<DiskSpace>("GET", "/api/disk"),
  freeUpState: () => req<FreeUp>("GET", "/api/disk/free-up"),
  /** Starts Free up space; progress comes as `disk.freeup` events. */
  freeUp: () => req<FreeUp>("POST", "/api/disk/free-up", {}),
  /** Full Disk Access on the board's Mac; then kept by `disk-access.updated`. */
  diskAccess: () => req<DiskAccess>("GET", "/api/disk-access"),
  /** Opens Mac settings there and shows the program in Finder: the user, on that Mac, only. */
  openDiskAccess: () => req<{ opened: boolean }>("POST", "/api/disk-access/open", {}),
  /** "Don't show again", for every board. */
  dismissDiskAccess: () => req<DiskAccess>("POST", "/api/disk-access/dismiss", {}),
  /** Claude Code's own sign-in on the Mac: the strip's status, and the sheet's start, paste and cancel (user only). */
  claudeSignIn: () => req<ClaudeSignInState>("GET", "/api/claude-signin"),
  /** `account`: an added Claude account's id, or "new" for one more; left out for Claude Code's own sign-in. */
  claudeSignInStart: (account?: string) => req<ClaudeSignInState>("POST", "/api/claude-signin/start", account ? { account } : {}),
  claudeSignInPaste: (id: number, code: string) => req<ClaudeSignInState>("POST", "/api/claude-signin/paste", { id, code }),
  claudeSignInCancel: (id: number) => req<ClaudeSignInState>("POST", "/api/claude-signin/cancel", { id }),
  /** The user's Claude accounts. `check`: also ask Claude Code and the plan again; the news comes as an event. */
  claudeAccounts: (check = false) => req<ClaudeAccounts>("GET", `/api/claude-signin/accounts${check ? "?check=1" : ""}`),
  claudeAccountChoose: (id: string) => req<ClaudeAccounts>("POST", "/api/claude-signin/accounts/choose", { id }),
  claudeAccountAuto: (on: boolean) => req<ClaudeAccounts>("POST", "/api/claude-signin/accounts/auto", { on }),
  claudeAccountCredit: (on: boolean) => req<ClaudeAccounts>("POST", "/api/claude-signin/accounts/credit", { on }),
  claudeAccountRemove: (id: string) => req<ClaudeAccounts>("POST", "/api/claude-signin/accounts/remove", { id }),
  bugDraft: (ref: { profile: string; ticketId: string } | null) =>
    req<{ blocks: BugBlock[]; screenshots: string[] }>("POST", "/api/bug-report/draft", ref ?? {}),
  reportBug: (input: { title: string; description: string; include: BugBlockId[]; profile?: string; ticketId?: string }) =>
    req<BugReportResult>("POST", "/api/bug-report", { ...input, source: "ui" }),
  /** The user's boards; `teammates`: the teammates' own ones too (`ofTeammate`). */
  profiles: (teammates = false) => req<Profile[]>("GET", teammates ? "/api/profiles?teammates=1" : "/api/profiles"),
  /** One board moved: the whole order and its Less used change, saved together. */
  moveBoard: ({ slug, order, lessUsed }: BoardMove) => req<{ order: string[] }>("PUT", "/api/profiles", { order, board: slug, lessUsed }),
  createProfile: (p: { name: string; path: string; model?: string; effort?: string; ultracode?: boolean; baseBranch?: string; workspace?: Workspace; folderTurns?: boolean }) =>
    req<Profile>("POST", "/api/profiles", p),
  teamDefaults: (slug: string) => req<{ shared: Partial<Profile>; board: Profile & { teammateJobs?: { small?: string } }; small: string | null }>("GET", `/api/profiles/${slug}?teamDefaults=1`),
  saveTeamDefaults: (slug: string, teamDefaults: Partial<Profile>) => req<Partial<Profile>>("PATCH", `/api/profiles/${slug}`, { teamDefaults }),
  smallDefault: (slug: string, smallJob: string, shared: boolean) => req<void>("PATCH", `/api/profiles/${slug}`, { smallJob, ...(shared ? { teamDefaults: {} } : {}) }),
  updateProfile: (slug: string, p: Partial<Profile>) => req<Profile>("PATCH", `/api/profiles/${slug}`, p),
  /** `force`: also stops what works there (`boardWork`); without it the server refuses (409) while something does. */
  deleteProfile: (slug: string, force = false) => req<void>("DELETE", `/api/profiles/${slug}${force ? "?force=1" : ""}`),
  boardWork: (slug: string) => req<{ working: BoardWork[] }>("GET", `/api/profiles/${slug}/working`).then((r) => r.working),
  detectSetup: (slug: string) => req<SetupDetection>("POST", `/api/profiles/${slug}/detect-setup`),
  /** The done check the board suggests for the folder; an empty command when none was found. */
  detectCheck: (slug: string) => req<{ command: string; from: string | null }>("POST", `/api/profiles/${slug}/detect-check`, {}),
  /** The user's answer when the done check came back: try again, or mark the ticket done anyway. */
  /** `answers`, here and below: the question the tap stood under (the Chat page); 409 when the ticket has moved on. */
  doneCheck: (slug: string, id: string, action: "retry" | "override", answers?: string) => req<Ticket>("POST", `/api/profiles/${slug}/tickets/${id}/done-check`, { action, answers }),
  /** How many tickets the board has (all, open, Done column cards), without sending them. */
  ticketCount: (slug: string) => req<{ total: number; open: number; doneTotal: number }>("GET", `${t(slug)}?scope=count`),
  /**
   * The board's first load: unfinished work with whole families, plus the first `done` cards of Done and the `ids`
   * asked for (open tickets, search finds) with their families. doneTotal: the Done column's card count.
   */
  boardTickets: (slug: string, opts: { done?: number; ids?: string[]; after?: string | null } = {}) => req<TicketPage>("GET",
    `${t(slug)}?scope=board${opts.done ? `&done=${opts.done}` : ""}${opts.ids?.length ? `&ids=${opts.ids.map(encodeURIComponent).join(",")}` : ""}${opts.after ? `&after=${encodeURIComponent(opts.after)}` : ""}`),
  /** A page of the Done column, right after the card `after` (offset: cards in, if the daemon can't find it). */
  doneTickets: (slug: string, offset: number, after?: string | null) =>
    req<TicketPage>("GET", `${t(slug)}?scope=done&offset=${offset}${after ? `&after=${encodeURIComponent(after)}` : ""}`),
  /** These tickets with their families. */
  ticketsByIds: (slug: string, ids: string[]) => req<TicketPage>("GET", `${t(slug)}?scope=ids&ids=${ids.map(encodeURIComponent).join(",")}`),
  /** Finished tickets matching the board search (text and/or tags), a page at a time: the next after `skip` cards. */
  searchDone: (slug: string, q: string, tags: string[], skip = 0) => req<TicketPage>("GET",
    `${t(slug)}?scope=search&q=${encodeURIComponent(q)}${tags.length ? `&tags=${tags.map(encodeURIComponent).join(",")}` : ""}${skip ? `&skip=${skip}` : ""}`),
  huddleRoles: (slug: string) => req<import("./types/huddle").HuddleRoles>("GET", `/api/profiles/${encodeURIComponent(slug)}/huddle-roles`),
  huddlePresets: (slug: string) => aiLane(() => req<HuddlePreset[]>("GET", `/api/profiles/${encodeURIComponent(slug)}/huddle-presets`)),
  /** scope: global (every board) or this board. */
  saveHuddlePreset: (slug: string, p: Partial<Omit<HuddlePreset, keyof LayerInfo>> & { name: string }, scope: Level) =>
    req<HuddlePreset>("POST", `/api/profiles/${encodeURIComponent(slug)}/huddle-presets`, { ...p, scope }),
  /** Renames a teammate at its level (scope: the one asked, else the one in effect); the squads naming it follow. 409 when taken. */
  renameEditedTeammate: (slug: string, name: string, to: string, editTarget: string) =>
    req<{ editTarget: string; notesNotMoved?: string[] }>("POST", `/api/profiles/${encodeURIComponent(slug)}/huddle-presets/${encodeURIComponent(name)}/rename`, { name: to, scope: "edit", editTarget }),
  saveEditedTeammate: (slug: string, name: string, fields: Record<string, unknown>, scope: Level, editTarget: string) =>
    req<HuddlePreset>("PUT", `/api/profiles/${encodeURIComponent(slug)}/huddle-presets/${encodeURIComponent(name)}`, { ...fields, scope: "edit-" + scope, editTarget }),
  renameHuddlePreset: (slug: string, name: string, to: string, scope?: Level) =>
    req<{ teammate: HuddlePreset; squads: string[] }>("POST", `/api/profiles/${encodeURIComponent(slug)}/huddle-presets/${encodeURIComponent(name)}/rename`, { name: to, proposal: true, ...(scope ? { scope } : {}) }),
  /** Deletes a teammate at one level: it falls back to the level below (all boards, then built-in), or goes away. */
  deleteHuddlePreset: (slug: string, name: string, scope: Level) =>
    req<{ reset: boolean; presets: HuddlePreset[] }>("DELETE", `/api/profiles/${encodeURIComponent(slug)}/huddle-presets/${encodeURIComponent(name)}?scope=${scope}`),
  /** The gallery of built-in teammates, with this board's default AI and every AI's state and models (Runs on sheet). */
  teammateGallery: (slug: string) => req<TeammateGallery>("GET", `/api/profiles/${encodeURIComponent(slug)}/teammate-gallery`),
  /** The board's teammates: the default one first, with what each runs on and whether it can work now. */
  teammates: (slug: string) => req<Teammates>("GET", `/api/profiles/${encodeURIComponent(slug)}/teammates`),
  /** Setup: makes the first teammate on `ai` under the name on its nameplate; `also`: other signed-in AIs that join. */
  firstTeammate: (slug: string, first: { ai: ProviderId; name?: string; also?: ProviderId[] }) =>
    req<Teammates>("POST", `/api/profiles/${encodeURIComponent(slug)}/teammates/first`, first),
  /** Who starts at every new ticket (scope: this board or every board). */
  setDefaultTeammate: (slug: string, name: string, scope: Level | "core" | "inherit",
    prior?: Pick<Teammates, "coreRevision" | "default" | "boardOverride">, boardOverride?: string | null) =>
    req<Teammates>("POST", `/api/profiles/${encodeURIComponent(slug)}/teammates/default`, {
      name, scope, boardOverride,
      expected: prior && { coreRevision: prior.coreRevision ?? 0, default: prior.default, boardOverride: prior.boardOverride ?? null },
    }),
  /** Where a teammate is right now on this board. */
  teammateNow: (slug: string, name: string) => req<TeammateNow>("GET", `/api/profiles/${encodeURIComponent(slug)}/teammates/${encodeURIComponent(name)}/now`),
  /** Edits a saved teammate (any, an AI's own too): only the fields given change. */
  updateTeammate: (slug: string, name: string, p: Record<string, unknown>, scope: Level | Teammate) =>
    req<HuddlePreset>("PUT", `/api/profiles/${encodeURIComponent(slug)}/huddle-presets/${encodeURIComponent(name)}`,
      { ...p, ...(typeof scope === "string" ? { scope } : { scope: checkedScope(scope), expectedVersion: scope.version ?? null }) }),
  /** Who does which job (`alerts`, `small`, `schedule:<id>`). */
  setJobs: (slug: string, jobs: Record<string, string>, scope?: Level) =>
    req<Teammates>("PUT", `/api/profiles/${encodeURIComponent(slug)}/jobs`, { jobs, ...(scope ? { scope } : {}) }),
  /** What deleting a teammate needs: its jobs and desks with their takers, a new default. */
  handover: (slug: string, m: Teammate) => req<Handover>("GET", `/api/profiles/${encodeURIComponent(slug)}/teammates/${encodeURIComponent(m.name)}/handover?scope=${checkedScope(m)}`),
  /** Hands everything over and deletes the teammate; 409 carries `missing` and a fresh `handover`. */
  deleteTeammate: (slug: string, m: Teammate, review: Handover, takers: Record<string, string>, def: string | null) =>
    req<Teammates & { deleted: { id: string; name: string; handle?: string; label: string } }>("POST", `/api/profiles/${encodeURIComponent(slug)}/teammates/${encodeURIComponent(m.name)}/delete`,
      { scope: checkedScope(m), expectedVersion: review.version ?? null, expectedDefault: review.default, expectedSharedVersion: review.sharedVersion, takers, ...(def ? { default: def } : {}) }),
  undoDeleteTeammate: (slug: string, id: string) =>
    req<Teammates & { restored: { name: string; desksKept: { title: string; who: string }[] } }>("POST", `/api/profiles/${encodeURIComponent(slug)}/teammates/undo-delete`, { id }),
  /** What removing an AI from "Your AIs" changes, for all boards. */
  aiRemoval: (slug: string, ai: ProviderId) => req<AiRemoval>("GET", `/api/profiles/${encodeURIComponent(slug)}/ais/${ai}/removal`),
  /** Removes it; 409 carries a fresh `removal`. */
  removeAi: (slug: string, ai: ProviderId, body: { version: string; teammates: Record<string, "delete" | "move">; takers: Record<string, string>; default?: string }) =>
    req<{ removed: AiRemoved }>("POST", `/api/profiles/${encodeURIComponent(slug)}/ais/${ai}/remove`, body),
  undoRemoveAi: (slug: string, id: string) => req<{ restored: AiRestored }>("POST", `/api/profiles/${encodeURIComponent(slug)}/ais/undo-remove`, { id }),
  addAi: (slug: string, ai: ProviderId) => req<{ added: { ai: ProviderId; name: string; hasTeammate: boolean } }>("POST", `/api/profiles/${encodeURIComponent(slug)}/ais/${ai}/add`, {}),
  /** The shared memory: the rules, the facts, and the titles of Claude's own memory of the project. */
  memory: (slug: string) => req<MemoryView>("GET", `/api/profiles/${encodeURIComponent(slug)}/memory`),
  /** One file of Claude's own memory, with its text. */
  openMemory: (slug: string, id: string) => req<MemoryOwn & { text: string }>("GET", `/api/profiles/${encodeURIComponent(slug)}/memory/${encodeURIComponent(id)}`),
  addMemory: (slug: string, line: MemoryPatch) => req<MemoryLine>("POST", `/api/profiles/${encodeURIComponent(slug)}/memory`, line),
  editMemory: (slug: string, id: string, patch: MemoryPatch) => req<MemoryLine>("PUT", `/api/profiles/${encodeURIComponent(slug)}/memory/${encodeURIComponent(id)}`, patch),
  forgetMemory: (slug: string, id: string) => req<MemoryLine>("DELETE", `/api/profiles/${encodeURIComponent(slug)}/memory/${encodeURIComponent(id)}`),
  /** How every teammate and template was used, from the huddles on every board. */
  teamUsage: () => req<{ teammates: Record<string, TeamUsage>; templates: Record<string, TeamUsage> }>("GET", "/api/team-usage"),
  /** Every huddle on the board (live, stopped and closed). */
  boardHuddles: (slug: string, open = false) => req<Huddle[]>("GET", `${hud(slug)}${open ? "?open=1" : ""}`),
  /** Huddles the ticket hosts or takes part in. */
  huddles: (slug: string, ticketId: string) => req<Huddle[]>("GET", `${hud(slug)}?ticket=${encodeURIComponent(ticketId)}`),
  /** A huddle and its newest messages (`before`: the page before that seq; `since`: the ones after it). */
  huddle: (slug: string, id: string, q: { before?: number; since?: number; limit?: number } = {}) =>
    req<{ huddle: Huddle; you: string; messages: HuddleMessage[]; hasMore: boolean; result?: MeetingResult | null }>("GET",
      `${hud(slug, id)}${query(q)}`),
  /** Who can be called to a ticket's desk: squads and teammates, who can come now and the likely share of the credit. */
  meetingOptions: (slug: string, ticketId: string) =>
    req<MeetingOptions>("GET", `/api/profiles/${encodeURIComponent(slug)}/tickets/${encodeURIComponent(ticketId)}/meeting/options`),
  /**
   * template: a squad's name (its roster when `roster` is empty, its budget unless given, its rules as the brief).
   * topic: what this run of the squad works on (default: the ticket's title and description).
   */
  startHuddle: (slug: string, ticketId: string, roster: RosterEntry[], maxParticipants?: number, maxCostUsd?: number, template?: string, topic?: string, ownerHosts?: boolean) =>
    req<Huddle>("POST", hud(slug), { ticketId, roster, ownerHosts, maxParticipants, maxCostUsd, template, ...(topic?.trim() ? { topic: topic.trim() } : {}) }),
  /**
   * A meeting at a ticket's desk: a squad (`template`) or teammates (`roster`), with one question. `only`: these go in
   * now, the rest stay out. `waitUntil`: it starts by itself then, once everyone can come. Not both.
   */
  startMeeting: (slug: string, ticketId: string, m: { template?: string; roster?: RosterEntry[]; question?: string; only?: string[]; waitUntil?: string }) =>
    req<Huddle>("POST", hud(slug), { ticketId, ...m }),
  /** "Save as squad…": Claude writes a generic squad from a huddle (running or closed). Saves nothing; always resolves unless the request fails. */
  genericSquad: (slug: string, id: string) => req<GenericSquadResult>("POST", `${hud(slug, id)}/generic-squad`, {}),
  /**
   * Save a squad (a card's, or edited first): people with no preset become teammates at the same scope (existing ones
   * are used as they are). A squad of the same name: 409 unless replace. card: the card it came from, marked saved.
   */
  saveSquad: (slug: string, squad: SquadDraft, scope: Level, card?: SquadCardRef, replace = false) =>
    req<{ squad: HuddleTemplate; teammates: { created: string[]; reused: string[] } }>("POST", `/api/profiles/${encodeURIComponent(slug)}/squads`,
      { squad, scope, ...(card ? { card } : {}), ...(replace ? { replace } : {}) }),
  setHuddleBrief: (slug: string, id: string, text: string) => req<Huddle>("PUT", `${hud(slug, id)}/brief`, { text }),
  huddleTemplates: (slug: string) => req<HuddleTemplate[]>("GET", `/api/profiles/${encodeURIComponent(slug)}/huddle-templates`),
  saveHuddleTemplate: (slug: string, t: Omit<HuddleTemplate, keyof LayerInfo>, scope: Level) =>
    req<HuddleTemplate>("POST", `/api/profiles/${encodeURIComponent(slug)}/huddle-templates`, { ...t, scope }),
  /** Deletes a template at one level: it falls back to the level below, or goes away. */
  deleteHuddleTemplate: (slug: string, name: string, scope: Level) =>
    req<{ reset: boolean; templates: HuddleTemplate[] }>("DELETE", `/api/profiles/${encodeURIComponent(slug)}/huddle-templates/${encodeURIComponent(name)}?scope=${scope}`),
  postHuddle: (slug: string, id: string, text: string) => req<HuddleMessage>("POST", `${hud(slug, id)}/messages`, { text }),
  addHuddleParticipants: (slug: string, id: string, entry: RosterEntry) =>
    req<{ added: HuddleParticipant[]; huddle: Huddle }>("POST", `${hud(slug, id)}/participants`, entry),
  setHuddleMode: (slug: string, id: string, handle: string, mode: HuddleMode) =>
    req<Huddle>("PATCH", `${hud(slug, id)}/participants/${encodeURIComponent(handle)}`, { mode }),
  stopHuddleParticipant: (slug: string, id: string, handle: string) =>
    req<Huddle>("POST", `${hud(slug, id)}/participants/${encodeURIComponent(handle)}/stop`),
  /** Accept (into the ticket's folder) or reject changes a helper handed in. */
  reviewHandIn: (slug: string, id: string, handInId: string, accept: boolean, reason = "") =>
    req<HandIn>("POST", `${hud(slug, id)}/hand-ins/${encodeURIComponent(handInId)}/${accept ? "accept" : "reject"}`, { reason }),
  /** Let a helper change files: it works in its own copy of the folder and hands its changes in. */
  allowHuddleChanges: (slug: string, id: string, handle: string) =>
    req<HuddleParticipant>("POST", `${hud(slug, id)}/participants/${encodeURIComponent(handle)}/allow-changes`, {}),
  /** A failed or stopped participant is idle again (and wakes now on a live huddle). */
  restartHuddleParticipant: (slug: string, id: string, handle: string) =>
    req<Huddle>("POST", `${hud(slug, id)}/participants/${encodeURIComponent(handle)}/restart`),
  /** resume: addBudgetUsd raises the budget (needed once it is spent). */
  huddleAction: (slug: string, id: string, action: "stop" | "resume" | "close" | "keep-open", addBudgetUsd?: number) =>
    req<Huddle>("POST", `${hud(slug, id)}/${action}`, addBudgetUsd ? { addBudgetUsd } : undefined),
  /** A participant's session, read-only: newest steps last (`before`: older page; `since`: every step from that index). */
  huddleSession: (slug: string, id: string, handle: string, q: { before?: number; since?: number; limit?: number } = {}) =>
    req<ParticipantSession>("GET", `${hud(slug, id)}/participants/${encodeURIComponent(handle)}/session${query(q)}`),
  huddleSessionTool: (slug: string, id: string, handle: string, toolUseId: string) =>
    req<ToolDetail>("GET", `${hud(slug, id)}/participants/${encodeURIComponent(handle)}/session/tool/${encodeURIComponent(toolUseId)}`),
  /** Show the participant's transcript file in Finder. */
  revealHuddleSession: (slug: string, id: string, handle: string) =>
    req<{ ok: true; file: string }>("POST", `${hud(slug, id)}/participants/${encodeURIComponent(handle)}/session/reveal`),
  /** The user viewed the huddle up to message seq: the "for you" count clears up to there. */
  huddleSeen: (slug: string, id: string, seq: number) => req<Huddle>("POST", `${hud(slug, id)}/seen`, { seq }),
  /** Change a pending learning (text, scope, where it goes) before saving it. */
  editLearning: (slug: string, id: string, lid: string, patch: Partial<Pick<HuddleLearning, "text" | "scope" | "target">>) =>
    req<HuddleLearning>("PATCH", `${hud(slug, id)}/learnings/${encodeURIComponent(lid)}`, patch),
  saveLearning: (slug: string, id: string, lid: string, patch: Partial<Pick<HuddleLearning, "text" | "scope" | "target">> = {}) =>
    req<HuddleLearning>("POST", `${hud(slug, id)}/learnings/${encodeURIComponent(lid)}/save`, patch),
  discardLearning: (slug: string, id: string, lid: string) => req<HuddleLearning>("POST", `${hud(slug, id)}/learnings/${encodeURIComponent(lid)}/discard`, {}),
  /** Every role's notes (general and this board's repo notes); cap: lines per file that go into instructions. */
  /** What changed in the memory, and the weekly clean-up. */
  learned: (slug: string) => req<MemoryChanges>("GET", `/api/profiles/${encodeURIComponent(slug)}/learned`),
  /** Only how many lessons are new (the count on Memory). */
  learnedCount: (slug: string) => aiLane(() => req<{ newCount: number }>("GET", `/api/profiles/${encodeURIComponent(slug)}/learned?count=1`)),
  /** The user opened the list of changes: the new count goes back to 0. */
  learnedSeen: (slug: string) => req<MemoryChanges>("POST", `/api/profiles/${encodeURIComponent(slug)}/learned/seen`),
  /** Starts a clean-up now; `learned.updated` comes when it is done. */
  cleanMemory: (slug: string) => req<MemoryChanges>("POST", `/api/profiles/${encodeURIComponent(slug)}/learned/clean`),
  /** Undo (or redo) a change of the memory. */
  undoLearned: (slug: string, id: string, redo = false) =>
    req<Omit<MemoryChange, "undo">>("POST", `/api/profiles/${encodeURIComponent(slug)}/learned/changes/${encodeURIComponent(id)}/${redo ? "redo" : "undo"}`),
  /** The Chat page: the switch, the chats and how many new lines they have. */
  chatPage: () => req<ChatPageState>("GET", "/api/chat-page"),
  setChatPage: (patch: { on?: boolean; home?: string; main?: string }) => req<ChatPageState>("PATCH", "/api/chat-page", patch),
  /** Every board's tickets that need the user, are ready to check or work now, and those done since `since`. */
  pageTickets: (since: string) => req<{ tickets: PageTicket[] }>("GET", `/api/chat-page/tickets?since=${encodeURIComponent(since)}`),
  /** The teammates' saved questions, newest first. Each change answers with the list as it is then. */
  pageQuestions: () => req<{ questions: PageQuestion[] }>("GET", "/api/chat-page/questions"),
  /** 409: it changed since `rev`, or is closed. A repeated `requestId` is taken once. */
  answerQuestion: (id: string, m: { text: string; typed: boolean; rev: number; requestId: string }, signal?: AbortSignal) =>
    req<{ questions: PageQuestion[] }>("POST", `/api/chat-page/questions/${encodeURIComponent(id)}/answer`, m, signal),
  pressQuestion: (id: string, what: "dismiss" | "reopen" | "snooze" | "unsnooze", body: Record<string, unknown> = {}) =>
    req<{ questions: PageQuestion[] }>("POST", `/api/chat-page/questions/${encodeURIComponent(id)}/${what}`, body),
  /** The reply that asked, as a search's hit; `uuid` null while it is still being written. */
  questionPlace: (id: string) => req<{ bot: string; uuid: string | null; before: string | null }>("GET", `/api/chat-page/questions/${encodeURIComponent(id)}/place`),
  reminderState: (bot: string, id: string) => req<ReminderState>("GET", `${pageChatAt(bot)}/reminders/${encodeURIComponent(id)}`),
  pressReminder: (bot: string, id: string, what: "done" | "later" | "undo", rev: number, until?: string) =>
    req<ReminderState>("POST", `${pageChatAt(bot)}/reminders/${encodeURIComponent(id)}/${what}`, { rev, until }),
  pageChat: (bot: string, before?: string | null) => req<PageChatView>("GET", `${pageChatAt(bot)}${before ? `?before=${encodeURIComponent(before)}` : ""}`),
  /** `retry`: the last question again, after a reply that was cut off.
   *  `typed`: false for a suggested answer the user tapped; `answers`: the uuid of the reply it stood under (409 once he wrote anything newer).
   *  `requestId`: a Retry repeats its message's id, and the board takes a repeated id once (`sentBefore`: when). */
  sendPageChat: (bot: string, m: { text: string; typed: boolean; answers?: string; requestId?: string } | { retry: string }, signal?: AbortSignal) =>
    req<(QuickChat & { sentBefore?: string }) | { accountBlock: AccountBlock }>("POST", `${pageChatAt(bot)}/messages`, m, signal),
  /** `reply`: the one on screen (`QuickChat.reply`). `stopped` false: another one runs by now, or none. An older board doesn't say. */
  stopPageChat: (bot: string, reply?: string) => req<{ ok: true; stopped?: boolean }>("POST", `${pageChatAt(bot)}/stop`, { reply }),
  /** A card in the chat (`PageCard`). A press takes it first, so a second one finds it taken; then it says how it ended, or
   *  gives the card back. */
  takePageCard: ({ chat, id }: ChatCardRef) => req<{ taken: number }>("POST", `${pageCardAt(chat, id)}/claim`, {}),
  freePageCard: ({ chat, id }: ChatCardRef, taken: number) => req<{ ok: true }>("POST", `${pageCardAt(chat, id)}/release`, { taken }),
  endPageCard: ({ chat, id }: ChatCardRef, done: PageCardDone & { taken?: number }) => req<{ done: PageCardDone }>("POST", `${pageCardAt(chat, id)}/done`, done),
  /** The values go to where the board's keys are kept; the teammate hears the names. */
  answerPageKeys: ({ chat, id }: ChatCardRef, answer: { keys: Record<string, string> } | { self: true }) => req<{ ok: true }>("POST", `${pageCardAt(chat, id)}/keys`, answer),
  answerPageConnect: ({ chat, id }: ChatCardRef, state: "connected" | "skipped") => req<{ ok: true }>("POST", `${pageCardAt(chat, id)}/connect`, { state }),
  /** A message to someone else: the user's Send, as `sendMessage` for a ticket's. */
  sendPageMessage: (bot: string, card: string, body: { version: number; text?: string; always?: boolean; via: "ticket" | "phone" }) =>
    req<SendCard>("POST", `${pageChatAt(bot)}/sends/${encodeURIComponent(card)}/send`, body),
  answerPageMessage: (bot: string, card: string, what: "undo" | "dismiss" | "restore") =>
    req<SendCard>("POST", `${pageChatAt(bot)}/sends/${encodeURIComponent(card)}/${what}`, {}),
  /** A message that waits its turn. 409 once it went out. */
  changeWaiting: (bot: string, id: string, text: string) => req<{ text: string }>("PUT", `${pageChatAt(bot)}/queued/${encodeURIComponent(id)}`, { text }),
  takeBackWaiting: (bot: string, id: string) => req<{ text: string }>("DELETE", `${pageChatAt(bot)}/queued/${encodeURIComponent(id)}`),
  /** `/clear`. `waits`: it takes its turn after the reply that is being written; `nothing`: there is nothing to clear. */
  freshPageChat: (bot: string) => req<{ done: "now" | "waits" | "nothing"; id?: string }>("POST", `${pageChatAt(bot)}/fresh`, {}),
  /** 409 once a message was sent since. */
  undoFreshPageChat: (bot: string, id: string) => req<{ done: "now" | "waits" }>("POST", `${pageChatAt(bot)}/fresh/undo`, { id }),
  /** A teammate's visit to another board (`PageVisit`): no answer comes from a stopped one. */
  stopVisit: (bot: string, board: string, chat: string) => req<{ ok: true; stopped: boolean }>("POST", `${pageChatAt(bot)}/trips/${encodeURIComponent(board)}/${encodeURIComponent(chat)}/stop`, {}),
  visitAgain: (bot: string, board: string, chat: string) => req<{ ok: true }>("POST", `${pageChatAt(bot)}/trips/${encodeURIComponent(board)}/${encodeURIComponent(chat)}/again`, {}),
  /** What two teammates wrote to each other, newest page first; `before`: an `older`. */
  exchange: (bot: string, board: string, chat: string, before?: number) => req<Exchange>("GET", `${pageChatAt(bot)}/talks/${encodeURIComponent(board)}/${encodeURIComponent(chat)}${before !== undefined ? `?before=${before}` : ""}`),
  /** The user has the chat in front of them: its new lines count no more. */
  seenPageChat: (bot: string) => req<{ ok: true }>("POST", `${pageChatAt(bot)}/seen`, {}),
  searchPageChat: (bot: string, q: string, from?: string) =>
    req<PageChatSearch>("GET", `${pageChatAt(bot)}/search?q=${encodeURIComponent(q)}${from ? `&from=${encodeURIComponent(from)}` : ""}`),
  pageRules: (bot: string) => req<ChatRules>("GET", `${pageChatAt(bot)}/rules`),
  savePageRules: (bot: string, revision: number, text: string) => req<ChatRules>("PUT", `${pageChatAt(bot)}/rules`, { revision, text }),
  undoPageRules: (bot: string, revision: number, target: number) => req<ChatRules>("POST", `${pageChatAt(bot)}/rules/undo`, { revision, target }),
  /** Dreaming: its settings, a night running now and what the nights used. It covers every board. */
  dreaming: () => req<DreamingState>("GET", "/api/dreaming"),
  setDreaming: (patch: { at?: string; boards?: Record<string, boolean>; suggest?: Record<string, boolean> }) => req<DreamingState>("PATCH", "/api/dreaming", patch),
  /** One day, or the newest one ("latest"). */
  dreamDay: (date: string) => req<DreamDay>("GET", `/api/dreaming/days/${encodeURIComponent(date)}`),
  /** Suggested work: at most three ideas on a board's Backlog. Every answer gives them anew; start's names the card. */
  suggestions: (slug: string) => req<Suggestions>("GET", `/api/dreaming/suggestions/${encodeURIComponent(slug)}`),
  answerSuggestion: (slug: string, id: string, act: "start" | "no" | "undo") =>
    req<Suggestions & { ticketId: string | null }>("POST", `/api/dreaming/suggestions/${encodeURIComponent(slug)}/${encodeURIComponent(id)}/${act}`, {}),
  undoDream: (id: string, redo = false) => req<DreamChange>("POST", `/api/dreaming/changes/${encodeURIComponent(id)}/${redo ? "redo" : "undo"}`),
  inviteToHuddle: (slug: string, id: string, ticketId: string) => req<HuddleParticipant>("POST", `${hud(slug, id)}/invite`, { ticketId }),
  huddleFindings: (slug: string, id: string, action: "add" | "resolve", arg: { text?: string; id?: string }) =>
    req<HuddleFinding[]>("POST", `${hud(slug, id)}/findings`, { action, ...arg }),
  /** ticket: in that ticket's copy of the folder (the board folder when it has none). */
  files: (slug: string, path: string, ticket?: string | null) =>
    req<{ path: string; entries: FileEntry[]; more?: number }>("GET", `/api/profiles/${encodeURIComponent(slug)}/files?path=${encodeURIComponent(path)}${inTicket(ticket)}`),
  file: (slug: string, path: string, ticket?: string | null) =>
    req<FileContent>("GET", `/api/profiles/${encodeURIComponent(slug)}/file?path=${encodeURIComponent(path)}${inTicket(ticket)}`),
  ticket: (slug: string, id: string) => req<Ticket>("GET", t(slug, id)),
  /** A page of the board's chats, latest first; next: pass it as `before` for the older ones (null: none left). ai: only the chats with that face. */
  chats: async (slug: string, before?: string | null, ai?: string, q?: string, signal?: AbortSignal) => {
    // Search scans bounded windows. An empty window can have matches further back.
    for (;;) {
      const params = new URLSearchParams({ limit: "50" });
      if (before) params.set("before", before);
      if (ai) params.set("ai", ai);
      if (q) params.set("q", q);
      const page = await req<{ chats: QuickChat[]; next: string | null }>("GET", `${chatsUrl(slug)}?${params}`, undefined, signal);
      if (!q || page.chats.length || !page.next || page.next === before) return page;
      before = page.next;
    }
  },
  chat1: (slug: string, id: string) => req<QuickChat>("GET", chatsUrl(slug, id)),
  /** A new chat starts with its first message. */
  newChat: (slug: string, text: string, ai?: string, { restartEligible = false }: { restartEligible?: boolean } = {}) => req<QuickChat>("POST", chatsUrl(slug), { text, ai, typed: restartEligible, restartEligible, requestId: crypto.randomUUID() }),
  /** Ask aside: a new chat on a copy of a working ticket's conversation, starting with this question. `mark`: whose words it is (`whose`). */
  askAside: (slug: string, ticketId: string, text: string, mark: { typed: boolean; own?: string }) => req<QuickChat>("POST", chatsUrl(slug), { text, asideOf: ticketId, ...mark }),
  /** Who can float as a chat on this board (null: no board, the AIs alone) and who does. The choice is app wide. */
  floatingAis: (slug: string | null) => req<{ ais: FloatingAi[] }>("GET", floatingUrl(slug)),
  /** off: the AIs switched off; on: the other teammates switched on; order: every id in the chosen order. */
  saveFloatingAis: (slug: string | null, choice: { expected: [string, boolean][]; off?: string[]; on?: string[]; order?: string[] }) => req<{ ais: FloatingAi[] }>("PUT", floatingUrl(slug), choice),
  chatSend: (slug: string, id: string, text: string, { expectedFace, restartEligible = false, requestId = crypto.randomUUID(), signal }: { expectedFace?: string; restartEligible?: boolean; requestId?: string; signal?: AbortSignal } = {}) => req<QuickChat & { sentBefore?: string }>("POST", `${chatsUrl(slug, id)}/messages`, { text, expectedFace, typed: restartEligible, restartEligible, requestId }, signal),
  chatStop: (slug: string, id: string) => req<QuickChat>("POST", `${chatsUrl(slug, id)}/stop`, {}),
  chatOwner: (slug: string, id: string, ai: string, expectedFace: string) => req<QuickChat>("PATCH", chatsUrl(slug, id), { ai, expectedFace }),
  chatRename: (slug: string, id: string, title: string) => req<QuickChat>("PATCH", chatsUrl(slug, id), { title }),
  chatDelete: (slug: string, id: string) => req<void>("DELETE", chatsUrl(slug, id)),
  chatTicketDraft: (slug: string, id: string, signal?: AbortSignal) =>
    req<ChatTicketDraft>("POST", `${chatsUrl(slug, id)}/ticket-draft`, {}, signal),
  /** Pass the reviewed fields and original revision on confirmation. */
  chatTicket: (slug: string, id: string, partOf?: string, draft?: ChatTicketDraft) =>
    req<{ ticket: Ticket; chat: QuickChat }>("POST", `${chatsUrl(slug, id)}/ticket`, { partOf, ...draft }),
  /** Quick chat rewind: the chat only (files are never changed back in quick chats). */
  chatRewindPreview: (slug: string, id: string, uuid: string) =>
    req<{ blocked: string | null; files: null; filesReason: "quick-chat" }>("GET", `${chatsUrl(slug, id)}/rewind?uuid=${encodeURIComponent(uuid)}`),
  chatRewind: (slug: string, id: string, uuid: string) => req<RewindResult>("POST", `${chatsUrl(slug, id)}/rewind`, { uuid }),
  chatRewindUndoState: (slug: string, id: string) => req<RewindUndoState>("GET", `${chatsUrl(slug, id)}/rewind-undo`),
  chatUndoRewind: (slug: string, id: string) => req<UndoRewindResult>("POST", `${chatsUrl(slug, id)}/rewind-undo`, {}),
  /** Fork from here in a quick chat: a new chat "<title> (fork)" ending just before the message. */
  chatFork: (slug: string, id: string, uuid: string) => req<{ id: string; text: string; chat: QuickChat }>("POST", `${chatsUrl(slug, id)}/fork`, { uuid }),
  chatConversation: (slug: string, id: string, before?: number) =>
    req<{ entries: SessionEntry[]; start: number; total: number }>("GET", `${chatsUrl(slug, id)}/conversation${before !== undefined ? `?before=${before}` : ""}`),
  chatAgentSteps: async (slug: string, id: string, index: number, tool: string, before: number) => {
    const page = await req<{ entries: SessionEntry[] }>("GET", `${chatsUrl(slug, id)}/conversation?before=${index + 1}&limit=1&stepBefore=${before}`);
    const agent = page.entries[0]?.agent;
    if (agent?.toolUseId !== tool) throw new Error("The conversation changed. Reopen the chat.");
    return agent.steps;
  },
  /** `row`: of a Chat page's reply, whose session it was. */
  chatTool: (slug: string, id: string, toolUseId: string, row?: number) => req<ToolDetail>("GET", `${chatsUrl(slug, id)}/tool/${encodeURIComponent(toolUseId)}${row === undefined ? "" : `?row=${row}`}`),
  chatSimplified: (slug: string, id: string) => req<Record<string, string>>("GET", `${chatsUrl(slug, id)}/simplified`),
  chatSimplify: (slug: string, id: string, uuid: string) => req<{ text: string; cached: boolean }>("POST", `${chatsUrl(slug, id)}/simplify`, { uuid }),
  sessions: (slug: string) => req<ClaudeSession[]>("GET", `/api/profiles/${encodeURIComponent(slug)}/sessions`),
  followUpWork: (slug: string, id: string, input: { title: string; body: string; start?: boolean; teammate?: string }) =>
    req<Ticket>("POST", `${t(slug, id)}/follow-up-work`, input),
  /** requestId: the same one again gives the copy it made. */
  branchTicket: (slug: string, id: string, requestId?: string) => req<{ ticket: Ticket; warning: string | null }>("POST", `${t(slug, id)}/branch`, requestId ? { requestId } : undefined),
  /** external: the session is open in a terminal the board can't close (nothing changed). */
  freshSession: (slug: string, id: string) => req<{ ticket: Ticket; external: boolean }>("POST", `${t(slug, id)}/fresh-session`),
  /** "Fresh chat (keeps status)": the next message starts a new Claude session; chat history, status and outputs stay. */
  freshChat: (slug: string, id: string) => req<Ticket>("POST", `${t(slug, id)}/fresh-chat`),
  takeOver: (slug: string, id: string) => req<{ ticket: Ticket; external: boolean }>("POST", `${t(slug, id)}/take-over`),
  outputs: (slug: string, id: string) => req<OutputFile[]>("GET", `${t(slug, id)}/outputs`),
  outputUrl: (slug: string, id: string, name: string) => `${t(slug, id)}/outputs/${name.split("/").map(encodeURIComponent).join("/")}`,
  outputDownloadUrl: (slug: string, id: string, name: string) => `${api.outputUrl(slug, id, name)}?download=1`,
  /** Share menu: reveal in Finder, copy the file to the clipboard, or start publishing it as a claude.ai page. */
  outputAction: (slug: string, id: string, name: string, action: "reveal" | "copy" | "publish") =>
    req<unknown>("POST", `${api.outputUrl(slug, id, name)}?action=${action}`),
  outputText: async (slug: string, id: string, name: string) => {
    const r = await fetch(api.outputUrl(slug, id, name)).catch((e) => {
      if (!isNoAnswer(e)) throw e;
      boardDown.suspect();
      throw new Error(NO_ANSWER);
    });
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    return r.text();
  },
  /** Which of these ticket ids are tickets, on any board (`board`: the one the page shows, preferred when an id is on several). */
  lookupTickets: (ids: string[], board?: string | null) =>
    req<{ tickets: Record<string, TicketHit> }>("POST", "/api/tickets/lookup", { ids, ...(board ? { board } : {}) }),
  /** Which of these file paths (as written in a chat message) exist in the ticket's folders. */
  findFiles: (slug: string, id: string, paths: string[]) =>
    req<{ found: Record<string, { root: FileRootName; rel: string }> }>("POST", `${t(slug, id)}/find-files`, { paths }),
  ticketFile: (slug: string, id: string, path: string) =>
    req<TicketFile>("GET", `${t(slug, id)}/file?path=${encodeURIComponent(path)}`),
  ticketFileUrl: (slug: string, id: string, path: string, download = false) =>
    `${t(slug, id)}/file?raw=1${download ? "&download=1" : ""}&path=${encodeURIComponent(path)}`,
  /** Any file on the Mac, for the board's owner only (contracts/api.md "Files on the Mac"). */
  findMacFiles: (where: FilesOf, paths: string[]) => req<{ found: Record<string, MacPath> }>("POST", "/api/mac-files/find", { ...where, paths }),
  macFile: (where: FilesOf, path: string) => req<TicketFile>("GET", macFile(where, path)),
  macFileUrl: (where: FilesOf, path: string, download = false) => `${macFile(where, path)}&raw=1${download ? "&download=1" : ""}`,
  /** The text as it is on the disk (nothing masked), and the version a save has to name. */
  macFileText: (path: string) => req<{ text: string; version: string }>("GET", `${macFile({}, path)}&edit=1`),
  /** Fails with status 409 and `body.version` when the file is no longer the one that was opened. */
  saveMacFile: (path: string, text: string, version: string) => req<{ version: string }>("PUT", "/api/mac-files/file", { path, text, version }),
  openMacFile: (where: FilesOf, path: string, action: "open" | "reveal") => req<{ ok: true }>("POST", "/api/mac-files/open", { ...where, path, action }),
  createTicket: (slug: string, input: {
    title: string; body: string; status: Status; sessionId?: string; mode?: TicketMode; parentId?: string; planKey?: string; dependsOn?: string[];
    needs?: string[]; tags?: string[]; proposedAs?: string; partOf?: string; kind?: TicketKind;
    /** This ticket's model and effort (left out = board default). */
    model?: string; effort?: string;
    /** Which AI works it (left out = inherited: the board's for a ticket of its own). */
    provider?: ProviderId;
    /** Who starts at the desk (its handle): the AI, model and effort come with it. */
    teammate?: string;
    /** The ticket is only this web link: the teammate reads it, names the ticket and suggests the next step. */
    fromLink?: string;
    /** No title, only a picture in the description: the teammate looks at it, names the ticket and suggests the next step. */
    fromPicture?: true;
    /** A repeated save carries its first try's id: the board makes one ticket from it and gives that one back
     *  (`sentBefore`: when it was made). */
    requestId?: string;
  }, signal?: AbortSignal) => req<Ticket & { sentBefore?: string }>("POST", t(slug), input, signal),
  /** Whether a new ticket's `requestId` made one (`ticket` null: deleted or moved since). */
  newTicketMade: (slug: string, requestId: string) =>
    req<{ made: boolean; ticket?: string | null }>("GET", `/api/profiles/${encodeURIComponent(slug)}/new-tickets/${requestId}`),
  /** The feature's "Where we are" status (on any ticket of its family). */
  featureStatus: (slug: string, id: string) => req<FeatureStatus>("GET", `${t(slug, id)}/status`),
  /** "Add a note": saved in the status; the main chat gets it at its next turn. */
  addStatusNote: (slug: string, id: string, text: string) => req<FeatureStatus>("POST", `${t(slug, id)}/status/notes`, { text }),
  /** The Family tab's rows: each ticket's model, cost, state and last summary. */
  familyView: (slug: string, id: string) => req<FamilyViewRow[]>("GET", `${t(slug, id)}/family-view`),
  /** Gather tickets into the feature: each under one of its groups, a new group ("new"), or the feature itself. */
  gather: (slug: string, id: string, tickets: { id: string; group: string | null }[], newGroup: string | null) =>
    req<{ gathered: Ticket[]; movedUp: { id: string; title: string; to: string }[]; skipped: { id: string; reason: string }[]; group: Ticket | null }>(
      "POST", `${t(slug, id)}/gather`, { tickets, newGroup }),
  plan: (slug: string, id: string, action: "start" | "pause" | "resume" | "done") =>
    req<Ticket>("POST", `${t(slug, id)}/plan`, { action }),
  updateTicket: (slug: string, id: string, patch: Partial<Pick<Ticket, "title" | "body" | "status" | "order" | "mode" | "notice" | "needs" | "tags" | "suggestedTags" | "model" | "effort" | "provider" | "ultracode" | "chrome" | "browsers">> & { expectedBody?: string; pinned?: boolean; skipDoneCheck?: boolean; tracking?: boolean; freshChat?: boolean; oneSession?: true; sawStatus?: Status; answers?: string }, signal?: AbortSignal, limit?: number) =>
{
    const asked = patch.status === "done" ? beforeDone?.(slug, id) : null;
    const save = () => req<Ticket>("PATCH", t(slug, id), patch, signal, limit);
    return asked ? asked.then((said) => save().then((ticket) => { said(); return ticket; })) : save();
  },
  // ---- sharing a ticket by link (features/share) ----
  shares: () => req<SharesState>("GET", "/api/shares"),
  startShare: (slug: string, id: string, body: { ownerName: string; ask: boolean }) => req<{ share: ShareView; link: string }>("POST", shareUrl(slug, id), body),
  updateShare: (slug: string, id: string, patch: { ask?: boolean; ownerName?: string; keep?: true }) => req<{ share: ShareView }>("PATCH", shareUrl(slug, id), patch),
  stopShare: (slug: string, id: string) => req<{ ended: true }>("DELETE", shareUrl(slug, id)),
  newShareLink: (slug: string, id: string) => req<{ share: ShareView; link: string }>("POST", `${shareUrl(slug, id)}/link`),
  /** name: the one on this page. When it changed meanwhile nobody is let in: 409 with the `name` and `share` of now. */
  answerJoin: (slug: string, id: string, person: string, name: string, answer: "let-in" | "not-now") =>
    req<{ share: ShareView }>("POST", `${shareUrl(slug, id)}/joins/${encodeURIComponent(person)}`, { answer, name }),
  removePerson: (slug: string, id: string, person: string) => req<{ share: ShareView }>("DELETE", `${shareUrl(slug, id)}/people/${encodeURIComponent(person)}`),
  /** "Send without asking me" for one person. */
  updatePerson: (slug: string, id: string, person: string, patch: { auto: boolean }) => req<{ share: ShareView }>("PATCH", `${shareUrl(slug, id)}/people/${encodeURIComponent(person)}`, patch),
  shareMessages: (slug: string, id: string, before?: string | null) =>
    req<ShareMessagePage>("GET", `${shareUrl(slug, id)}/messages${before ? `?before=${encodeURIComponent(before)}` : ""}`),
  sendShareMessages: (slug: string, id: string, body: { items: { id: string; version: number }[]; text?: string; via: ShareVia }) =>
    req<{ messages: ShareMessage[] }>("POST", `${shareUrl(slug, id)}/messages/send`, body),
  answerShareMessage: (slug: string, id: string, message: string, what: "undo" | "skip") =>
    req<{ messages: ShareMessage[] }>("POST", `${shareUrl(slug, id)}/messages/${encodeURIComponent(message)}/${what}`),
  setShareAddress: (hostname: string) => req<{ address: ShareAddress }>("POST", "/api/shares/address", { hostname }),
  /** cancelJobs: ids of the waiting jobs the user chose to cancel with it (left out: every job stays scheduled). */
  deleteTicket: (slug: string, id: string, cancelJobs?: string[]) =>
    req<void | { cancelledJobs: Job[] }>("DELETE", `${t(slug, id)}${cancelJobs?.length ? `?cancelJobs=${cancelJobs.map(encodeURIComponent).join(",")}` : ""}`),
  /** The Changes tab's whole list of sent line comments (null clears it). */
  setReview: (slug: string, id: string, review: SentComment[] | null) => req<Ticket>("PATCH", t(slug, id), { review }),
  /** Mark sent line comments fixed or open (the user's own answer, as Claude's answer_review does). */
  answerReview: (slug: string, id: string, answers: { id: string; fixed: boolean; note?: string }[]) =>
    req<Ticket>("PATCH", t(slug, id), { reviewAnswers: answers }),
  /** Part of parent's family (null unlinks). */
  setPartOf: (slug: string, id: string, parent: string | null, limit?: number) => req<Ticket>("PATCH", t(slug, id), { partOf: parent }, undefined, limit),
  /** "Show on board" for a task: it gets a card (true) or lives in its feature only again (false). */
  setShowOnBoard: (slug: string, id: string, on: boolean) => req<Ticket>("PATCH", t(slug, id), { showOnBoard: on }),
  /** "Make it its own work": a task becomes its own main ticket (a sub-feature while it stays linked). */
  makeOwnWork: (slug: string, id: string) => req<Ticket>("POST", `${t(slug, id)}/own-work`),
  /** Not related: the board doesn't suggest a parent for this ticket again. */
  dismissParentSuggestion: (slug: string, id: string) => req<Ticket>("PATCH", t(slug, id), { parentSuggestion: null }),
  /** Find links: Claude's suggested parents for tickets without one (nothing changes until each is set). */
  findLinks: (slug: string) =>
    req<{ links: { id: string; parent: string; reason: string }[]; checked: number }>("POST", `/api/profiles/${encodeURIComponent(slug)}/find-links`, {}),
  /** Send a Backlog ticket to another board; returns the new ticket there. */
  checkTicketMove: (slug: string, id: string, signal: AbortSignal) =>
    req<{ reason: string | null }>("GET", `${t(slug, id)}/move-check`, undefined, signal),
  moveTicketToBoard: (slug: string, id: string, board: string) => req<Ticket>("POST", `${t(slug, id)}/move`, { board }),
  /** Inbox Snooze: hide what the ticket waits for now for a day (or until its state changes). */
  followUpNow: (slug: string, id: string) => req<Ticket>("POST", `${t(slug, id)}/follow-up/now`, {}),
  stopFollowUp: (slug: string, id: string) => req<Ticket>("DELETE", `${t(slug, id)}/follow-up`, {}),
  /** auto: the page says it by itself (the ticket changed while open), not the user opening or coming back to it. */
  markSeen: (slug: string, id: string, auto = false) => req<Ticket>("POST", `${t(slug, id)}/seen`, auto ? { auto: true } : {}),
  /** body: {} for a day, { hours } (a week: 168), { forever: true } until unsnoozed (snoozeBody in snooze.ts). */
  snooze: (slug: string, id: string, body: Record<string, unknown> = {}) => req<Ticket>("POST", `${t(slug, id)}/snooze`, body),
  unsnooze: (slug: string, id: string) => req<Ticket>("DELETE", `${t(slug, id)}/snooze`),
  /** The user answered a schedule delete card: deleted deletes the schedule, kept keeps it. */
  answerHelperRuleCard: (slug: string, id: string, uuid: string, answer: { state: "added"; text: string } | { state: "dismissed" }) =>
    req<Ticket>("PUT", `${t(slug, id)}/helper-rule-cards/${encodeURIComponent(uuid)}`, answer),
  answerScheduleDeleteCard: (slug: string, id: string, uuid: string, answer: { state: "deleted"; scheduleId: string } | { state: "kept" }) =>
    req<Ticket>("PUT", `${t(slug, id)}/schedule-delete-cards/${encodeURIComponent(uuid)}`, answer),
  /** The user answered a teammate card (saved it, or dismissed it). */
  answerTeammateCard: (slug: string, id: string, uuid: string, card: Omit<TeammateCardState, "at">) =>
    req<Ticket>("PUT", `${t(slug, id)}/teammate-cards/${encodeURIComponent(uuid)}`, card),
  /** Skip: the form closes without an answer and stops waiting on the user; Claude's next turn is told it was skipped. */
  closeForm: (slug: string, id: string, uuid: string) => req<Ticket>("PUT", `${t(slug, id)}/closed-forms/${encodeURIComponent(uuid)}`, {}),
  /** Answer after all: takes the user's own Skip back while nothing has moved on since (409 otherwise). */
  reopenForm: (slug: string, id: string, uuid: string) => req<Ticket>("DELETE", `${t(slug, id)}/closed-forms/${encodeURIComponent(uuid)}`),
  /** The proposal card's "Update ticket" (write) and Undo. */
  /** write: Update ticket. auto: Start work's write, never over a hand edit; unwrite takes it back exactly (Not now).
   *  undo / restore: Undo, Restore original. */
  proposalCard: (slug: string, id: string, uuid: string, body: { action: "undo" | "restore" | "unwrite" } | { action: "write" | "auto"; proposal: Pick<Proposal, "title" | "description"> }, limit?: number) =>
    req<Ticket>("PUT", `${t(slug, id)}/proposal-cards/${encodeURIComponent(uuid)}`, body, undefined, limit),
  /** An idea a run left alone: ticket makes it a new Backlog ticket, dismissed hides it. */
  /** doing: "Check and do it here" (the page then sends the chat message); open: undo doing when that send failed. */
  answerIdea: (slug: string, id: string, ideaId: string, state: "ticket" | "dismissed" | "doing" | "open") =>
    req<Ticket>("PUT", `${t(slug, id)}/idea-cards/${encodeURIComponent(ideaId)}`, { state }),
  /** "Save these steps?": saved makes the snippet for all boards (under name), dismissed is Not now. */
  answerSnippetOffer: (slug: string, id: string, answer: { state: "saved"; name: string } | { state: "dismissed" }) =>
    req<Ticket>("PUT", `${t(slug, id)}/snippet-offer`, answer),
  /** The user dismissed a squad card (saving goes through saveSquad with the card). */
  answerSquadCard: (slug: string, id: string, uuid: string, card: Omit<SquadCardState, "at" | "teammates">) =>
    req<Ticket>("PUT", `${t(slug, id)}/squad-cards/${encodeURIComponent(uuid)}`, card),
  diff: (slug: string, id: string, ignoreWhitespace: boolean) =>
    req<TicketDiff>("GET", `${t(slug, id)}/diff${ignoreWhitespace ? "?w=1" : ""}`),
  /** fresh: "Send in a fresh chat" (the old chat stays visible, Claude no longer sees it). */
  /** `fresh`: "Send in a fresh chat". `keep`: "Send anyway" on an old chat, so the server keeps it (no automatic fresh chat).
   *  `requestId`: a Retry repeats its message's id, and the board takes a repeated id once (`sentBefore`: when).
   *  `typed: true`: the user typed the words. Without it they are ones the page put together or the user only tapped, so
   *  an @name in them calls no visitor and they are never taken for the user's.
   *  `own`: the words in such a message the user did type; the run log keeps them as theirs (`by`, `typed`).
   *  `answers`: the question it answers (PageTicket.answer.id): refused (409) once that one is answered or replaced. */
  chat: (slug: string, id: string, text: string, opts: { fresh?: boolean; keep?: boolean; typed?: boolean; own?: string; mentions?: PickedMention[]; restartEligible?: boolean; requestId?: string; answers?: string; signal?: AbortSignal } = {}) =>
    req<Ticket & { guestTurn?: string; shareMessage?: string; sentBefore?: string }>("POST", `${t(slug, id)}/chat`, { text, requestId: opts.requestId ?? crypto.randomUUID(), ...(opts.fresh ? { fresh: true } : {}), ...(opts.keep ? { keep: true } : {}), mentions: opts.mentions, typed: opts.typed === true, own: opts.own, restartEligible: opts.restartEligible === true, answers: opts.answers }, opts.signal),
  sendQueued: (slug: string, id: string, msgId: string) => req<Ticket>("POST", `${t(slug, id)}/queued/${msgId}`),
  discardQueued: (slug: string, id: string, msgId: string) => req<Ticket>("DELETE", `${t(slug, id)}/queued/${msgId}`),
  editQueued: (slug: string, id: string, msgId: string, text: string) => req<Ticket>("PATCH", `${t(slug, id)}/queued/${msgId}`, { text }),
  /** A page of the chat: the entries before `before` (default: the newest), `limit` of them (the server's default 100, at most 500). */
  conversation: (slug: string, id: string, before?: number, limit?: number, earlier?: number) =>
    req<{ entries: SessionEntry[]; start: number; total: number; title: string | null }>(
      "GET", `${t(slug, id)}/conversation${queryOf({ before, limit, earlier })}`),
  /** Who could carry on this ticket in a new chat: each AI's readiness and limit, and what the ticket used (Chrome, Connections). */
  handoffInfo: (slug: string, id: string) => req<HandoffInfo>("GET", `${t(slug, id)}/handoff`),
  /** Hand the ticket to another AI: a new chat that starts with a summary; the new AI starts at once. */
  handoff: (slug: string, id: string, provider: ProviderId) =>
    req<{ ticket: Ticket; handoff: Handoff }>("POST", `${t(slug, id)}/handoff`, { provider }),
  /** Who could sit at this ticket's desk, who rests till when, and the likely one to carry on. */
  deskOptions: (slug: string, id: string) => req<DeskOptions>("GET", `${t(slug, id)}/desk/options`),
  deskSettings: (slug: string, id: string, settings: {
    who: string; model: string | null; effort: string | null;
    expected?: { updatedAt: string; who: string; ai: ProviderId; sessionRevision: string | null; model: string | null; effort: string | null; ultracode: boolean | null };
  }) =>
    req<Ticket>("POST", `${t(slug, id)}/desk/settings`, settings),
  deskPause: (slug: string, id: string) => req<Ticket>("POST", `${t(slug, id)}/desk/pause`, {}),
  deskResume: (slug: string, id: string) => req<Ticket>("POST", `${t(slug, id)}/desk/resume`, {}),
  /** `who` sits down here and starts at once. 409 while someone works here: stop that run first. */
  deskCarry: (slug: string, id: string, who: string) => req<{ ticket: Ticket; handoff: Handoff | null }>("POST", `${t(slug, id)}/desk/carry`, { who }),
  /** Takes the last carry on back: the one before sits here again. */
  deskUndo: (slug: string, id: string) => req<{ ticket: Ticket; undone: DeskUndone }>("POST", `${t(slug, id)}/desk/undo`, {}),
  /** Whoever rests starts again by itself, at its reset. */
  deskWait: (slug: string, id: string) => req<Ticket>("POST", `${t(slug, id)}/desk/wait`, {}),
  /** "Try now": whoever rests starts at once, with the messages that wait for it. */
  deskTryNow: (slug: string, id: string, answers?: string) => req<Ticket>("POST", `${t(slug, id)}/desk/try-now`, { answers }),
  /** Rewind: what going back to one of the user's messages would change (files null: they can't be changed back, filesReason says why). */
  rewindPreview: (slug: string, id: string, uuid: string) =>
    req<{ blocked: string | null; files: { path: string; status: "A" | "D" | "M" }[] | null; filesReason: "no-history" | "no-snapshot" | null; stays?: Stays }>(
      "GET", `${t(slug, id)}/rewind?uuid=${encodeURIComponent(uuid)}`),
  /** Rewind: cut the chat before the message and, with files, put the project files back. Returns the message text. */
  rewind: (slug: string, id: string, uuid: string, files: boolean) =>
    req<RewindResult>("POST", `${t(slug, id)}/rewind`, { uuid, files }),
  /** Undo rewind: can the last rewind be put back (blocked says why not; files false: asking about the chat only). */
  rewindUndoState: (slug: string, id: string, files = true) =>
    req<RewindUndoState>("GET", `${t(slug, id)}/rewind-undo${files ? "" : "?files=0"}`),
  /** Undo rewind: the chat, and with files the project files, come back as they were just before the last rewind. */
  undoRewind: (slug: string, id: string, files = true) => req<UndoRewindResult>("POST", `${t(slug, id)}/rewind-undo`, { files }),
  /** What the ticket's last runs did (newest first): commands worth a look and the files they touched. */
  /** This ticket's chat guests and their last 30 turns with answers (reads only this ticket). */
  guests: (slug: string, id: string) => req<GuestsView>("GET", `${t(slug, id)}/guests`),
  /** Who the @ picker offers on this ticket: AIs, teammates, whether guests only read here. */
  guestOptions: (slug: string, id: string) => req<GuestOptions>("GET", `${t(slug, id)}/guest-options`),
  /** Undo a run: the ticket's runs that edited a folder without version history in place, oldest first. */
  runUndoList: (slug: string, id: string) => req<{ runs: RunUndo[] }>("GET", `${t(slug, id)}/run-undo`),
  /** Undo (or redo, once after an undo) one of those runs; kept: files left as they are now, and why. */
  runUndo: (slug: string, id: string, undoId: string, redo: boolean) =>
    req<RunUndoResult>("POST", `${t(slug, id)}/run-undo/${encodeURIComponent(undoId)}/${redo ? "redo" : "undo"}`, {}),
  /** Fork from here: a new ticket (own card, like Branch) whose chat ends just before the message; text goes in its box. */
  forkTicket: (slug: string, id: string, uuid: string) =>
    req<{ id: string; text: string; ticket: Ticket; warning: string | null }>("POST", `${t(slug, id)}/fork`, { uuid }),
  /** Saved plain-words versions of the ticket's Claude replies, by message uuid. */
  simplified: (slug: string, id: string) => req<Record<string, string>>("GET", `${t(slug, id)}/simplified`),
  /** "Say it simpler": one reply rewritten in plain words (a side call; saved, so the second time is free). */
  simplify: (slug: string, id: string, uuid: string) => req<{ text: string; cached: boolean }>("POST", `${t(slug, id)}/simplify`, { uuid }),
  /** One subagent of the ticket's conversation, with all of its steps. */
  agent: (slug: string, id: string, toolUseId: string) => req<AgentInfo>("GET", `${t(slug, id)}/agent/${encodeURIComponent(toolUseId)}`),
  /** A workflow's script ("Show script"). */
  workflowScript: (slug: string, id: string, toolUseId: string) => req<{ script: string }>("GET", `${t(slug, id)}/workflow/${encodeURIComponent(toolUseId)}/script`),
  /** One helper agent of a workflow, with all of its steps and its result. */
  workflowAgent: (slug: string, id: string, toolUseId: string, agentId: string) =>
    req<WorkflowAgentDetail>("GET", `${t(slug, id)}/workflow/${encodeURIComponent(toolUseId)}/agent/${encodeURIComponent(agentId)}`),
  /** Stop a running workflow; when Claude Code can't stop just the workflow, the whole run stops ("run"). */
  stopWorkflow: (slug: string, id: string, toolUseId: string) =>
    req<{ stopped: "workflow" | "run"; error?: string }>("POST", `${t(slug, id)}/workflow/${encodeURIComponent(toolUseId)}/stop`),
  /** A tool call's full input and output (main conversation or a subagent's). */
  tool: (slug: string, id: string, toolUseId: string) => req<ToolDetail>("GET", `${t(slug, id)}/tool/${encodeURIComponent(toolUseId)}`),
  /** What `/` can run in this ticket's chat (skills, custom commands, built-ins). */
  commands: (slug: string, id: string) => req<SlashCommand[]>("GET", `${t(slug, id)}/commands`),
  /** Skills and commands in the board's folder: the `/` picker of descriptions not tied to a ticket yet. */
  boardCommands: (slug: string) => req<SlashCommand[]>("GET", `/api/profiles/${slug}/commands`),
  /** Cost, tokens and ≈ share of the 5h plan window per run. */
  ticketUsage: (slug: string, id: string) => req<TicketUsage>("GET", `${t(slug, id)}/usage`),
  /** The Context panel (GET: the last check, POST: check now; answered once the check is over). */
  ticketContext: (slug: string, id: string, check = false) => req<ContextView>(check ? "POST" : "GET", `${t(slug, id)}/context`),
  chatContext: (slug: string, id: string, check = false) => req<ContextView>(check ? "POST" : "GET", `${chatsUrl(slug, id)}/context`),
  inbox: () => req<InboxItem[]>("GET", "/api/inbox"),
  /** "Since you left": cards on every board that changed after `since`, grouped (at most `limit` finished ones). */
  recapSince: (since: string, limit = 30) => req<RecapAnswer>("GET", `/api/tickets?scope=since&limit=${limit}&since=${encodeURIComponent(since)}`),
  /** ⌘K: every ticket that isn't Done, on every board. */
  openTickets: () => req<TicketRow[]>("GET", "/api/tickets?scope=open"),
  /** ⌘K: the Done tickets on every board that best match q (board: the one the user is on, first on ties). */
  /** Messages on every board's tickets that have every word of q (⌘K's "In chats"), newest first. */
  chatSearch: (q: string, limit = 8) =>
    req<ChatSearch>("GET", `/api/chat-search?q=${encodeURIComponent(q)}&limit=${limit}`),
  findDoneTickets: (q: string, board: string | null) =>
    req<TicketRow[]>("GET", `/api/tickets?scope=done&limit=20&q=${encodeURIComponent(q)}${board ? `&board=${encodeURIComponent(board)}` : ""}`),
  snippets: (slug: string) => req<Snippet[]>("GET", `/api/snippets?profile=${encodeURIComponent(slug)}`),
  createSnippet: (input: SnippetInput) => req<Snippet>("POST", "/api/snippets", input),
  updateSnippet: (id: string, patch: Partial<SnippetInput>) => req<Snippet>("PATCH", `/api/snippets/${encodeURIComponent(id)}`, patch),
  deleteSnippet: (id: string) => req<void>("DELETE", `/api/snippets/${encodeURIComponent(id)}`),
  /** The user's Send on a message's card: the version they saw, and the text if they changed it. Undo works for 10 seconds. */
  sendMessage: (slug: string, id: string, card: string, body: { version: number; text?: string; always?: boolean; via: "ticket" | "phone" }) =>
    req<{ card: SendCard; ticket: Ticket }>("POST", `${t(slug, id)}/send-cards/${encodeURIComponent(card)}/send`, body),
  /** Undo a Send, put the card away (Not now) or bring it back. */
  answerMessage: (slug: string, id: string, card: string, what: "undo" | "dismiss" | "restore") =>
    req<{ card: SendCard; ticket: Ticket }>("POST", `${t(slug, id)}/send-cards/${encodeURIComponent(card)}/${what}`),
  /** Current work and paged history on every board. */
  activity: () => req<{ items: WorkingItem[] }>("GET", "/api/activity"),
  activityHistory: (kind: ActivityKind | "all", before?: string | null) => {
    const query = new URLSearchParams();
    if (kind !== "all") query.set("kind", kind);
    if (before) query.set("before", before);
    return req<ActivityPage>("GET", "/api/activity/history" + (query.size ? "?" + query : ""));
  },
  alwaysOk: () => req<AlwaysOk[]>("GET", "/api/always-ok"),
  removeAlwaysOk: (id: string) => req<AlwaysOk>("DELETE", `/api/always-ok/${encodeURIComponent(id)}`),
  passes: () => req<{ passes: Pass[]; automations: number }>("GET", "/api/passes"),
  addPass: (input: { kind: Pass["kind"]; name?: string; claudeName?: string | null; url?: string; envName?: string; secret?: string; board?: string }) =>
    req<Pass>("POST", "/api/passes", input),
  deletePass: (id: string) => req<void>("DELETE", `/api/passes/${encodeURIComponent(id)}`),
  authorizePass: (id: string) => req<{ url: string }>("POST", `/api/passes/${encodeURIComponent(id)}/authorize`),
  testLoop: (slug: string, script: string, passes: string[]) => req<LoopTest>("POST", `${lp(slug)}/test`, { script, passes }),
  automationSetup: (slug: string) => req<Ticket>("POST", `/api/profiles/${encodeURIComponent(slug)}/automation-setup`),
  /** Schedules → Proactive check-ins: a Planning chat that sets up a quiet check-in schedule. */
  checkinSetup: (slug: string) => req<Ticket>("POST", `/api/profiles/${encodeURIComponent(slug)}/checkin-setup`),
  /** A key box's Save ({ keys: { NAME: value } }) or "I'll do it myself" ({ self: true }). */
  answerKeyCard: (slug: string, ticketId: string, uuid: string, answer: { keys: Record<string, string> } | { self: true }) =>
    req<Ticket>("POST", `/api/profiles/${encodeURIComponent(slug)}/tickets/${encodeURIComponent(ticketId)}/key-cards/${encodeURIComponent(uuid)}`, answer),
  /** "Remove this key" on a box a colleague filled in. */
  removeKeyCard: (slug: string, ticketId: string, uuid: string) =>
    req<Ticket>("DELETE", `/api/profiles/${encodeURIComponent(slug)}/tickets/${encodeURIComponent(ticketId)}/key-cards/${encodeURIComponent(uuid)}`),
  /** A connect box's answer: the service is connected now, or the user skipped it. Either resumes the ticket. */
  answerConnectCard: (slug: string, ticketId: string, uuid: string, state: "connected" | "skipped") =>
    req<Ticket>("POST", `/api/profiles/${encodeURIComponent(slug)}/tickets/${encodeURIComponent(ticketId)}/connect-cards/${encodeURIComponent(uuid)}`, { state }),
  /** A quick chat's key box: Save ({ keys: { NAME: value } }) or "I'll do it myself" ({ self: true }). The chat carries on by itself. */
  answerChatKeyCard: (slug: string, chatId: string, uuid: string, answer: { keys: Record<string, string> } | { self: true }) =>
    req<QuickChat>("POST", `${chatsUrl(slug, chatId)}/key-cards/${encodeURIComponent(uuid)}`, answer),
  /** A quick chat's Connect box: connected now, or skipped. The chat carries on by itself. */
  answerChatConnectCard: (slug: string, chatId: string, uuid: string, state: "connected" | "skipped") =>
    req<QuickChat>("POST", `${chatsUrl(slug, chatId)}/connect-cards/${encodeURIComponent(uuid)}`, { state }),
  answerAutomationCard: (slug: string, ticketId: string, uuid: string, loopId: string) =>
    req<Ticket>("PUT", `/api/profiles/${encodeURIComponent(slug)}/tickets/${encodeURIComponent(ticketId)}/automation-cards/${encodeURIComponent(uuid)}`, { loopId }),
  scheduleCard: (slug: string, id: string) => req<Pick<Schedule, "name" | "enabled" | "nextRunAt" | "summary"> | null>("GET", sch(slug) + "?detail=" + encodeURIComponent(id)),
  loopCard: (slug: string, id: string) => req<Pick<Loop, "autoStart" | "column"> | null>("GET", lp(slug) + "?detail=" + encodeURIComponent(id)),
  scheduleSummary: (slug: string) => req<{ total: number; enabled: number; failures: number; checkin: boolean }>("GET", sch(slug) + "?summary=1"),
  /** The same lists over every board, 20 rows at a time, board after board; each row says its board. */
  allSchedules: (offset: number, selected?: BoardItem, listOnly = false) =>
    req<AllBoards<ScheduleListRow> & { detail: (Schedule & { board: string }) | null }>("GET", all("schedules", offset, selected, listOnly)),
  allLoops: (offset: number, selected?: BoardItem, listOnly = false) =>
    req<AllBoards<LoopListRow> & { detail: (Loop & { board: string }) | null }>("GET", all("loops", offset, selected, listOnly)),
  allJobs: (offset: number, finished = false) =>
    req<AllBoards<Job>>("GET", all("jobs", offset) + (finished ? "&finished=1" : "")),
  /** How many items each board has, for the board dropdown. */
  routineCounts: (kind: "schedules" | "loops") => req<{ boards: BoardCount[]; total: number }>("GET", `/api/routines?kind=${kind}&counts=1`),
  schedulePage: (slug: string, offset: number, selected?: string, listOnly = false) =>
    req<{ rows: ScheduleListRow[];
      detail: Schedule | null; offset: number; total: number; finished: number; batch: string | null }>("GET",
      sch(slug) + routineQuery(offset, selected, listOnly)),
  finishedSchedules: (slug: string, offset: number) =>
    req<{ rows: Pick<Schedule, "id" | "name">[]; offset: number; total: number; batch: string | null; next: string | null }>("GET",
      sch(slug) + "?finished=1&offset=" + offset),
  loopPage: (slug: string, offset: number, selected?: string, listOnly = false) =>
    req<{ rows: LoopListRow[];
      detail: Loop | null; offset: number; total: number }>("GET", lp(slug) + routineQuery(offset, selected, listOnly)),
  jobPage: (slug: string, offset: number, ticketId: string | null, finished = false) =>
    req<{ rows: Job[]; offset: number; total: number; finished: number }>("GET",
      jb(slug) + "?finishedDays=7&offset=" + offset + (ticketId ? "&ticketId=" + encodeURIComponent(ticketId) : "") + (finished ? "&finished=1" : "")),
  jobBadges: (slug: string, ids: string[]) =>
    req<Record<string, { count: number; name: string; at: string }>>("GET", jb(slug) + "?badges=" + ids.map(encodeURIComponent).join(",")),
  createLoop: (slug: string, input: LoopInput & { requestId?: string }) => req<Loop>("POST", lp(slug), input),
  updateLoop: (slug: string, id: string, patch: LoopPatch) => req<Loop>("PATCH", lp(slug, id), patch),
  deleteLoop: (slug: string, id: string) => req<void>("DELETE", lp(slug, id)),
  checkLoop: (slug: string, id: string) => req<Loop>("POST", `${lp(slug, id)}/check`),
  copyLoop: (slug: string, id: string, to: string) => req<Loop>("POST", `${lp(slug, id)}/copy`, { to }),
  createSchedule: (slug: string, input: ScheduleInput) => req<Schedule>("POST", sch(slug), input),
  updateSchedule: (slug: string, id: string, patch: Partial<ScheduleInput & { enabled: boolean }>) => req<Schedule>("PATCH", sch(slug, id), patch),
  deleteSchedule: (slug: string, id: string) => req<void>("DELETE", sch(slug, id)),
  runSchedule: (slug: string, id: string) => req<{ entry: ScheduleHistoryItem; schedule: Schedule }>("POST", `${sch(slug, id)}/run`),
  routineTickets: (slug: string, kind: "schedule" | "loop", id: string, offset: number) =>
    req<{ total: number; tickets: RoutineRun[] }>("GET",
      `${t(slug)}?scope=routine&kind=${kind}&id=${encodeURIComponent(id)}&offset=${offset}`),
  scheduleHistory: (slug: string, id: string) => req<ScheduleHistoryItem[]>("GET", `${sch(slug, id)}/history`),
  /** The jobs still waiting to run that these tickets (and a main ticket's tool tickets) scheduled: a delete leaves them running. */
  waitingJobs: (slug: string, ids: string[]) => req<Job[]>("GET", `${jb(slug)}?scheduledBy=${ids.map(encodeURIComponent).join(",")}`),
  /** at: ISO instant with zone (bare times use the board computer’s zone). */
  updateJob: (slug: string, id: string, patch: { name?: string; at?: string }) => req<Job>("PATCH", jb(slug, id), patch),
  cancelJob: (slug: string, id: string) => req<Job>("POST", `${jb(slug, id)}/cancel`),
  runJobNow: (slug: string, id: string) => req<Job>("POST", `${jb(slug, id)}/run`),
  cronPreview: (expr: string) => req<CronPreview>("GET", `/api/cron/preview?expr=${encodeURIComponent(expr)}`),
  /** ckanban's connections, Claude's own connectors, the boards and the AIs (installed or not). */
  connections: (board?: string) => req<ConnectionsState>("GET", "/api/connections" + (board ? `?board=${encodeURIComponent(board)}` : "")),
  addConnection: (input: ConnectionInput) => req<Connection>("POST", "/api/connections", input),
  updateConnection: (id: string, patch: ConnectionPatch) => req<Connection>("PATCH", `/api/connections/${encodeURIComponent(id)}`, patch),
  /** Starts (or restarts, with full access) the board's sign-in: open the answer's url in a tab. */
  connectionSignIn: (id: string) => req<{ url: string }>("POST", `/api/connections/${encodeURIComponent(id)}/sign-in`),
  connectionSignOut: (id: string) => req<Connection>("POST", `/api/connections/${encodeURIComponent(id)}/sign-out`),
  /** 409 when automations use it, unless `force` (the window names them in its confirm first). */
  deleteConnection: (id: string, force = false) => req<void>("DELETE", `/api/connections/${encodeURIComponent(id)}${force ? "?force=1" : ""}`),
  connectionTools: (id: string) => req<{ name: string; description?: string }[]>("GET", `/api/connections/${encodeURIComponent(id)}/tools`),
  mcp: () => req<McpState>("GET", "/api/mcp"),
  mcpRefresh: () => req<McpState>("POST", "/api/mcp/refresh"),
  mcpAdd: (input: McpAddInput) => req<McpState>("POST", "/api/mcp", input),
  mcpRemove: (name: string, board?: string) => req<McpState>("DELETE", `/api/mcp/${encodeURIComponent(name)}${board ? `?board=${encodeURIComponent(board)}` : ""}`),
  mcpRetryMove: (name: string) => req<McpState>("POST", `/api/mcp/${encodeURIComponent(name)}/retry-move`),
  mcpLogin: (name: string) => req<McpState>("POST", `/api/mcp/${encodeURIComponent(name)}/login`),
  mcpLoginPaste: (name: string, text: string) => req<McpState>("POST", `/api/mcp/${encodeURIComponent(name)}/login-paste`, { text }),
  mcpCancelLogin: (name: string) => req<McpState>("POST", `/api/mcp/${encodeURIComponent(name)}/cancel-login`),
  mcpLogout: (name: string) => req<McpState>("POST", `/api/mcp/${encodeURIComponent(name)}/logout`),
  mcpRecheck: (name: string) => req<McpState>("POST", `/api/mcp/${encodeURIComponent(name)}/recheck`),
  mcpConfig: (name: string, board?: string) => req<McpConfig>("GET", `/api/mcp/${encodeURIComponent(name)}/config${board ? `?board=${encodeURIComponent(board)}` : ""}`),
  mcpUpdate: (name: string, input: McpAddInput) => req<McpState>("PUT", `/api/mcp/${encodeURIComponent(name)}`, input),
  agents: () => req<AgentStatus[]>("GET", "/api/agents"),
  agentInstall: (id: AgentStatus["id"]) => req<AgentStatus[]>("POST", `/api/agents/${id}/install`),
  agentUninstall: (id: AgentStatus["id"]) => req<AgentStatus[]>("POST", `/api/agents/${id}/uninstall`),
  openFile: (slug: string, path: string, ticket?: string | null) =>
    req<{ ok: true }>("POST", `/api/profiles/${encodeURIComponent(slug)}/open-file`, ticket ? { path, ticket } : { path }),
  stop: (slug: string, id: string) => req<{ stopped: boolean }>("POST", `${t(slug, id)}/stop`).then((r) => {
    if (!r.stopped) throw new Error("Your teammate is not running on this ticket.");
    return r;
  }),
  checkPr: (slug: string, id: string) => req<{ state: string | null }>("POST", `${t(slug, id)}/check-pr`),
  /** force: skip the server's 30s reuse of a fresh status. */
  prRefresh: (slug: string, id: string, force = false) => req<{ pr: PrStatus | null; ticket: Ticket }>("POST", `${t(slug, id)}/pr/refresh`, { force }),
  prSendFailures: (slug: string, id: string) => req<Ticket>("POST", `${t(slug, id)}/pr/send-failures`),
  prResolveConflicts: (slug: string, id: string) => req<Ticket>("POST", `${t(slug, id)}/pr/resolve-conflicts`),
  prMerge: (slug: string, id: string) => req<Ticket>("POST", `${t(slug, id)}/pr/merge`),
  /** Stalled run: stop it, keep waiting, or restart it in the same session. */
  stall: (slug: string, id: string, action: "stop" | "wait" | "restart") => req<Ticket>("POST", `${t(slug, id)}/stall`, { action }),
  /** Usage limit: send "continue" now. */
  limitContinue: (slug: string, id: string) => req<Ticket>("POST", `${t(slug, id)}/limit`, { action: "continue" }),
  /** Usage limit: turn the automatic continue at the reset on or off for this ticket. */
  limitAuto: (slug: string, id: string, auto: boolean) => req<Ticket>("POST", `${t(slug, id)}/limit`, { auto }),
  /** Saves a photo or file on the board and gives the URL to put in markdown; it waits out a bad line (`upload.ts`). */
  uploadAttachment,
  /** Whether this page can take a Mac screenshot (only the board opened on the Mac it runs on); asked once per page. */
  screenshotAvailable: (): Promise<boolean> =>
    (shotAvailable ??= shareSid() ? Promise.resolve(false) : fetch("/api/screenshot").then((r) => (r.ok ? r.json() : null)).then((d: any) => d?.available === true, () => false)),
  /**
   * Shows the Mac's crosshair and keeps the dragged region as an attachment: `{url}`, or `{cancelled}` after Esc. A
   * screenshot already open (409) counts as cancelled; other refusals throw with the server's words.
   */
  captureScreenshot: async (signal?: AbortSignal): Promise<{ url: string } | { cancelled: true }> => {
    const r = await fetch("/api/screenshot", { method: "POST", signal });
    const data = await r.json().catch(() => ({}));
    if (r.status === 409) return { cancelled: true };
    if (!r.ok) throw new Error((data as any).error ?? `${r.status} ${r.statusText}`);
    return (data as any).url ? { url: (data as any).url } : { cancelled: true };
  },
  /** Size of a stored attachment, fetched once per file (file cards show it). */
  attachmentSize: (stored: string): Promise<number | null> => {
    let p = sizes.get(stored);
    if (!p) {
      p = fetch(`/api/attachments/${stored}/info`).then((r) => (r.ok ? r.json() : null)).then((d: any) => d?.size ?? null, () => null);
      sizes.set(stored, p);
    }
    return p;
  },
};
