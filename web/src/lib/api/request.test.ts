// What counts as an answer from the board, and what a tap on a board that is older than the page says.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { boardDown } from "../boardDown";
import { req, setServerConfirm } from "./request";

const original = globalThis.fetch;
afterAll(() => { globalThis.fetch = original; boardDown.answered(); });
let answer: () => Response;
globalThis.fetch = (async () => answer()) as unknown as typeof fetch;
beforeEach(() => boardDown.answered());

const page = (status: number) => () => new Response("<html><h1>Error 1033</h1></html>", { status, headers: { "content-type": "text/html" } });
const says = async (method: string, url = "/api/x") => {
  try { await req(method, url, method === "GET" ? undefined : {}); } catch (e) { return e as Error & { status?: number }; }
  throw new Error("it went through");
};

test("a tunnel's error page is no answer, for a request and for the page's own check", async () => {
  answer = page(530);
  const e = await says("GET");
  expect([e.message, e.status]).toEqual(["The board isn't answering.", undefined]);
  expect(boardDown.state()).toBe("checking");
  // The check gets the same page: the board stays unreachable.
  expect(await boardDown.retry()).toBe(false);
  expect(boardDown.state()).not.toBe("up");
  answer = () => Response.json({ pending: false });
  expect(await boardDown.retry()).toBe(true);
  expect(boardDown.state()).toBe("up");
});

test("any JSON answer is the board's own, also an error; so is a page below 500", async () => {
  answer = () => Response.json({ error: "disk full" }, { status: 500 });
  expect((await says("POST")).message).toBe("disk full");
  expect(boardDown.state()).toBe("up");
  boardDown.suspect();
  expect(await boardDown.retry()).toBe(true);
  answer = page(404);
  expect((await says("GET")).status).toBe(404);
  expect(boardDown.state()).toBe("up");
});

test("a request the page gave up on doesn't say the board is gone", async () => {
  const stop = new AbortController();
  answer = () => { stop.abort(); return page(530)(); };
  await req("GET", "/api/x", undefined, stop.signal).catch(() => {});
  expect(boardDown.state()).toBe("up");
});

test("with a limit, a request that never answers gives up, also halfway its answer; the time of the user's own answer isn't counted", async () => {
  const usual = globalThis.fetch;
  const cut = (init: RequestInit) => new Promise<never>((_, no) => init.signal!.addEventListener("abort", () => no(init.signal!.reason)));
  const tried = async () => { try { await req("PATCH", "/api/x", {}, undefined, 20); } catch (e) { return (e as Error).message; } };
  try {
    globalThis.fetch = ((_u: string, init: RequestInit) => cut(init)) as unknown as typeof fetch;
    expect(await tried()).toBe("The board isn't answering.");
    expect(boardDown.state()).toBe("checking");
    globalThis.fetch = (async (_u: string, init: RequestInit) => ({ status: 200, ok: true, json: () => cut(init) })) as unknown as typeof fetch;
    expect(await tried()).toBe("The board isn't answering.");
    let n = 0;
    globalThis.fetch = (async () => n++ ? Response.json({ id: "t" }) : Response.json({ confirm: "huddle-open", error: "x" }, { status: 409 })) as unknown as typeof fetch;
    setServerConfirm(async () => { await Bun.sleep(60); return "anyway"; });
    expect(await req<{ id: string }>("PATCH", "/api/x", {}, undefined, 20)).toEqual({ id: "t" });
  } finally {
    setServerConfirm(null);
    globalThis.fetch = usual;
  }
});

const NEW = "The board doesn't know this yet. New buttons work after the board has restarted.";
test("a change the board has no route for says so in a sentence; reading and a named missing thing stay as they are", async () => {
  answer = () => Response.json({ error: "not found" }, { status: 404 });
  for (const m of ["POST", "PATCH", "PUT", "DELETE"]) expect([m, (await says(m)).message, (await says(m)).status]).toEqual([m, NEW, 404]);
  expect((await says("GET")).message).toBe("not found");
  answer = () => Response.json({ error: "ticket t_1 not found" }, { status: 404 });
  expect((await says("POST")).message).toBe("ticket t_1 not found");
  answer = () => Response.json({ error: "not found" }, { status: 410 });
  expect((await says("POST")).message).toBe("not found");
});
