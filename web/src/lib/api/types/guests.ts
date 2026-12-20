// Chat guests (@codex, @teammate): contracts/api.md "Chat guests", rust runloop/guest.rs.

/** A file a guest changed, or one the ticket's AI was changing when the guest began. */
export type GuestFile = {
  path: string; how: "added" | "changed" | "deleted" | string;
  /** The ticket's AI had changed it in its turn too, and it changed again during the guest's. */
  both?: boolean;
};

/** One message the user sent to a guest, kept in the ticket's `guestTurns` (newest 30). */
export interface GuestTurn {
  id: string;
  /** The AI id (codex, gemini, grok, claude) or the teammate's name. */
  key: string;
  kind: "ai" | "teammate";
  /** The AI it runs on. */
  ai: string;
  model?: string | null;
  effort?: string | null;
  /** "Codex GPT-6.1 Sol". */
  modelLabel?: string | null;
  teammate?: string | null;
  askedBy?: string;
  /** When the user sent it. */
  at: string;
  /** The user's line. */
  text: string;
  /** "held": its AI was at its usage limit; it runs once the AI is back (`restsTill`). */
  status: "queued" | "working" | "done" | "failed" | "cut" | "held";
  /** When a held turn's AI is back, when known. */
  restsTill?: string | null;
  /** In a board list the stub is short (no text): the full turn comes from GET .../guests. */
  cut?: boolean;
  statusLine?: string | null;
  activity?: string | null;
  /** "Only @codex was asked; mention @gemini in its own message." */
  notice?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  readOnly?: boolean;
  readOnlyWhy?: string | null;
  /** Not Claude: it ran on the user's own plan. */
  plan?: boolean;
  resumed?: boolean;
  midTurn?: boolean;
  avoided?: GuestFile[] | null;
  avoidedMore?: number;
  files?: GuestFile[] | null;
  moreFiles?: number;
  savedToHistory?: boolean;
  /** The ticket's AI worked at the same time, so some of `files` may be its own. */
  bothWorked?: boolean;
  costUsd?: number;
  /** The ticket's AI hasn't had this answer yet (it goes with the user's next message). */
  notePending?: boolean;
  noteAt?: string | null;
  hasAnswer?: boolean;
  /** Only from GET .../guests. */
  answer?: string | null;
}

/** A guest that joined this ticket (ticket `guests`, by key). */
export interface GuestDesk {
  key: string;
  kind: "ai" | "teammate";
  ai: string;
  teammate?: string | null;
  label?: string | null;
  model?: string | null;
  turns?: number;
  firstAt?: string | null;
}

export interface GuestsView {
  guests: GuestDesk[];
  turns: GuestTurn[];
  readOnly: boolean;
  readOnlyWhy: string | null;
}

export interface GuestAiOption {
  id: string;
  handle: string;
  name: string;
  canRun: boolean;
  why: string | null;
  resetAt?: string | null;
  model?: string | null;
  effort?: string | null;
  modelLabel?: string | null;
}

export type PickedMention = { handle: string; id: string };

export interface GuestTeammateOption {
  name: string;
  handle: string;
  ai: string;
  aiName: string;
  model?: string | null;
  effort?: string | null;
  modelLabel?: string | null;
  canRun: boolean;
  why: string | null;
  about?: string | null;
  builtin?: boolean;
}

export interface GuestOptions {
  ais: GuestAiOption[];
  teammates: GuestTeammateOption[];
  guests: GuestDesk[];
  readOnly: boolean;
  readOnlyWhy: string | null;
}
