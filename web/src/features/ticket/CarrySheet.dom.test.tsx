// "Who carries on?": a renamed teammate goes by its name everywhere in the sheet, never by its long ID.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import { find } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BotNames, botNames } = await import("../../hooks/botNames");
const { CarrySheet } = await import("./CarrySheet");

const ROSA = "0123456789abcdef0123456789abcdef", SAM = "fedcba9876543210fedcba9876543210";

test("a teammate on the same credit names the one at the desk, not its ID", async () => {
  const till = new Date(Date.now() + 3_600_000).toISOString();
  const option = { who: SAM, kind: "teammate", ai: "claude", aiName: "Claude", modelLabel: null, canWork: false, why: null, restsTill: till, sameAi: true, knows: null, lastHere: null, visiting: false, desks: 0, loses: [] };
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string) => (url.includes("/desk/options")
    ? Response.json({ who: ROSA, options: [option], resting: [], likely: null, uses: { chrome: false, connections: false } }) : Response.json({}))) as unknown as typeof fetch;
  const names = botNames({ teammates: [{ name: ROSA, handle: "rosa" }, { name: SAM, handle: "sam" }] } as any);
  const ticket = { id: "t_1", title: "Cake", status: "review", provider: "claude", teammate: ROSA, desk: { who: ROSA, state: "rest" } } as any;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    root.render(createElement(BotNames.Provider, { value: names }, createElement(CarrySheet, { slug: "b", ticket, onClose: () => {} })));
    await find(".dk-sheet .dk-row, .dk-sheet-body button");
    const text = document.querySelector(".dk-sheet")!.textContent!;
    expect(text).toContain("Same credit as @rosa, back at");
    expect(text).not.toContain(ROSA);
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});
