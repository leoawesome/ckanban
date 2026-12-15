export type AttentionKind = "stalled" | "failed" | "limit" | "blocked" | "questions" | "proposal" | "review" | "reply" | "huddle";
/** Why a ticket needs you (one server rule for cards, counts and the Inbox); since: when it started waiting. */
export interface Attention {
  kind: AttentionKind;
  label: string;
  since: string;
  /** On a main ticket: it comes from this kind of step wait ("failed": the card says "Step failed"). */
  step?: "questions" | "failed" | "blocked" | "limit";
}

/** What the user did with a suggested helper line: added (already: it was in the list) or Not now. */
export interface HelperRuleCardState {
  state: "added" | "dismissed";
  at: string;
  text?: string;
  already?: boolean;
}

/** A device that turned phone notifications on (src/helper/push.ts). */
export interface PushDevice {
  id: string;
  label: string;
  createdAt: string;
}

/** A device the board removed because it stopped accepting notifications (until it is turned on again). */
export interface DroppedPushDevice {
  id: string;
  label: string;
  at: string;
}

/** "Needs you" notifications (src/helper/notify.ts): webhook (ntfy or JSON), macOS banner, per-kind toggles. */
export type NotifyKind = "stalled" | "questions" | "proposal" | "review" | "failed" | "limit" | "blocked" | "huddle" | "reply" | "message";
export interface NotifyState {
  webhookUrl: string;
  format: "auto" | "ntfy" | "json";
  mac: boolean;
  kinds: Record<NotifyKind, boolean>;
  lastSentAt: string | null;
  lastError: string | null;
  /** A browser on this Mac gets notifications: they replace the macOS banner. */
  macBrowser: boolean;
  /** This request came from this Mac, not phone access: only the Mac turns Telegram messages back on or pairs. */
  local?: boolean;
  /** The helper groups routine waits and interrupts only for urgent ones (Settings → Helper). */
  helper: boolean;
  /** The phone push channel. */
  push: boolean;
  /** The web address channel (ntfy or JSON); the address is kept while it is off. */
  webhookOn: boolean;
  telegram: TelegramState;
  channels: ChannelState[];
  phoneReady: boolean;
  /** "I can only reach you on this Mac" until a phone channel works. */
  reachLine: string | null;
  ntfyTopicSuggestion: string;
  ntfyWarning: string;
  focusHint: string;
}

/** One channel as Settings lists it (src/helper/notify.ts ChannelState). */
export interface ChannelState {
  name: "mac" | "push" | "webhook" | "telegram";
  label: string;
  on: boolean;
  ready: boolean;
  detail: string;
}

/** Telegram, never the token itself. status: off | no-token | connecting | ok | error. */
export interface TelegramState {
  on: boolean;
  tokenSet: boolean;
  tokenMasked: string;
  paired: boolean;
  chatName: string | null;
  pairedAt: string | null;
  status: string;
  error: string | null;
  botName: string | null;
  pairing: { expiresAt: string } | null;
  pairError: string | null;
  /** A typed reply that answers a ticket's question is shown back with Send and Cancel first. */
  askTyped: boolean;
  /** "Take messages from Telegram" (off: Pause here, or /lock in Telegram; only this Mac turns it back on). */
  takeMessages: boolean;
  /** When /lock in Telegram turned it off, or null. */
  lockedAt: string | null;
  /** "Spent from Telegram today" in USD. */
  spentToday: number;
  /** The front desk's daily limit (USD) and what it spent today. */
  deskCapUsd: number;
  deskSpentToday: number;
  /** "Front desk lives on": the board whose Ask tab holds the Telegram front desk. */
  frontDesk: string | null;
  boards: { slug: string; name: string }[];
}

export type NotifyPatch = Partial<Pick<NotifyState, "webhookUrl" | "format" | "mac" | "helper" | "push" | "webhookOn">> & {
  kinds?: Partial<Record<NotifyKind, boolean>>;
  telegram?: { on?: boolean; token?: string; askTyped?: boolean; takeMessages?: boolean; frontDesk?: string; deskCapUsd?: number };
}

export interface InboxItem {
  profile: string;
  profileName: string;
  id: string;
  title: string;
  attention: Attention;
  /** Snoozed from the Inbox until then: listed apart, not counted. */
  snoozedUntil?: string;
}

/**
 * GET /api/messages/alerts (rust/board/crates/helper/src/helper/alerts.rs): the urgent alerts still waiting on the user, then the ones
 * handled in the last 7 days. Both lists are capped by the server (its message list keeps 30 days).
 */
export interface AlertsView {
  /** The bell's number: how many cards wait. */
  open: number;
  waiting: AlertCard[];
  handled: HandledAlert[];
}

/** One urgent alert with its reminders folded in. board, boardName, ticketId, title and key are null unless it is about one ticket. */
export interface AlertCard {
  /** The newest message of the alert (its page is Details). */
  id: string;
  firstId: string;
  key: string | null;
  /** When the first message of the alert went out. */
  at: string;
  lastAt: string;
  /** The newest urgent message's line, never clipped. */
  oneLine: string;
  board: string | null;
  boardName: string | null;
  ticketId: string | null;
  title: string | null;
  /** Reminders sent after the alert. */
  reminders: number;
  /** How many tickets it is about (0 for a practice alert or one about no ticket, like "Browser logged out"). */
  tickets: number;
  practice?: boolean;
  /** A task waits for the user to sign in to a site in a board browser (newer servers; else read the message). */
  signIn?: SignInInfo | null;
}

/** A sign-in alert's browser and site: its buttons open that window and let the task carry on. */
export interface SignInInfo {
  browserId: string;
  browserName: string;
  site: string;
}

/**
 * How an alert stopped waiting: Stop reminders ("got-it"), Not urgent, the user opened the ticket, the ticket stopped waiting, it was
 * removed, or it timed out (a ticketless alert 24 h after its newest message; a practice alert that ended).
 */
export type AlertHow = "got-it" | "not-urgent" | "opened" | "stopped" | "removed" | "expired";

export interface HandledAlert {
  id: string;
  key: string | null;
  oneLine: string;
  board: string | null;
  boardName: string | null;
  ticketId: string | null;
  title: string | null;
  how: AlertHow;
  /** When it stopped waiting. */
  at: string;
  practice?: boolean;
}
