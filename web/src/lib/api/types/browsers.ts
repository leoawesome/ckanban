/** WebSocket URL of the interactive shell in the board folder, or with `ticket` in that ticket's copy of the folder. */
export const shellSocketUrl = (slug: string, cols: number, rows: number, ticket?: string | null) =>
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/profiles/${encodeURIComponent(slug)}/shell?cols=${cols}&rows=${rows}${ticket ? `&ticket=${encodeURIComponent(ticket)}` : ""}`;

/** WebSocket URL of a ticket's web browser (features/webview). Never with a page's address in it: those reach logs. */
export const webSocketUrl = (slug: string, ticket: string) =>
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/profiles/${encodeURIComponent(slug)}/tickets/${encodeURIComponent(ticket)}/web`;

/** The same for the user's own browser on no ticket: a page beside the chat, Look around and Sign in inside the app. */
export const ownWebSocketUrl = (browser: string) =>
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/board-browsers/${encodeURIComponent(browser)}/web`;

/** A web page the ticket's agent has open (`live`) or had open in its last run. `browser`: the id of the board browser. */
export interface WebPageRow { url: string; name: string; browser?: string; live: boolean }
/** `setup`: a board browser has to be set up first. `none`: this ticket can't have one. `browser`: where another page opens. */
export interface WebPagesState { state: "ready" | "setup" | "none"; browser: { id: string; name: string } | null; pages: WebPageRow[] }

/** Shared devices a ticket's run uses now, and the ones it waits for (server: devices.ts). */
export interface TicketDevices {
  using: { name: string; since: string }[];
  waiting: { names: string[]; since: string } | null;
}

/** A ticket using or waiting for a device, on any board. */
export interface DeviceUser { kind?: "chat"; slug: string; id: string; since: string; title: string | null; board: string }

/** Devices: a shared device with who uses it and who waits. */
/** A Chrome a run listed on this Mac (server: chromes.ts). Keyed by deviceId; name is the user's ("" until named). */
export interface ChromeBrowser {
  deviceId: string;
  name: string;
  /** Claude in Chrome's own display name when last listed ("Browser 1"); it changes on reconnect. */
  label: string;
  osPlatform?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  hint?: { site: string; at: string } | null;
}

/**
 * One browser a board or ticket chose (server: chromes.rs BrowserPick): "any" board browser (no id, starts in the
 * default one), a board browser (kind "board", id = its id: a list of them is "Only these"), or the user's own Chrome
 * through Claude in Chrome (kind "chrome", id = deviceId, or "ask"). note: what it is for, told to the run.
 */
export interface BrowserPick {
  kind: "any" | "chrome" | "board" | "ask";
  id?: string;
  note?: string;
}

/** A board browser (server: board-browsers.ts): a Chrome the board starts itself, with its own saved logins. */
export interface BoardBrowserView {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  lastSite: { site: string; at: string } | null;
  /** Started with the board and restarted if it stops; never closed when idle. */
  keepRunning: boolean;
  signedIn: boolean;
  /** Page a keep-running start opens. */
  startUrl: string | null;
  /** stopped, starting, hidden (running for tasks, no window), visible (a window on the Mac), closing. */
  state: "stopped" | "starting" | "hidden" | "visible" | "closing";
  /** The sign-in window while it is open: since when, whether it is closing (the browser starts again), and the tasks
   * waiting for this browser meanwhile. "I'm signed in" ends it. Null for the Look around window. */
  plainWindow: { since: string; closing?: boolean; /** It is open inside the app, not as a Chrome window. */ app?: boolean; waiting: BrowserHolder[] } | null;
  /** Sign in and Look around open inside the app; off: as Chrome windows on the board's computer. Missing: an older board. */
  inApp?: boolean;
  /** What the last look at its pages said; "Not checked" when it hasn't been looked at yet. */
  signIn: "Signed in" | "Needs sign-in" | "Not checked";
  /** The login page's site when it needs sign-in. */
  signInSite: string | null;
  /** When it was last looked at. */
  checkedAt: string | null;
  /** Tasks using it now. */
  inUse: number;
  /** Who uses it now: a task's run, or a huddle helper on a task (`id` is that task). */
  holders: BrowserHolder[];
  /** A window was asked for while a task used it: it opens once that task is done. */
  windowPending: boolean;
  /** That window is a sign-in window. */
  signInPending?: boolean;
  /** Tasks waiting for a sign-in in it now. */
  signInWaits?: number;
  /** Last start or close problem, in plain words. */
  error: string | null;
  folder: string;
  /** What it is for ("" when not set); every AI reads it to choose a browser. */
  note: string;
  /** "shared": several tasks at once, each in its own tab; "single": one task at a time, the others wait. */
  sharing: "shared" | "single";
  /** "Any board browser" starts here; exactly one browser is the default. */
  default: boolean;
  /** Sites the user signed in to by hand in its window, newest first; loggedOut when the sign-in check now finds that
   * site's login page. Site names only. */
  signedInByHand: HandSignIn[];
  /** A one-at-a-time browser's turn (its device queue): the task that has it and how many tasks wait; null when shared. */
  turn: BrowserTurn | null;
}

/** Who has a one-at-a-time browser's turn now, and how many tasks wait in line for it. */
export interface BrowserTurn { usedBy: DeviceUser | null; waiting: number }

/** A Chrome profile on this Mac (server: login_copy.rs), to copy logins from. */
export interface ChromeProfile { folder: string; name: string }

/** A site signed in on a Chrome profile: how many cookies, and whether it is Google's (never copied; sign in by hand). */
export interface ChromeProfileSite { site: string; cookies: number; google: boolean }

/** The answer of a login copy into a board browser. */
export interface CopyLoginsResult {
  ok: true;
  copied: string[];
  cookies: number;
  /** Ticked sites that still need a sign-in by hand (Google, nothing to copy, or not readable). */
  handSignIn: string[];
  google: string[];
  message: string;
}

/** A site whose logins were copied into a board browser, from which Chrome profile (its name, and its folder to copy
 * again from; null when that profile is gone), when. */
export interface CopiedLogin { site: string; from: string; at: string; profile?: string | null }

/** Whether a copied or hand-signed-in site still has its login (server: login_health.rs): "out" because a task hit its
 * sign-in page ("task") or its login cookies ran out ("ranOut"); "endsSoon" within 7 days; "unknown" with no dates. */
export interface LoginHealth { state: "in" | "endsSoon" | "out" | "unknown"; endsAt: string | null; reason: "task" | "ranOut" | null; markedAt: string | null }

/** A site signed in to by hand in a board browser's window (server: board_browsers.rs `handSignIns`). */
export interface HandSignIn { site: string; at: string; loggedOut: boolean }

export interface BrowserHolder {
  /** It waits for the user to sign in (left out otherwise). */
  paused?: boolean;
  kind: "task" | "huddle" | "chat";
  /** The board's slug and the ticket's id. */
  slug: string;
  id: string;
  /** The ticket's title (null when it is gone) and the board's name. */
  title: string | null;
  board: string;
}

export interface BrowsersState {
  browsers: ChromeBrowser[];
  /** When a run last listed the connected Chromes, and which were connected then. */
  listedAt: string | null;
  connected: string[];
  /** The board's own browsers. */
  boardBrowsers: BoardBrowserView[];
  /** The user lets a ticket use their own Chrome (Claude in Chrome, Claude only); off by default. */
  ownChrome: boolean;
  /** Google Chrome on this Mac (board browsers need it); message in plain words when missing. */
  chrome: { installed: boolean; message: string | null };
  /** Each board's old single Chrome and its list (the list, or the old Chrome as a list of one; null: none). */
  boards: { slug: string; name: string; chrome: string | null; browsers: BrowserPick[] | null }[];
}

export interface DeviceView {
  name: string;
  description: string;
  capacity: number;
  addedByClaude?: boolean;
  lastUsedAt?: string | null;
  using: DeviceUser[];
  waiting: DeviceUser[];
}

/** A page the user visited (`browserHistory`). Titles come from the pages: words to show, nothing more. */
export interface VisitedPage {
  browser: string;
  browserName: string;
  url: string;
  title: string;
  /** The last visit, in milliseconds. */
  at: number;
  /** Opened inside the app; else it comes from Chrome's own history, where tasks' pages are too. */
  own: boolean;
  /** The words typed stand in the site's name. */
  site: boolean;
}
