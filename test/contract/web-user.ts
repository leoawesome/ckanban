// "The user's browser" on a ticket (GET .../tickets/:id/web, contracts/api.md), as the board's window uses it. The daemon
// looks at the process behind a connection, so the WebSocket is held by a Bun process started through the link named
// "Google Chrome" of user-browser.ts; it passes messages on over its input and output. Run as a script, it is that process.
import { chromeLink } from "./user-browser";

export interface Heard { t: string; at: number; [k: string]: any }

export interface WebUser {
  /** Everything heard so far; a picture has its JPEG in `jpeg`. */
  heard: Heard[];
  send(m: Record<string, unknown>): void;
  /** The first message after the last `mark()` that fits, waiting for it. */
  until(what: string, fits: (m: Heard) => boolean, ms?: number): Promise<Heard>;
  mark(): void;
  /** Ends the connection without a word, as a lost network does. */
  cut(): Promise<void>;
  /** Resolves with the close code (or the failed handshake) when the other side ends it. */
  over: Promise<string>;
}

export function webUser(base: string, path: string, opts: { origin?: string | null; headers?: Record<string, string>; plain?: boolean; seen?: boolean } = {}): WebUser {
  const arg = { url: base.replace("http:", "ws:") + path, headers: { ...(opts.origin === null ? {} : { origin: opts.origin ?? base }), ...opts.headers }, seen: opts.seen ?? true };
  const p = Bun.spawn([opts.plain ? process.execPath : chromeLink(), import.meta.path, JSON.stringify(arg)], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const heard: Heard[] = [];
  let from = 0;
  let wake: (() => void)[] = [];
  let ended = "";
  const over = (async () => {
    let buf = "";
    const dec = new TextDecoder();
    for await (const chunk of p.stdout as any as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop()!;
      for (const l of lines) {
        const m = JSON.parse(l);
        if (m.t === "_over") ended = m.why;
        else heard.push(m.jpeg ? { ...m, jpeg: Buffer.from(m.jpeg, "base64") } : m);
      }
      for (const w of wake.splice(0)) w();
    }
    ended ||= "cut";
    for (const w of wake.splice(0)) w();
    return ended;
  })();
  return {
    heard, over,
    send(m) { p.stdin.write(JSON.stringify(m) + "\n"); p.stdin.flush(); },
    mark() { from = heard.length; },
    async until(what, fits, ms = 8_000) {
      const stop = Date.now() + ms;
      for (;;) {
        const i = heard.findIndex((m, k) => k >= from && fits(m));
        if (i >= 0) return heard[i]!;
        const left = stop - Date.now();
        if (left <= 0 || ended) {
          const said = heard.slice(from).filter((m) => m.t !== "picture").map((m) => JSON.stringify({ ...m, jpeg: undefined }).slice(0, 200));
          throw new Error(`${ended ? `the connection ended (${ended})` : "timed out"} waiting for ${what}; heard ${heard.length - from} messages, without pictures:\n${said.join("\n")}`);
        }
        await Promise.race([new Promise<void>((r) => wake.push(r)), Bun.sleep(left)]);
      }
    },
    async cut() { p.kill("SIGKILL"); await p.exited; },
  };
}

if (import.meta.main) {
  const { url, headers, seen } = JSON.parse(process.argv[2]!);
  const say = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
  const ws = new WebSocket(url, { headers } as any);
  ws.binaryType = "arraybuffer";
  let head: any = null;
  ws.onmessage = (e) => {
    const at = Math.round(performance.now() * 10) / 10;
    if (typeof e.data !== "string") {
      say({ ...head, at, jpeg: Buffer.from(e.data as ArrayBuffer).toString("base64") });
      if (seen && head) ws.send(JSON.stringify({ t: "seen", n: head.n }));
      head = null;
      return;
    }
    const m = JSON.parse(e.data);
    if (head) say({ t: "_over", why: "a message between a picture and its words" });
    if (m.t === "picture") head = m;
    else say({ ...m, at });
  };
  const opened = new Promise<void>((r) => (ws.onopen = () => r()));
  ws.onclose = (e) => { say({ t: "_over", why: `closed ${e.code}` }); process.exit(0); };
  ws.onerror = () => {};
  await opened;
  let buf = "";
  const dec = new TextDecoder();
  for await (const chunk of Bun.stdin.stream() as any as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop()!;
    for (const l of lines) {
      ws.send(l);
      // When the message left, on the same clock as `at` of what comes back.
      say({ t: "_sent", of: JSON.parse(l).t, at: Math.round(performance.now() * 10) / 10 });
    }
  }
  process.exit(0);
}
