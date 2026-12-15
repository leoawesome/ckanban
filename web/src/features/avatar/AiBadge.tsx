// A teammate's face with the AI it runs on as a small badge at its bottom left (the mood badge keeps the bottom right).
// The badge is that AI's own face as the avatar editor shows it now (Claude fox, Codex owl... or the user's pick), so
// it follows the user's edits. Decorative like every face: callers say the AI in words next to it ("Codex · Sol").
import type { CSSProperties } from "react";
import { AvatarFace, useAvatar, useBotName } from "./AvatarFace";
import { aiBadgeSize, isNamedBot, type AvatarLook, type FaceMood, type NamedBot } from "./avatarLook";

/** One AI's face, `size` px, ringed in the page colour so it stands off the face under it. */
export function AiBadge({ ai, size }: { ai: NamedBot; size: number }) {
  const look = useAvatar(ai);
  const name = useBotName(ai);
  return (
    <span className="av-ai" title={`Runs on ${name}`} aria-hidden="true">
      <AvatarFace look={look} size={size} flat />
    </span>
  );
}

export interface FaceWithAiProps {
  look: AvatarLook;
  /** The AI it runs on ("claude", "codex", "gemini", "grok"); anything else, or none, draws no badge. */
  ai?: string | null;
  mood?: FaceMood;
  size?: number;
  live?: boolean;
  className?: string;
}

/** A face with its AI badge, sized for the face (aiBadgeSize: about 42%, 12 to 40 px). */
export function FaceWithAi({ look, ai, mood, size = 40, live, className }: FaceWithAiProps) {
  const face = <AvatarFace look={look} mood={mood} size={size} live={live} className={className} />;
  if (!ai || !isNamedBot(ai)) return face;
  return (
    <span className="av-ai-wrap" style={{ "--av": `${size}px` } as CSSProperties}>
      {face}
      <AiBadge ai={ai} size={aiBadgeSize(size)} />
    </span>
  );
}
