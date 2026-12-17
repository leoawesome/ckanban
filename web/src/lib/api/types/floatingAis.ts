/** Claude's face: one for every Claude account (the account of each reply is the board's choice). */
export const DEFAULT_CHAT_AI = "claude";

/** Who can float as a chat on a board (`GET /api/floating-ais?profile=`): the AIs on this Mac, then its other teammates. */
export interface FloatingAi {
  /** `claude`, `codex`, `gemini`, `grok`, or `teammate:<handle>`. */
  id: string;
  /** The AI it runs on. */
  kind: "claude" | "codex" | "gemini" | "grok";
  /** Its handle ("qa-lead"); null: the board has no teammate for that AI yet. */
  teammate: string | null;
  /** Its plain name ("Claude", "QA lead"). */
  name: string;
  /** What it says it does (null without a teammate). */
  does: string | null;
  /** The one Claude account it works on and that account's letter (null: any). */
  account: string | null;
  letter: string | null;
  installed: boolean;
  /** null: not known yet. */
  signedIn: boolean | null;
  /** It can answer now; if not, till when it rests (when known) and why. */
  canWork: boolean;
  restsTill: string | null;
  why: string | null;
  /** Teammates other than the AIs' own are off until switched on. */
  floating: boolean;
}

/** A 409 on a new chat or message: every account it may use is out of usage or signed out. `error`: the words to show. */
export interface AccountBlock {
  error: string;
  code: "account-out" | "account-signed-out";
  /** The face it is with. */
  ai: string;
  until?: string | null;
}
