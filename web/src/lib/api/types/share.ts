// Sharing a ticket by link (contracts/api.md "Sharing a ticket"): what the board sends its user, and what the page of
// someone the user let in reads.

/** Where shared tickets open. none: the board has no web address yet; opening: the board hasn't reached it from outside yet. */
export interface ShareAddress {
  state: "none" | "ready" | "opening" | "open" | "failed";
  hostname: string | null;
  error?: string | null;
}

export interface SharePerson {
  id: string;
  name: string;
  /** 0 to 5: --person-<n>. */
  color: number;
  since: string;
  /** Their page is open and on screen. */
  here: boolean;
  lastAt: string | null;
  /** "Send without asking me": they work with the AI directly; only risky messages, and changes to what the owner decided, wait. */
  auto?: boolean;
}

/** The check of a message from someone with `auto`. Only the owner's side gets it. */
export interface ShareCheck {
  state: "checking" | "fine" | "ask";
  /** Plain text that reads on after "Waits for you: ". */
  why?: string | null;
  /** Both, when the message would change something the owner decided: that, and what the person wants instead. */
  decided?: string | null;
  wants?: string | null;
}

/** A message on a shared ticket, from a person or, to one person only, from the owner. */
export interface ShareMessage {
  id: string;
  at: string;
  version: number;
  /** A person's id, or "owner". */
  from: string;
  name: string;
  color: number;
  text: string;
  /** `/api/attachments/...` links. */
  files: string[];
  /** "ai", "owner" or a person's id. */
  to: string;
  toName?: string | null;
  /** direct: to a person or the owner, nothing to send. */
  state: "waiting" | "counting" | "sent" | "skipped" | "direct";
  /** The uuid of the question form it answers. */
  form?: string | null;
  /** counting: when the AI gets it. */
  goAt?: string | null;
  alertedAt?: string | null;
  /** Set at night: when the alert will come. */
  alertsAt?: string | null;
  remindedAt?: string | null;
  sentAt?: string | null;
  /** Only when the owner changed it. */
  sentText?: string | null;
  check?: ShareCheck | null;
}

export interface ShareView {
  id: string;
  profile: string;
  profileName: string;
  ticketId: string;
  title: string;
  /** The @name of the teammate that gets the messages, without the @. Null: an empty desk. */
  ai?: string | null;
  since: string;
  /** The owner lets each new person in. */
  ask: boolean;
  /** More than a day without a visit, nobody here. */
  quiet: boolean;
  lastVisitAt: string | null;
  people: SharePerson[];
  joins: { id: string; name: string; at: string }[];
  /** The oldest 20 that wait. */
  waiting: ShareMessage[];
}

export interface SharesState {
  shares: ShareView[];
  address: ShareAddress;
  ownerName: string | null;
  /** A Stop, Done or Remove counts but isn't on the disk yet; the board keeps trying. */
  unsaved?: boolean;
}

/** A page of a ticket's messages, oldest first; `before` asks for the page before it (null: the start). */
export interface ShareMessagePage {
  messages: ShareMessage[];
  before: string | null;
}

/** Where a Send came from. */
export type ShareVia = "ticket" | "card" | "banner" | "alert";

// ---- the page of someone who opened the link ----

export type ShareEndedWhy = "done" | "stopped" | "removed" | "left" | "quiet" | "deleted";

export interface ShareMe {
  state: "none" | "waiting" | "declined" | "in" | "ended";
  why?: ShareEndedWhy | null;
  me?: { id: string; name: string; color: number; auto?: boolean } | null;
  owner?: { name: string; here: boolean } | null;
  /** Only when in. */
  ticket?: { profile: string; id: string } | null;
}
