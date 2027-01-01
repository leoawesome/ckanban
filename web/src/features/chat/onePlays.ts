/** One thing plays at a time: the chat's recordings (audioPlayer.ts) and videos (videoPlayer.ts), here and in the board's
 *  other pages (the Chat page shows a ticket in a page of its own). */

type Pause = (except: HTMLMediaElement | null) => void;
const pauses: Pause[] = [];
let others: BroadcastChannel | null = null;

/** `pause` stops everything of its kind but `except`. */
export function joinsIn(pause: Pause) {
  pauses.push(pause);
  if (others || typeof BroadcastChannel === "undefined") return;
  others = new BroadcastChannel("ckanban.playing");
  others.onmessage = () => pauses.forEach((p) => p(null));
}

/** `el` started: everything else pauses. */
export function startsPlaying(el: HTMLMediaElement) {
  pauses.forEach((p) => p(el));
  others?.postMessage("playing");
}
