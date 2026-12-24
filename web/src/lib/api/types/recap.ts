import type { Attention } from "./helper";
import type { Status } from "../../../features/board/columns";

/** The "Since you left" window's groups, in the order it shows them. */
export type RecapGroup = "needs" | "working" | "finished";

/** One card in the "Since you left" window (GET /api/tickets?scope=since). */
export interface RecapRow {
  profile: string;
  profileName: string;
  id: string;
  title: string;
  status: Status;
  group: RecapGroup;
  /** Where it got to: the inbox reason (needs), Claude's last message (finished) or the latest step (working). */
  line: string;
  /** When it started waiting (needs), its run started (working) or it ended (finished). */
  at: string | null;
  changedAt: string;
  attention?: Attention;
  /** A task without its own card that decided the group. */
  via?: { id: string; title: string };
}

export interface RecapAnswer {
  tickets: RecapRow[];
  /** Every card that changed; tickets holds only the newest finished ones. */
  total: number;
  counts: Record<RecapGroup, number>;
  /** How many boards have rows. */
  boards: number;
}
