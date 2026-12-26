import { findSent, type Found } from "./findSent";
import { checkAnswer, type Failure, useSendRecovery, type SendMode } from "./SendRecovery";
import { uploadTokens } from "../../lib/attachText";
import { useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { useImagePaste } from "../../lib/imagePaste";
import { api, type Ticket } from "../../lib/api";
import { oldChat } from "./cacheNote";
import { type UndoInfo } from "./MessageActions";
import { messageCommand, type SlashCommand } from "./slashText";
import { norm, type Pending } from "../../lib/pendingBubbles";
import { capMap } from "./chatMemo";
import { oldChatOk, OLD_CHAT_OK_MAX } from "./ChatParts";
import type { PickedMention } from "../../lib/api/types/guests";

type TypedDraft = { typed: string; mentions?: PickedMention[]; noRestart?: true };
/** `edited`: the user changed the suggested words, so the message is theirs too. */
export type ChatDraft = string | { suggestion: string; edited?: true } | TypedDraft;
export const isTypedDraft = (v: ChatDraft): v is TypedDraft =>
  typeof v === "object" && v !== null && "typed" in v && typeof v.typed === "string";
export const draftText = (v: ChatDraft) => typeof v === "string" ? v : isTypedDraft(v) ? v.typed : v.suggestion;

/** Whose words a message sent from the box is: typed, or a ready reply the user changed (`own`) or left as it was. */
export const whose = (v: ChatDraft, text: string): { typed: boolean; own?: string } =>
  typeof v === "string" || isTypedDraft(v) ? { typed: true } : v.edited ? { typed: false, own: text } : { typed: false };

// Repeated mentions resolve once per handle on the server. Keep the binding
// through moves and surrounding edits until the last matching token is gone.
export function editDraft(prev: ChatDraft, text: string, pick?: PickedMention): ChatDraft {
  if (!text.trim()) return { typed: text };
  const typed = isTypedDraft(prev);
  if (!pick && !typed && draftText(prev).trim()) return typeof prev === "string" ? text : { suggestion: text, edited: true };
  const next: TypedDraft = { typed: text };
  if (typed ? prev.noRestart : draftText(prev).trim()) next.noRestart = true;
  if (typed && prev.mentions?.length) {
    const handles = new Set(Array.from(text.matchAll(/(?<![\p{L}\p{N}_@./-])@([a-z0-9][a-z0-9_-]*)(?![\w/@-])/giu),
      m => m[1].toLowerCase().replace(/[-_]+$/, "")));
    const kept = prev.mentions.filter(m => handles.has(m.handle));
    if (kept.length) next.mentions = kept;
  }
  if (pick && !next.mentions?.some(m => m.handle === pick.handle && m.id === pick.id)) {
    (next.mentions ??= []).push(pick);
  }
  return next;
}

/** Chat's Send: the old-chat ask, sending once and the optimistic bubble (moved from Chat.tsx). */
/** The visits a ticket lists (`TURNS_KEEP` in runloop/guest.rs): in a full list, one that is missing may just be old. */
const GUEST_TURNS_KEPT = 30;

/** `form`: a form's answers, which stay in the form when they don't go out. `bar`: the same for the button in the Undo
 *  bar, which stays with its button until the message is in. */
type SendHow = { fresh?: boolean; keep?: boolean; draft?: boolean; form?: boolean; bar?: boolean; restartEligible?: boolean };

export function useChatSend({
  commands, draft: stored, images, onError, onStaleMention, running, setDraft, setPending, setUndo, setUndone, slug, stickToBottom, stopping,
  ticket, toPerson,
}: {
  commands: SlashCommand[] | null;
  draft: ChatDraft;
  images: ReturnType<typeof useImagePaste>;
  onError: (m: string) => void;
  onStaleMention?: () => void;
  running: boolean;
  setDraft: (next: ChatDraft) => void;
  setPending: Dispatch<SetStateAction<Pending[]>>;
  setUndo: Dispatch<SetStateAction<UndoInfo | null>>;
  setUndone: Dispatch<SetStateAction<string | null>>;
  slug: string;
  stickToBottom: MutableRefObject<boolean>;
  stopping: boolean;
  ticket: Ticket;
  /** The text goes to a person the ticket is shared with, not to the AI. */
  toPerson?: (text: string) => boolean;
}) {
  const draft = draftText(stored);
  // An old chat re-reads in full: the footer says so, and the first Send asks (Send anyway / Send in a fresh chat).
  const old = oldChat({ cache: ticket.session?.cache, running, freshSession: ticket.freshSession, now: Date.now() });
  const okKey = `${slug}/${ticket.id}`;
  const recovery = useSendRecovery(okKey, draft, true);
  const oldUnconfirmed = !!old && oldChatOk.get(okKey) !== old.at;
  const [askOld, setAskOld] = useState(false);
  const asking = askOld && oldUnconfirmed && !!draft.trim();
  /** Send or Enter in the box: asks first on an old chat; Enter (or Send) again means send anyway. */
  const submit = () => {
    if (!draft.trim() || stopping || images.uploading || images.interrupted) return;
    if (old && oldUnconfirmed && !toPerson?.(draft)) {
      if (!asking) {
        setAskOld(true);
        return;
      }
      oldChatOk.delete(okKey);
      oldChatOk.set(okKey, old.at);
      capMap(oldChatOk, OLD_CHAT_OK_MAX);
    }
    setAskOld(false);
    // An old chat the user confirmed (Send anyway, or Enter again): the server keeps it rather than starting fresh.
    send(draft, { draft: true, restartEligible: isTypedDraft(stored), keep: !!old });
  };
  const sendingNow = useRef(new Set<string>());
  const sendFresh = () => {
    // Starting fresh never grants permission to reuse the expired context.
    setAskOld(false);
    send(draft, { draft: true, restartEligible: isTypedDraft(stored), fresh: true });
  };

  /** `draft: true`: what stands in the message box. Anything else is a button's or a ready reply's words, never typed,
   *  and leaves what the user is typing in the box alone. */
  const send = async (text: string, how: SendHow = {}, retry?: Failure) => {
    // A command goes as `/name args`, the way the server queues it and the session shows it.
    const t = retry ? text : messageCommand(text, commands) ? text.trim().replace(/^(\S+)\s+/, "$1 ") : text.trim();
    if (!t || uploadTokens(t).length || stopping || images.uploading || images.interrupted) return;
    // The same text already on its way (a double tap on a form's Send): sent once.
    if (sendingNow.current.has(t)) return;
    sendingNow.current.add(t);
    try {
      await sendOnce(t, how, retry);
    } finally {
      sendingNow.current.delete(t);
    }
  };
  /** Where a message is that went in before. A command leaves no words in the chat, so nothing says it was removed. */
  const whereIs = async (t: string, r: Awaited<ReturnType<typeof api.chat>>, at: string): Promise<Found> => {
    // To a person the ticket is shared with: the chat shows it as that message.
    if (r.shareMessage) return "in";
    if (r.guestTurn) return r.guestTurns?.some((g) => g.id === r.guestTurn) ? "in" : (r.guestTurns?.length ?? 0) < GUEST_TURNS_KEPT ? "removed" : "unknown";
    if (messageCommand(t, commands) || r.queued?.some((q) => norm(q.text) === norm(t))) return "in";
    const found = await findSent(t, at, (before) => api.conversation(slug, ticket.id, before));
    // At work, it may have read the message a moment before the chat shows it.
    return found === "removed" && r.running ? "later" : found;
  };
  const sendOnce = async (t: string, { draft: fromBox, form, bar, ...how }: SendHow, retry?: Failure) => {
    // A failed send kept from before `typed` was always written was a typed one.
    const mode: SendMode = retry ? { typed: true, ...retry.mode } : { ...how, ...(fromBox ? whose(stored, t) : { typed: false }) };
    if (!retry && fromBox && isTypedDraft(stored)) {
      if (stored.mentions?.length) mode.mentions = stored.mentions;
      if (stored.noRestart) mode.restartEligible = false;
    }
    const attempt = form || bar ? undefined : recovery.start(t, mode, retry);
    if (retry && !attempt) return;
    images.clearError();
    stickToBottom.current = true;
    const steer = running;
    setPending((ps) => [...ps, { text: t, steer }]);
    if (fromBox && !retry) setDraft("");
    if (!bar) setUndo(null);
    setUndone(null);
    try {
      // Words the user only tapped (a ready reply) call no visitor, whoever they name.
      const r = await api.chat(slug, ticket.id, t, { ...mode, requestId: attempt?.requestId, signal: attempt?.signal });
      checkAnswer(r);
      if (bar) setUndo(null);
      if (r.sentBefore && attempt) {
        setPending((ps) => ps.filter((p) => p.text !== t));
        return await attempt.repeated(whereIs(t, r, r.sentBefore));
      }
      attempt?.success();
      // Steering or waiting for a slot: the server queue now shows it. A reply it started keeps its plain bubble while the
      // board holds it until Claude reads it. /clear and /model: the board ran them, nothing reaches the session.
      // A message to a chat guest (@codex, @teammate): only the guest gets it, and its turn shows the user's line.
      // To a person (features/share): no AI gets it, and the chat shows it as that message.
      if (r.guestTurn || r.shareMessage || (r.queued?.some((q) => q.text === t) && (steer || !r.running)) || messageCommand(t, commands)?.source === "board") setPending((ps) => ps.filter((p) => p.text !== t));
      // The board took it: once the run goes, Claude has it (no more "Sending…", see handedOver).
      else setPending((ps) => ps.map((p) => p.text === t && !p.sent ? { ...p, sent: true } : p));
    } catch (e: any) {
      setPending((ps) => ps.filter((p) => p.text !== t));
      if (mode.mentions?.length && e.status === 409) onStaleMention?.();
      if (!attempt || attempt.fail(e, fromBox ? () => setDraft(stored) : undefined)) onError(e.message);
    }
  };
  const { failure, dismiss } = recovery;
  const retry = () => failure && send(failure.text, {}, failure);
  return { failure, dismiss, retry, asking, old, send, sendFresh, submit };
}
