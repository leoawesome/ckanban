export const DEFAULT_CHAT_AI = "claude";

/** Who can float as a chat on a board (`GET /api/floating-ais?profile=`): the board’s teammates. */
export interface FloatingAi {
  /** `teammate:<permanent ID>`. */
  id: string;
  /** The AI it runs on. */
  kind: "claude" | "codex" | "gemini" | "grok";
  /** Its handle ("qa-lead"); null: the board has no teammate for that AI yet. */
  teammate: string | null;
  /** Its plain name ("Claude", "QA lead"). */
  name: string;
  /** What it says it does (null without a teammate). */
  does: string | null;
  installed: boolean;
  /** null: not known yet. */
  signedIn: boolean | null;
  /** It can answer now; if not, till when it rests (when known) and why. */
  canWork: boolean;
  restsTill: string | null;
  why: string | null;
  /** Server choice, including the default for a new teammate. */
  floating: boolean;
}

/** A 409 on a new chat or message: the AI is out of usage or signed out. `error`: the words to show. */
export interface AccountBlock {
  error: string;
  code: "account-out" | "account-signed-out" | "owner-missing";
  /** The face it is with. */
  ai: string;
  until?: string | null;
  /** Chat page: the board sends the message (and what waits behind it) by itself at `until`. Missing: nobody promises that. */
  goesOn?: true;
  /** Chat page: the AI that stopped the message. The teammate may run on another one by now. */
  provider?: string;
  /** Chat page: when a reply or a new message found its AI signed out. An older sign-in check says nothing about it. */
  at?: string;
}
