/** Where a lesson the board learned came from (rust sessions/src/extras/learn.rs). */
export interface LearnSource {
  kind: "ticket" | "huddle";
  slug: string;
  id: string;
  title: string;
  /** "you" or the agent's handle. */
  by: string;
  at: string;
  quote: string;
  key: string;
  /** A huddle's host ticket. */
  ticket?: string;
}

/** One change of the memory, with its undo state (contracts/api.md "Memory"). */
export interface MemoryChange {
  id: string;
  at: string;
  /** The last two are from before Dec 2026. */
  kind: "saved" | "added" | "edited" | "forgot" | "moved" | "merged" | "shortened" | "to_fact" | "renamed" | "removed" | "clash" | "sharpened" | "rewrote";
  slug: string | null;
  text: string;
  old: string[];
  why?: string;
  /** Who changed it: "you", "chat" (a teammate, because the user said so), else the teammate that cleaned up. */
  by?: string;
  sources?: LearnSource[];
  /** Rules that became facts to make room. */
  moved?: string[];
  undoneAt?: string | null;
  /** Whether it can be undone here. */
  undo: boolean;
}

/** What changed in the memory, newest first, and the weekly clean-up. */
export interface MemoryChanges {
  changes: MemoryChange[];
  newCount: number;
  cleanedAt: string | null;
  cleaning: boolean;
  cleanError: string | null;
  /** The teammate that has the small background jobs. */
  cleaner: string | null;
}

/** Phone access over Tailscale (src/integrations/remote.ts). local: this page is open on the Mac, not the phone. */
/** One step of the Cloudflare setup (`GET /api/remote/cloudflare` `stages`, contracts/api.md). */
export interface CfStage {
  id: "key" | "domain" | "zeroTrust" | "cloudflared" | "tunnel" | "address" | "login" | "connector";
  label: string;
  /** needsYou: the user must act in Cloudflare (`message` says what). */
  state: "done" | "todo" | "working" | "failed" | "needsYou";
  message: string | null;
  link?: string;
}

/** Phone access through Cloudflare (`GET /api/remote/cloudflare`); never holds the key or the tunnel token. */
export interface CfState {
  enabled: boolean;
  ready: boolean;
  stage: string | null;
  working: boolean;
  hostname: string | null;
  url: string | null;
  qrSvg: string | null;
  allowedEmails: string[];
  teamDomain: string | null;
  keySaved: boolean;
  keyUrl: string;
  error: string | null;
  lastVisit: string | null;
  connector: "running" | "stopped" | null;
  tunnel: string | null;
  connected: boolean | null;
  stages: CfStage[];
  warning?: string;
}

export interface RemoteState {
  enabled: boolean;
  url: string | null;
  host: string | null;
  allowedLogin: string | null;
  lastVisit: string | null;
  warning?: string;
  /** Live Tailscale state on the Mac while phone access is on; missing means not checked. */
  tailscale?: "running" | "stopped" | "unavailable";
  backendState?: string;
  /** Tailscale's link to the board while on and running: ok, or a problem the board couldn't fix (serveProblem says it). */
  serve?: "ok" | "missing" | "other" | "public";
  serveProblem?: string;
  qrSvg: string | null;
  local: boolean;
}

export type BugBlockId = "env" | "ticket" | "log";

/** Context a bug report attaches; the user sees it and can leave it out. */
export interface BugBlock {
  id: BugBlockId;
  label: string;
  text: string;
}

export interface BugReportResult {
  url: string | null;
  fallbackUrl: string;
  error: string | null;
  /** Local /api/attachments/ URLs of screenshots that were not uploaded. */
  screenshots: string[];
}

/** An AI agent on another computer (like Grok) that may use the board through the web address with its own key. */
export interface RemoteAgent {
  id: string;
  name: string;
  addedAt: string;
  /** null: never used. */
  lastUsedAt: string | null;
  /** How many tools it has called. */
  actions: number;
  /** When its key was revoked: it can't use the board any more; kept so its log can still be read. */
  revokedAt?: string;
}
/** Phone access → Your web address → Remote agents (`GET /api/remote-agents`); `enabled` is whether Cloudflare is on. */
export interface RemoteAgentsState {
  enabled: boolean;
  /** The agent address, `https://<host>/mcp`; null while Cloudflare is off. */
  address: string | null;
  /** Cloudflare lets agents reach the address (it is opened only while an agent is active). */
  addressReady: boolean;
  /** Why Cloudflare hasn't opened the address for an active agent yet (the next start or add tries again); else null. */
  addressError: string | null;
  agents: RemoteAgent[];
}
/** One thing an agent did: the tool, when, and the ticket it touched (if any). */
export interface RemoteAgentLogEntry {
  at: string;
  tool: string;
  ticket: string | null;
  /** The board the ticket is on. */
  profile: string | null;
  /** The key was revoked while this call ran; the board may already have done it. */
  cutOff?: boolean;
}
/** A page of the log, newest first; `next` is the `before` value for the older page, null at the end. */
export interface RemoteAgentLog {
  entries: RemoteAgentLogEntry[];
  next: string | number | null;
}
