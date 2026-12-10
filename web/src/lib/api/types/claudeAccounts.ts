import type { UsageResult } from "../../../features/usage/usage";

/** One Claude account (`GET /api/claude-signin/accounts`). A is id "default", Claude Code's own sign-in. */
export interface ClaudeAccount {
  id: string;
  /** "A", "B"... */
  name: string;
  email: string | null;
  /** null until checked (A's is the strip's status). */
  signedIn: boolean | null;
  /** The account's own plan usage, shaped like /api/usage; null for A (its usage is /api/usage). */
  usage: UsageResult | null;
}

/** `GET /api/claude-signin/accounts`, its changes' answers and the `claude-accounts.updated` event's `state`. */
export interface ClaudeAccountsState {
  accounts: ClaudeAccount[];
  /** New runs use this one. */
  active: string;
  /** The account Chrome's extension is signed in to: runs that need Chrome always use it. */
  chrome: string;
  /** The account the user picked: switching by itself comes back to it when it resets. */
  home: string;
  /** Switch by itself: when the account in use runs out, new runs use the next one. */
  auto: boolean;
}
