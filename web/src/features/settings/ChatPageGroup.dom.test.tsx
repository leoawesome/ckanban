// The Chat page's switch under Team, Defaults, All boards: off it is one row, on it also asks which board the chats live on.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { settled, until } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatPageGroup } = await import("./ChatPageGroup");
const { BoardSettingsDialog } = await import("./BoardSettingsDialog");

const boards = [{ slug: "shop", name: "Shop", path: "/shop" }, { slug: "bakery", name: "Bakery", path: "/bakery" }];
let state: any, sent: any[], refuse: string | null;
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  state = { on: false, home: null, homeName: null, chats: [], fresh: 0 }; sent = []; refuse = null;
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (path === "/api/chat-page" && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body));
      sent.push(body);
      if (refuse) return Response.json({ error: refuse }, { status: 409 });
      state = { ...state, home: "shop", homeName: "Shop", ...body };
    }
    if (path === "/api/chat-page") return state ? Response.json(state) : Response.json({}, { status: 404 });
    if (path === "/api/profiles") return Response.json(boards);
    if (path.endsWith("/working")) return Response.json({ working: [] });
    if (path.endsWith("/teammates")) return Response.json({ coreAgent: "pip", coreRevision: 1, boardOverride: null, default: "pip", teammates: [], legacyOwners: [], jobs: [] });
    if (path.includes("teamDefaults=1")) return Response.json({ shared: {}, board: boards.find((b) => path.includes(b.slug)) ?? boards[0], small: null });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });
const page = () => document.body.textContent!;
const theSwitch = () => document.querySelector<HTMLElement>("[role=switch], input[type=checkbox]")!;

test("switched on, it saves at once and shows the home board with what another one means", async () => {
  root.render(createElement(ChatPageGroup));
  await until(theSwitch);
  expect(page()).toContain("Talk to one main teammate about all boards.");
  expect(page()).not.toContain("home board");
  theSwitch().click();
  await until(() => page().includes("home board"));
  expect(sent).toEqual([{ on: true }]);
  expect(page()).toContain("Jobs that fit no board become tickets there. Another board shows its own chats");
});

test("a refused change says why and leaves the switch as it was", async () => {
  refuse = "Make a board first.";
  root.render(createElement(ChatPageGroup));
  (await until(theSwitch)).click();
  await until(() => page().includes("Make a board first."));
  expect(page()).not.toContain("home board");
});

test("a server without the page shows no switch", async () => {
  state = null;
  root.render(createElement(ChatPageGroup));
  await settled(50);
  expect(page()).toBe("");
});

test("the delete window says the chats go too, only for their home board while the page is on", async () => {
  const line = "The chats of the Chat page live on this board and are deleted with it.";
  const ask = async (slug: number) => {
    root.unmount();
    document.body.innerHTML = "";
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(createElement(BoardSettingsDialog, { profile: boards[slug] as never, onDirty: () => {}, onClose() {}, onSaved() {}, onDeleted() {} }));
    (await until(() => [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent!.startsWith("Delete board")))).click();
    await until(() => page().includes("to delete it"), 3000, `the delete window of ${boards[slug].name}`);
    await settled(50);
    return page().includes(line);
  };
  expect(await ask(0)).toBe(false);
  state = { ...state, on: true, home: "shop" };
  expect(await ask(0)).toBe(true);
  expect(await ask(1)).toBe(false);
});
