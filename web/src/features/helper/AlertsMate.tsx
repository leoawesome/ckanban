// Who watches the user's alerts: the teammate with the alerts job (GET /api/helper `by`), its name in a sentence and its
// face. One place, so the Inbox, the alerts, their settings and the suggestions all name the same one.
import { useDeleted } from "../../hooks/botNames";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { useHelper } from "./helper";
import { alertsMateWords, type AlertsMateWords } from "./alertsMateText";

export function useAlertsMate(): AlertsMateWords {
  return alertsMateWords(useHelper().status?.by);
}

/** Its face, `size` px; nothing while nobody is known. Decorative: the name stands next to it. */
export function AlertsMateFace({ name, size = 24 }: { name: string | null | undefined; size?: number }) {
  const saved = useSavedAvatars(), gone = useDeleted(name);
  return name ? <DeskFace mate={{ ...deskMate(name, { saved }), gone }} size={size} still /> : null;
}
