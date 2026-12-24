/**
 * Where the user was reading in each ticket's chat, while this page is open: leaving a chat (another tab, another
 * ticket) and coming back shows the same message at the same height. Kept as a message, not as pixels: files, cards and
 * another window width change the heights. Only for a chat they had scrolled up in; one at its end opens at its end.
 */
export interface ChatPlace {
  /** The message at the top of the view, and how far its top is from the view's (negative: it starts above). */
  uuid: string;
  offset: number;
  /** The first entry that was loaded, to load as far back again. */
  start: number;
  /** The newest entry then: a reply after it is new. */
  last: string | undefined;
}

const places = new Map<string, ChatPlace>();
/** The newest this many chats only. */
const PLACES = 200;

export const placeOf = (key: string): ChatPlace | null => places.get(key) ?? null;

export function keepPlace(key: string, place: ChatPlace | null) {
  places.delete(key);
  if (!place) return;
  places.set(key, place);
  if (places.size > PLACES) places.delete(places.keys().next().value!);
}

const AFTER_LOAD = "ckanban.chatPlaces";
/** The chats on screen: each notes its own place, as it does when it is left. */
export const openChats = new Set<() => void>();

/** The page loads a new version by itself (app/newVersion.ts): the places go along in this tab. */
export function keepPlacesForLoad() {
  for (const note of openChats) note();
  try { sessionStorage.setItem(AFTER_LOAD, JSON.stringify([...places])); } catch { /* chats open at their end */ }
}

/** At the start of a page: the places the one before kept, once. */
export function takePlacesAfterLoad() {
  try {
    const kept = JSON.parse(sessionStorage.getItem(AFTER_LOAD) ?? "[]") as [string, ChatPlace][];
    sessionStorage.removeItem(AFTER_LOAD);
    for (const [key, place] of kept) keepPlace(key, place);
  } catch { /* nothing kept */ }
}

/** The message at the top of the chat's view. */
export function topMessage(log: HTMLElement): Pick<ChatPlace, "uuid" | "offset"> | null {
  const top = log.getBoundingClientRect().top;
  for (const el of log.querySelectorAll<HTMLElement>("[data-entry]")) {
    const r = el.getBoundingClientRect();
    if (r.bottom > top) return { uuid: el.dataset.entry!, offset: r.top - top };
  }
  return null;
}

/** Whether a reply came after the place was kept. */
export function newSince(place: ChatPlace, entries: readonly { uuid: string; role: string; kind: string }[]): boolean {
  if (place.last === undefined) return false;
  return entries.slice(entries.findIndex((e) => e.uuid === place.last) + 1).some((e) => e.role === "assistant" && e.kind === "text");
}
