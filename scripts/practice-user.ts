/**
 * The practice board as its user sees it. What is private to the user (the Chat page's chats) isn't given to a browser that
 * a program drives, so a look at those screens needs a stand-in, as the contract tests have (test/contract/user-browser.ts):
 * this passes each request on to the practice board it was started for, from a process with a browser's name. It only
 * knows that one address, given by practice-board.ts, and ends with it.
 */
const target = process.argv[2]!, boardPid = Number(process.argv[3]);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(target)) throw new Error("not a practice board's address");
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(req) {
    const at = new URL(req.url);
    const headers = new Headers(req.headers);
    headers.delete("host");
    // The page's own address, so the board sees its own origin. Any other site stays what it is, and is refused.
    if (headers.get("origin") === at.origin) headers.set("origin", target);
    const res = await fetch(target + at.pathname + at.search, { method: req.method, headers, body: req.body, redirect: "manual", signal: req.signal, decompress: false } as RequestInit);
    return new Response(res.body, { status: res.status, headers: res.headers });
  },
});
console.log(`http://127.0.0.1:${server.port}`);
setInterval(() => { try { process.kill(boardPid, 0); } catch { process.exit(0); } }, 1000);

export {};
