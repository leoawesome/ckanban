/** The AI id a chat with no `ai` counts as (the server's default: Claude account A). */
export const DEFAULT_CHAT_AI = "claude:default";

/** One AI on this Mac that can float as a chat (`GET /api/floating-ais`). */
export interface FloatingAi {
  /** `claude:<account id>`, `codex`, `gemini` or `grok`. */
  id: string;
  kind: "claude" | "codex" | "gemini" | "grok";
  /** "Claude A", "Codex"... */
  name: string;
  /** The Claude account's id and letter (null for the others). */
  account: string | null;
  letter: string | null;
  installed: boolean;
  /** null: not known yet. */
  signedIn: boolean | null;
  floating: boolean;
}

/** A 409 on a new chat or message: the chat's Claude account is out of usage, signed out or gone; `offer` the account to carry on with. */
export interface AccountBlock {
  error: string;
  code: "account-out" | "account-signed-out" | "account-gone";
  ai: string;
  until?: string | null;
  offer: { ai: string; account: string; letter: string; name: string } | null;
}
