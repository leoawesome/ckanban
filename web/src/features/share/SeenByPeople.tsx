import { EyeIcon } from "../../components/icons";
import { nameList, shortList } from "./shareText";

/** Over the message box while people are in the ticket: what is written here, they read. */
export function SeenByPeople({ people }: { people: readonly { name: string }[] }) {
  if (!people.length) return null;
  const names = people.map((p) => p.name);
  return <p className="share-seen" title={nameList(names)}><EyeIcon size={14} aria-hidden />{shortList(names)} {names.length > 1 ? "see" : "sees"} everything on this ticket</p>;
}
