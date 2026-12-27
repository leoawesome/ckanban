import { helperApi } from "./helper";
import { pushState } from "./push";
import { soundedHere } from "./sounds";

const TRIES = 5;
const GAP_MS = 600;

/**
 * Whether this urgent alert's own notification already sounds where this page is, so the page stays quiet. The alert is
 * stored a moment before it goes out, so this looks again for about 2 seconds. When it can't tell: false, the page plays.
 */
export async function alertedHere(messageId: string, gap = GAP_MS): Promise<boolean> {
  try {
    const { status, myId, devices } = await pushState();
    const push = status === "on";
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
    const thisMac = local || (push && !!devices.find((d) => d.id === myId)?.thisMac);
    if (!push && !thisMac) return false;
    for (let i = 0; i < TRIES; i++) {
      if (i) await new Promise((r) => setTimeout(r, gap));
      const { sends } = await helperApi.message(messageId);
      if (sends.length) return soundedHere(sends, { push, thisMac });
    }
  } catch { /* the board didn't answer: play */ }
  return false;
}
