import { useSendRecovery, type SendMode } from "./SendRecovery";
import { uploadTokens } from "../../lib/attachText";
import { deskLocked } from "../ticket/deskLock";
import { useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { useImagePaste } from "../../lib/imagePaste";
import { api, type Ticket } from "../../lib/api";
import { oldChat } from "./cacheNote";
import { type UndoInfo } from "./MessageActions";
import { messageCommand, type SlashCommand } from "./slashText";
import { type Pending } from "../../lib/pendingBubbles";
import { capMap } from "./chatMemo";
import { oldChatOk, OLD_CHAT_OK_MAX } from "./ChatParts";
import type { PickedMention } from "../../lib/api/types/guests";

type TypedDraft = { typed: string; mentions?: PickedMention[]; noRestart?: true };
export type ChatDraft = string | { suggestion: string } | TypedDraft;
export const isTypedDraft = (v: ChatDraft): v is TypedDraft =>
  typeof v === "object" && v !== null && "typed" in v && typeof v.typed === "string";
export const draftText = (v: ChatDraft) => typeof v === "string" ? v : isTypedDraft(v) ? v.typed : v.suggestion;

// Repeated mentions resolve once per handle on the server. Keep the binding
// through moves and surrounding edits until the last matching token is gone.
export function editDraft(prev: ChatDraft, text: string, pick?: PickedMention): ChatDraft {
  if (!text.trim()) return { typed: text };
  const typed = isTypedDraft(prev);
  if (!pick && !typed && draftText(prev).trim()) return typeof prev === "string" ? text : { suggestion: text };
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
type SendHow = { fresh?: boolean; keep?: boolean; draft?: boolean; restartEligible?: boolean };

export function useChatSend({
  commands, draft: stored, images, onError, onStaleMention, running, setDraft, setPending, setUndo, setUndone, slug, stickToBottom, stopping,
  ticket,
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
}) {
  const draft = draftText(stored);
  // An old chat re-reads in full: the footer says so, and the first Send asks (Send anyway / Send in a fresh chat).
  const old = oldChat({ cache: ticket.session?.cache, running, freshSession: ticket.freshSession, now: Date.now() });
  const okKey = `${slug}/${ticket.id}`;
  const recovery = useSendRecovery(okKey, draft);
  const oldUnconfirmed = !!old && oldChatOk.get(okKey) !== old.at;
  const [askOld, setAskOld] = useState(false);
  const asking = askOld && oldUnconfirmed && !!draft.trim();
  /** Send or Enter in the box: asks first on an old chat; Enter (or Send) again means send anyway. */
  const submit = () => {
    if (!draft.trim() || stopping || images.uploading || images.interrupted) return;
    if (old && oldUnconfirmed) {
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

  /** `draft: false` (a quick reply tap) leaves what the user is typing in the message box alone. */
  const send = async (text: string, how: SendHow = {}, retry?: typeof recovery.failure) => {
    // A command goes as `/name args`, the way the server queues it and the session shows it.
    const t = retry ? text : messageCommand(text, commands) ? text.trim().replace(/^(\S+)\s+/, "$1 ") : text.trim();
    if (!t || uploadTokens(t).length || stopping || images.uploading || images.interrupted) return;
    if (deskLocked(ticket) && /^\/(model|effort)\s+\S/i.test(t)) {
      onError("Pause before changing the model or effort.");
      return;
    }
    // The same text already on its way (a double tap on a form's Send): sent once.
    if (sendingNow.current.has(t)) return;
    sendingNow.current.add(t);
    try {
      await sendOnce(t, how, retry);
    } finally {
      sendingNow.current.delete(t);
    }
  };
  const sendOnce = async (t: string, { draft: fromBox, ...how }: SendHow, retry?: typeof recovery.failure) => {
    const mode: SendMode = retry?.mode ?? (fromBox !== false && (typeof stored === "string" || isTypedDraft(stored)) ? how : { ...how, typed: false });
    if (!retry && fromBox && isTypedDraft(stored)) {
      if (stored.mentions?.length) mode.mentions = stored.mentions;
      if (stored.noRestart) mode.restartEligible = false;
    }
    const attempt = fromBox || retry ? recovery.start(t, mode, retry) : undefined;
    if (retry && !attempt) return;
    images.clearError();
    stickToBottom.current = true;
    const steer = running;
    setPending((ps) => [...ps, { text: t, steer }]);
    if (fromBox && !retry) setDraft("");
    setUndo(null);
    setUndone(null);
    try {
      // Words the user only tapped (a ready reply) call no visitor, whoever they name.
      const r = await api.chat(slug, ticket.id, t, mode);
      attempt?.success();
      // Steering or waiting for a slot: the server queue now shows it. A reply it started keeps its plain bubble while the
      // board holds it until Claude reads it. /clear and /model: the board ran them, nothing reaches the session.
      // A message to a chat guest (@codex, @teammate): only the guest gets it, and its turn shows the user's line.
      if (r.guestTurn || (r.queued?.some((q) => q.text === t) && (steer || !r.running)) || messageCommand(t, commands)?.source === "board") setPending((ps) => ps.filter((p) => p.text !== t));
      // The board took it: once the run goes, Claude has it (no more "Sending…", see handedOver).
      else setPending((ps) => ps.map((p) => p.text === t && !p.sent ? { ...p, sent: true } : p));
    } catch (e: any) {
      setPending((ps) => ps.filter((p) => p.text !== t));
      if (mode.mentions?.length && e.status === 409) onStaleMention?.();
      if (!attempt || attempt.fail(e, () => setDraft(stored))) onError(e.message);
    }
  };
  const { failure, dismiss } = recovery;
  const retry = () => failure && send(failure.text, {}, failure);
  return { failure, dismiss, retry, asking, old, send, sendFresh, submit };
}
