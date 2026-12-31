// "Ask aside": a side question about a working ticket, typed in its message box after `/aside` (or `/btw`, or Side question
// in the + menu), opens as a side chat in the ticket, and an answer can go back into the box as a quote. App.tsx provides
// both ways; without it (a chat drawn elsewhere) neither shows.
import { createContext, useEffect, useRef } from "react";
import type { QuickChat } from "../../lib/api";
import { browserStore, draftKey, forget, loadSaved, save } from "../../lib/drafts";
import { addQuote } from "./askQuote";
import type { SlashCommand } from "./slashText";
import { type ChatDraft, draftText, editDraft } from "./useChatSend";

export const SideChatContext = createContext<{
  /** Shows the side chat the board just made: in its ticket. */
  open: (chat: QuickChat) => void;
  /** Puts an answer in the ticket's message box and goes there. Sends nothing. */
  add: (ticketId: string, text: string) => void;
} | null>(null);

export const ASIDE_NAMES = ["aside", "btw"];
export const ASIDE_COMMAND: SlashCommand = { name: "aside", kind: "builtin", source: "board", description: "Ask a side question. The ticket keeps working and doesn’t see it." };
/** The question after `/aside ` or `/btw `; null: another message. */
export const asideText = (text: string): string | null => /^\/(?:aside|btw)\s([\s\S]*)$/i.exec(text)?.[1] ?? null;

const boxes = new Map<string, Set<(text: string) => void>>();
/** The ticket whose box takes the cursor once it is drawn: a quote was put in it while it was closed. */
let focusNext: string | null = null;

/** Quotes `text` under what is typed for the ticket: in its open message box, else in its saved draft. */
export function quoteIntoTicket(slug: string, ticketId: string, text: string): void {
  const key = draftKey(slug, ticketId);
  const box = [...(boxes.get(key) ?? [])].at(-1);
  if (box) return box(text);
  const before = loadSaved<ChatDraft>(browserStore(), key) ?? "";
  save(browserStore(), key, editDraft(before, addQuote(draftText(before), text)));
  focusNext = key;
}

/** The ticket's message box: `take` gets a quote, `focus` puts the cursor at its end. */
export function useQuotesIn(slug: string, ticketId: string, take: (text: string) => void, focus: () => void): void {
  const latest = useRef({ take, focus });
  latest.current = { take, focus };
  useEffect(() => {
    const key = draftKey(slug, ticketId);
    const on = (text: string) => {
      latest.current.take(text);
      latest.current.focus();
    };
    const set = boxes.get(key) ?? new Set();
    boxes.set(key, set.add(on));
    if (focusNext === key) {
      focusNext = null;
      latest.current.focus();
    }
    return () => {
      set.delete(on);
      if (!set.size) boxes.delete(key);
    };
  }, [slug, ticketId]);
}

/** The question went out: takes it from the saved draft, unless something else was typed there since. */
export function clearAsked(slug: string, ticketId: string, asked: ChatDraft): void {
  const key = draftKey(slug, ticketId);
  const now = loadSaved<ChatDraft>(browserStore(), key);
  if (now !== null && draftText(now) === draftText(asked)) forget(browserStore(), key);
}
