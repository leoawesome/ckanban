import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { close() {} } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BrowsersDialog } = await import("./BrowsersDialog");
const { DevicesDialog } = await import("./DevicesDialog");

const holder = { slug: "qa", board: "QA", id: "abc", kind: "chat", title: null };
const owner = { ...holder, since: new Date().toISOString(), id: "chat:abc", title: "a quick chat" };
const device = { name: "solo", capacity: 1, description: "", using: [owner], waiting: [] };
const browser = {
  name: "Solo", id: "solo", sharing: "single", default: true, state: "hidden", note: "", signIn: "Not checked",
  signedInByHand: [], holders: [holder], inUse: 1, turn: { usedBy: owner, waiting: 0 },
};
const state = { boardBrowsers: [browser], chrome: { installed: true }, browsers: [], boards: [], connected: [] };
globalThis.fetch = (async (url: string) => Response.json(url.includes("devices") ? [device] :
  url.includes("copied-logins") ? { sites: [] } : state)) as unknown as typeof fetch;

for (const Dialog of [BrowsersDialog, DevicesDialog]) {
  test(`${Dialog.name} identifies a quick chat once without a ticket link`, async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    try {
      await act(async () => root.render(createElement(Dialog, { board: "qa", onClose() {}, onOpenTicket() {} })));
      expect(document.body.textContent).toContain("a quick chat");
      expect(document.body.textContent).not.toContain("a task that was deleted");
      expect(document.body.textContent).not.toContain("watch the task live");
      expect(document.querySelectorAll("button.device-ticket").length).toBe(0);
      expect(document.body.textContent?.match(/Used now by/g)?.length ?? 0).toBeLessThanOrEqual(1);
    } finally {
      act(() => root.unmount());
    }
  });
}
