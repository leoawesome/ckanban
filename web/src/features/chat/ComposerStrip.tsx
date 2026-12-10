import { useContext, type ReactNode } from "react";
import { ArrowDownIcon } from "../../components/icons";
import { ChatBot, ClaudeFace, LiveLine } from "./ConvTurn";
import { useBotName } from "../avatar/AvatarFace";

/**
 * The strip just above the message box (mockup C's two parts, drawn in B's style).
 *
 * DockedLive: while Claude works and its typing bubble is scrolled out of view, a slim 44px row with Claude's face and
 * the same live line ("Using the browser · step 18 · 5s"). A tap goes back to the bottom. It takes the place of the
 * floating jump-down button while Claude works.
 */
export function DockedLive({ action, meta, since, stalled, onTap }: {
  action: string;
  meta?: string;
  since?: string | null;
  stalled?: boolean;
  onTap: () => void;
}) {
  return (
    <button type="button" className={`dock-live${stalled ? " stalled" : ""}`} onClick={onTap}
      aria-label={`${action}. Jump to the latest`}>
      <span className="dock-live-line"><LiveLine action={action} meta={meta} since={since} stalled={stalled} fox quiet /></span>
      <ArrowDownIcon size={16} className="icon dock-live-down" />
    </button>
  );
}

/**
 * NeedsYouBar: Claude asked something (a questions form waits) or the run waits on the user. An amber bar with
 * Claude's face and a small "!", "Claude needs you", what it waits on, an Answer button, and the quick replies (moved
 * here from under the reply while the bar shows).
 */
export function NeedsYouBar({ detail, onAnswer, answerLabel = "Answer", children }: {
  /** "2 questions", "Claude asked you something". */
  detail?: string | null;
  onAnswer: () => void;
  answerLabel?: string;
  /** The quick replies. */
  children?: ReactNode;
}) {
  const claude = useBotName(useContext(ChatBot));
  return (
    <div className="needs-bar" role="region" aria-label={`${claude} needs you`}>
      <div className="needs-head">
        <span className="needs-fox" aria-hidden><ClaudeFace size={28} /><i>!</i></span>
        <span className="needs-text" role="status">
          <b>{claude} needs you</b>
          {detail && <span className="needs-detail">{detail}</span>}
        </span>
        <button type="button" className="btn needs-answer" onClick={onAnswer}>{answerLabel}</button>
      </div>
      {children}
    </div>
  );
}
