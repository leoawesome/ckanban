import type { AccountBlock } from "../../lib/api";

/** Why a message didn't go, above the message box: the account's block, or any other refusal's words. */
export type Unsent = { text: string; info: Pick<AccountBlock, "error"> & Partial<AccountBlock> };

/** A 409 that says whoever the chat is with can't answer now (AccountBlock), else null. */
export function accountBlock(e: unknown): AccountBlock | null {
  const x = e as { status?: number; body?: unknown };
  const b = x?.body as Partial<AccountBlock> | undefined;
  return x?.status === 409 && b && typeof b.code === "string" && b.code.startsWith("account-") && typeof b.error === "string" ? (b as AccountBlock) : null;
}
