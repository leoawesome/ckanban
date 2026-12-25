import { expect, test } from "bun:test";
import { laterPart } from "./later";

const Page = () => null, Sorry = () => null;
const kept = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }; };

test("a part that is gone after a board update: the page loads itself again once, then says so", async () => {
  const store = kept();
  let reloads = 0;
  const gone = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module"));
  const reload = () => { reloads++; };
  // It waits for the new page: nothing is drawn meanwhile.
  expect(await Promise.race([laterPart(gone, Sorry, reload, store, 1000), Bun.sleep(5).then(() => "waits")])).toBe("waits");
  expect(reloads).toBe(1);
  // Still gone right after: no loop.
  expect((await laterPart(gone, Sorry, reload, store, 5000)).default).toBe(Sorry);
  expect(reloads).toBe(1);
  // Another update, later.
  void laterPart(gone, Sorry, reload, store, 60_000);
  await Bun.sleep(5);
  expect(reloads).toBe(2);
});

test("a part that comes is that part, and a browser without storage never loops", async () => {
  expect((await laterPart(() => Promise.resolve({ default: Page }), Sorry, () => { throw new Error("no"); }, kept())).default).toBe(Page);
  const none = { getItem: () => null, setItem: () => { throw new Error("no storage"); } };
  let reloads = 0;
  expect((await laterPart(() => Promise.reject(new Error("x")), Sorry, () => { reloads++; }, none)).default).toBe(Sorry);
  expect(reloads).toBe(0);
});
