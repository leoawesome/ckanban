export type McpStatus = "connected" | "needs_auth" | "failed" | "pending" | "unknown";
/** "board": an "only this board" tool, kept by the board, not in Claude's own config. */
export type McpScope = "user" | "local" | "project" | "claude.ai" | "board" | "other";
export type McpTransport = "stdio" | "http" | "sse";

export interface McpServer {
  name: string;
  target: string;
  transport: McpTransport | null;
  scope: McpScope;
  status: McpStatus;
  message: string | null;
  /** Counts toward the header badge: failed, or needs auth after having worked before. */
  attention: boolean;
  login: {
    state: "waiting" | "failed"; url: string | null; error: string | null; startedAt: string;
    /** A claude.ai connector: sign-in happens on claude.ai. */
    claudeAi: boolean;
    /** Takes the address the sign-in page ended on (signed in on another device). */
    canPaste: boolean;
  } | null;
  /** Boards that have it as an "only this board" tool (empty: none). */
  boards: { slug: string; name: string }[];
  /** Whether it can move between "All projects" and "Only this board", and why not. */
  move: { can: boolean; why: string | null };
  /** A move's second step failed: the tool is in both places until Try again. */
  leftover: string | null;
}

export interface McpState {
  servers: McpServer[];
  unparsed: string[];
  checkedAt: string | null;
  checking: boolean;
  error: string | null;
}

export interface McpAddInput {
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  env?: { key: string; value: string }[];
  headers?: { name: string; value: string }[];
  /** Add or edit it as an "only this board" tool on this board (slug). Missing: all projects. */
  board?: string;
}

/** An outside agent that can use the board through `ckanban mcp`. */
export interface AgentStatus {
  id: "claude" | "codex";
  label: string;
  available: boolean;
  installed: boolean;
  /** Registered with this ckanban's command (false: an old path). */
  current: boolean;
  command: string | null;
  configPath: string;
}

export interface McpConfig extends McpAddInput {
  scope: McpScope;
  /** Shell line that starts a stdio server like Claude does (env included). Null for http/sse. */
  commandLine: string | null;
}

/** ask_connection's input as the chat shows it (rust/board/crates/base/src/sessions/cards.rs parse_connect_ask): the tool's name
 * as Connections lists it and Claude's one-line reason. */
export interface ConnectAsk {
  service: string;
  reason: string;
}

/** An answered key box. by: the colleague who filled it in on a shared ticket; removed: when the user took those keys out. */
export interface KeyCard {
  saved: string[];
  self?: boolean;
  at: string;
  by?: { id: string; name: string };
  removed?: string;
  /** With removed: names that stayed, because the user gave them another value since. */
  kept?: string[];
}

/** ask_keys' input as the chat shows it (src/integrations/ask-keys.ts). */
export interface KeysAsk {
  keys: { envName: string; label: string; help?: string; createUrl?: string }[];
  reason: string;
  replace: boolean;
  /** On a shared ticket's page: names the board has already, and names that can't be saved from there. */
  taken?: string[];
  refused?: string[];
}

/** The four AIs a connection can be turned on for (`provider::CLAUDE` etc. on the server). */
export type AiId = "claude" | "codex" | "gemini" | "grok";
export type AiSwitches = Record<AiId, boolean>;

/**
 * One ckanban connection (`GET /api/connections`): a service the board signs in to once, for the AIs and the
 * automations that are switched on, on all boards or the chosen ones. Kept in automation-passes.json.
 */
export interface Connection {
  id: string;
  name: string;
  /** The tool server's name in runs, fixed at creation. */
  slug: string;
  /** "mcp": the board's own sign-in; "key": a key for a server; "local": a program on this computer. */
  kind: "mcp" | "key" | "local";
  url: string | null;
  status: "connected" | "pending" | "needs_reconnect";
  /** Why it needs a sign-in (e.g. moved from an old board tool), in plain words. */
  error: string | null;
  /** Signed in for reading only: AIs can't change things until Sign in again. */
  readOnly: boolean;
  ais: AiSwitches;
  automations: boolean;
  boards: "all" | string[];
  boardNames: string[];
  signedInAt: string | null;
  usedBy: number;
  usedByNames: string[];
  /** "claude.ai Notion": Claude runs use this connection instead of that one. */
  replacesClaude: string | null;
  /** "<board>/<name>": moved from an old board tool. */
  movedFrom: string | null;
  createdAt: string;
  savedAt: string;
}

/** One of Claude's own connectors (claude.ai, user, local, project): Claude only, unless shared. */
export interface ClaudeOwn {
  name: string;
  scope: "claude.ai" | "user" | "local" | "project";
  transport: string;
  target: string | null;
  status: string;
  /** Can become a connection with "Share with every AI". */
  shareable: boolean;
  /** Why it can't be shared (Slack: only apps the workspace admin approves). */
  why: string | null;
  /** The connection id with the same address: Claude runs use that one. */
  sharedAs: string | null;
}

export interface ConnectionsState {
  teammateAccess?: string[];
  connections: Connection[];
  claude: ClaudeOwn[];
  boards: { slug: string; name: string }[];
  ais: { id: AiId; name: string; installed: boolean }[];
}

/** `POST /api/connections`: a sign-in (url), a key for a server (url + secret), Share with every AI (fromClaude) or a
 *  program from Claude's settings (claudeName). New ones start on for every AI and all boards unless given. */
export type ConnectionInput = ({ url: string; name?: string; secret?: string } | { fromClaude: string } | { claudeName: string }) & {
  ais?: Partial<AiSwitches>;
  automations?: boolean;
  boards?: "all" | string[];
};

export interface ConnectionPatch {
  name?: string;
  ais?: Partial<AiSwitches>;
  automations?: boolean;
  boards?: "all" | string[];
}
