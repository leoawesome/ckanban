import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { PushSection } = await import("./PushSection");

const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterEach(() => act(() => root.render(null)));

test("blocked alerts: Safari on a Mac gets its own way to allow them, Chrome keeps the address bar's", async () => {
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {} });
  Object.assign(window, { PushManager: class {}, Notification: { permission: "denied" } });
  Object.assign(globalThis, { Notification: { permission: "denied" } });
  spyOn(api, "push").mockImplementation(async () => ({ devices: [], dropped: [] }) as any);
  const says = async (ua: string) => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: ua });
    await act(async () => root.render(createElement(PushSection, { key: ua, profile: null })));
    return document.querySelector(".push-blocked")!.textContent!;
  };
  expect(await says(SAFARI)).toBe("Alerts are blocked for the board in Safari. To allow them: open Safari's Settings, Websites, Notifications, set this address to Allow, then reload the board and tap Turn on.");
  expect(await says(CHROME)).toContain("click the icon left of the address bar");
});

test("a device that signed up again shortly before its old sign-up ended gets no warning; others do", async () => {
  const at = new Date(Date.now() - 86_400_000).toISOString();
  const old = { id: "old", label: "Android · Chrome (Home Screen)", at };
  const shown = async (dropped: object[]) => {
    spyOn(api, "push").mockImplementation(async () => ({ devices: [{ id: "new", label: old.label, createdAt: at }], dropped }) as any);
    await act(async () => root.render(createElement(PushSection, { key: Math.random(), profile: null })));
    return [...document.querySelectorAll(".push-dropped")].map((e) => e.textContent);
  };
  expect(await shown([{ ...old, replaced: true }])).toEqual([]);
  expect(await shown([old])).toEqual(["Android · Chrome (Home Screen) stopped getting notifications 1d ago. Open the board there and turn them on again."]);
  expect(await shown([{ ...old, replaced: true }, { ...old, id: "ipad", label: "iPad · Safari" }])).toHaveLength(1);
});
