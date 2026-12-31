import { useDeleted } from "../hooks/botNames";

/** The small grey "Deleted" next to the name of a teammate that isn't on the team any more. Its face is grey too
 *  (`.gone` in styles.css). `who` is its permanent id; `on` says so where the page already knows. */
export function DeletedMark({ who, on }: { who?: string | null; on?: boolean }) {
  const deleted = useDeleted(who);
  return on ?? deleted ? <>{" "}<span className="gone-mark">Deleted</span></> : null;
}
