import { applyMove, type BoardMove } from "../lib/boardOrder";

type Named = { slug: string; lessUsed?: boolean };

/**
 * Saves the moves of boards one after the other (quick taps on Move up can't overtake each other), each shown at once.
 * When one fails the list goes back to what the server has, and the moves after it are dropped too: they were made on top
 * of it.
 */
export function boardSaves<T extends Named>({ read, show, save, reload, failed }: {
  read: () => T[];
  show: (boards: T[]) => void;
  save: (move: BoardMove) => Promise<unknown>;
  /** Reads the list again, after the last save or a failed one. */
  reload: () => void;
  failed: (e: unknown, move: BoardMove, boards: T[]) => void;
}) {
  type Waiting = { move: BoardMove; failed?: boolean };
  let queue: Waiting[] = [];
  /** Every move made on this page since it opened (a person makes a few). */
  const made: Waiting[] = [];
  let before: T[] = [];
  const run = async () => {
    while (queue.length) {
      const [first] = queue;
      try {
        await save(first.move);
        before = applyMove(before, first.move);
        queue = queue.slice(1);
      } catch (e) {
        for (const w of queue) w.failed = true;
        queue = [];
        show(before);
        failed(e, first.move, before);
      }
    }
    reload();
  };
  return {
    move(move: BoardMove) {
      const idle = !queue.length;
      const now = read();
      if (idle) before = now;
      const mine = { move };
      made.push(mine);
      queue = [...queue, mine];
      show(applyMove(now, move));
      if (idle) void run();
    },
    /** Called when a read of the list starts; the answer goes through what it returns, so a read that began before a save
     *  was done doesn't put the old order back on screen. */
    reading() {
      // The answer may not have the moves that still waited when the read began, nor any made since.
      const from = made.length - queue.length;
      return (boards: T[]): T[] => {
        if (queue.length) before = made.slice(from, made.length - queue.length).filter((w) => !w.failed).reduce((l, w) => applyMove(l, w.move), boards);
        return made.slice(from).filter((w) => !w.failed).reduce((l, w) => applyMove(l, w.move), boards);
      };
    },
  };
}
