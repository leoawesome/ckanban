// The user's press on a card in a teammate's chat (the Chat page). The page makes the thing the way a ticket's card does;
// the chat's own card is taken first, so a double tap or a second window makes it once.
import { api, type ChatCardRef, type PageCardDone } from "./api";

/** Tries of the last step: the thing is made by then, and the card must not offer it again. */
const TRIES = 3;

/** Presses on their way, by card: another one of the same card in this window joins the first. */
const going = new Map<string, Promise<unknown>>();

/** `make` does the work of the press, `done` says what came of it. Throws what `make` threw, with the card given back. */
export function pressPageCard<T>(ref: ChatCardRef, make: () => Promise<T>, done: (made: T) => PageCardDone): Promise<T> {
  const key = `${ref.chat}/${ref.id}`;
  const first = going.get(key) as Promise<T> | undefined;
  if (first) return first;
  const p = press(ref, make, done).finally(() => going.delete(key));
  going.set(key, p);
  return p;
}

async function press<T>(ref: ChatCardRef, make: () => Promise<T>, done: (made: T) => PageCardDone): Promise<T> {
  const { taken } = await api.takePageCard(ref);
  let made: T;
  try {
    made = await make();
  } catch (e) {
    // Without the board's answer the thing may be made: the card stays taken for its minute, and frees itself then.
    if (typeof (e as { body?: { error?: unknown } }).body?.error === "string") await api.freePageCard(ref, taken).catch(() => {});
    throw e;
  }
  for (let n = 1; ; n++) {
    try {
      await api.endPageCard(ref, { ...done(made), taken });
      return made;
    } catch (e) {
      if (n === TRIES) throw new Error(`That is done, but the card couldn't be marked: ${(e as Error).message}`);
    }
  }
}

/** A press a card does: itself, or (in a teammate's chat) through its card there. */
export type Press = <T>(make: () => Promise<T>, done: (made: T) => PageCardDone) => Promise<T>;
export const plainPress: Press = (make) => make();

/** The card's own id (`<row>.<uuid>`): sent with what its press makes, so the same press again finds what it made. */
export const cardOwnId = (id: string) => id.slice(id.indexOf(".") + 1);
