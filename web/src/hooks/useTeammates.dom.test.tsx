// The list of teammates comes by itself after a refused answer: asked again after 5 seconds, then every 15.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useTeammates } = await import("./useTeammates");

/** The boards asked for, in order; what the next answers are. */
let asked: string[];
let status: number;
let seen: string[];
let root: ReturnType<typeof createRoot>;
let visible: DocumentVisibilityState;
const original = globalThis.fetch;
beforeEach(() => {
  asked = [];
  seen = [];
  status = 500;
  visible = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visible });
  globalThis.fetch = (async (url: string) => {
    if (!url.endsWith("/teammates")) return Response.json({});
    asked.push(url.split("/").at(-2)!);
    return status === 200 ? Response.json({ default: null, teammates: [] }) : Response.json({ error: "Busy" }, { status });
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  jest.useFakeTimers();
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
  document.body.innerHTML = "";
  globalThis.fetch = original;
});

function Probe({ slug }: { slug: string }) {
  const { mates, error, retry } = useTeammates(slug);
  const now = mates ? "list" : error ?? "loading";
  seen.push(now);
  return createElement("button", { onClick: () => void retry() }, now);
}
const answers = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
const show = async (slug: string) => { await act(async () => root.render(createElement(Probe, { slug }))); await answers(); };
const pass = async (ms: number) => { await act(async () => { jest.advanceTimersByTime(ms); }); await answers(); };
const look = async (v: DocumentVisibilityState) => { visible = v; await act(async () => { document.dispatchEvent(new Event("visibilitychange")); }); await answers(); };

test("a refused list is asked for again after 5 s, then every 15 s, until it is there", async () => {
  await show("red");
  expect(asked.length).toBe(1);
  expect(document.body.textContent).toBe("Busy");
  seen = [];
  await pass(4_900);
  expect(asked.length).toBe(1);
  await pass(200);
  expect(asked.length).toBe(2);
  await pass(14_800);
  expect(asked.length).toBe(2);
  await pass(300);
  expect(asked.length).toBe(3);
  // The error stayed on screen all the while.
  expect([...new Set(seen)]).toEqual(["Busy"]);
  status = 200;
  await pass(15_100);
  expect(asked.length).toBe(4);
  expect(document.body.textContent).toBe("list");
  await pass(120_000);
  expect(asked.length).toBe(4);
});

test("not after a 404: an older board has no such list", async () => {
  status = 404;
  await show("red");
  await pass(60_000);
  expect(asked).toEqual(["red"]);
});

test("another board, or leaving, ends it", async () => {
  await show("red");
  status = 200;
  await show("blue");
  await pass(60_000);
  expect(asked).toEqual(["red", "blue"]);
  status = 500;
  await show("green");
  await act(async () => root.unmount());
  await pass(60_000);
  expect(asked).toEqual(["red", "blue", "green"]);
  root = createRoot(document.body);
});

test("a hidden page doesn't ask; shown again, it asks at once and goes on", async () => {
  await show("red");
  await look("hidden");
  await pass(60_000);
  expect(asked.length).toBe(1);
  await look("visible");
  expect(asked.length).toBe(2);
  await pass(15_100);
  expect(asked.length).toBe(3);
});

test("a list that was there stays, and a later refusal starts no asking", async () => {
  status = 200;
  await show("red");
  status = 500;
  await look("visible");
  expect(asked.length).toBe(2);
  await pass(60_000);
  expect(asked.length).toBe(2);
  expect(document.body.textContent).toBe("list");
});
