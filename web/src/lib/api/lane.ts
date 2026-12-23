/**
 * Runs calls at most `max` at a time; the rest wait their turn, first come first served.
 *
 * The browser opens six connections to the board and the live-updates stream keeps one. Calls that can wait seconds for
 * an answer share a lane, so they never take every connection and what the user taps goes out at once.
 *
 * A call that got no answer for `giveUpMs` keeps waiting but loses its place, so it can't hold up the others for good.
 */
export function lane(max: number, giveUpMs = 20_000): <T>(call: () => Promise<T>) => Promise<T> {
  let open = 0;
  const waiting: (() => void)[] = [];
  return async (call) => {
    if (open < max) open++;
    // A call that ends hands its place to the first one waiting.
    else await new Promise<void>((go) => waiting.push(go));
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      const next = waiting.shift();
      if (next) next();
      else open--;
    };
    const timer = setTimeout(leave, giveUpMs);
    try {
      return await call();
    } finally {
      clearTimeout(timer);
      leave();
    }
  };
}
