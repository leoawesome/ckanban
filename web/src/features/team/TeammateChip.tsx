// A ticket a teammate's schedule made: the teammate's face (with the badge of the AI the ticket runs on, as on the Team
// tab and the schedules list: TeammateAvatar's FaceWithAi, without importing the whole Team tab) and "@name". On the board card, the open ticket's header and its phone title line.
// A teammate removed since still shows: its face is drawn from its name, like every face.
import { FaceWithAi } from "../avatar/AiBadge";
import { useAvatar } from "../avatar/AvatarFace";

export function TeammateChip({ name, ai, size = 16, className = "" }: { name: string; ai?: string | null; size?: number; className?: string }) {
  return (
    <span className={`badge tm-chip ${className}`.trim()} title={`Runs as @${name}: its instructions and AI`}>
      <FaceWithAi look={useAvatar(name)} ai={ai} size={size} className="tm-face" />@{name}
    </span>
  );
}
