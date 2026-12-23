// Waits for tests that render a page. A fixed `Bun.sleep(30)` races React on a busy Mac: the sleep can be over before
// the page has drawn, because an update outside `flushSync` is drawn in a later turn of the event loop.

/**
 * Waits until `read` gives something, then until the page is done drawing, and returns it. Fails after `ms`, saying what
 * it waited for and what the page showed.
 * The second wait is for the next key, click or Back: what a change shows is on the page a moment before React runs its
 * effects (a closed dialog leaves the open layers, a page adds its Back step), and an action in between is lost. In a
 * browser those effects come before the next action; React does them later for the events tests make.
 */
export async function until<T>(read: () => T | null | undefined | false, ms = 30_000, what = String(read)): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = read();
    if (got) {
      await settled();
      return read() || got;
    }
    if (Date.now() > end) throw Error(`never came: ${what}\nThe page: ${document.body.textContent}`);
    await Bun.sleep(5);
  }
}

/** Waits until an element matches `selector` and returns it. */
export function find(selector: string): Promise<HTMLElement> {
  return until(() => document.querySelector<HTMLElement>(selector), undefined, selector);
}

/**
 * Waits `ms` (for a timer of the page itself), then until the page is done with what is going on: nothing changed for
 * 10 turns of the event loop. Counted in turns, not in time, so a slow Mac waits longer instead of looking too early.
 * For checking that something did not happen, or did; when one thing must appear, `until` says it better.
 */
export async function settled(ms = 0): Promise<void> {
  await Bun.sleep(ms);
  let before = "";
  for (let same = 0; same < 10; same++) {
    await Bun.sleep(1);
    const now = document.documentElement.outerHTML;
    if (now !== before) same = 0;
    before = now;
  }
}
