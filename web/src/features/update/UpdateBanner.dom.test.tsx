// "You're on vX" after an update links to that release's notes, as "is out" does, and shows once.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import type { VersionInfo } from "../../lib/api/types/disk";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UpdateBanner } = await import("./UpdateBanner");

const notes = "https://github.com/x/releases/tag/v0.24.0";
const updated = (p: Partial<VersionInfo> = {}) => ({
  version: "0.24.0", latest: "0.24.0", updateAvailable: false, url: notes, install: { state: "idle" },
  justUpdated: { from: "0.23.0", to: "0.24.0", at: "2026-12-25T01:00:00.000Z" }, ...p,
}) as VersionInfo;
let root: ReturnType<typeof createRoot>;
const show = (version: VersionInfo) => act(async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(UpdateBanner, { version, restart: { pending: false, waiting: 0, mode: null }, newHidden: false, onHideNew() {}, phone: false }));
});
const line = () => document.querySelector(".update-banner.done span")?.textContent;
const link = () => document.querySelector<HTMLAnchorElement>(".update-banner.done a");
const close = async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; };
afterEach(async () => { await close(); localStorage.clear(); });

test("the line after an update links to what's new, once", async () => {
  await show(updated());
  expect(line()).toBe("You're on v0.24.0. What's new");
  expect([link()?.href, link()?.target]).toEqual([notes, "_blank"]);
  await close();
  await show(updated());
  expect(line()).toBeUndefined();
});

test("no link without an address, with an unsafe one, or when the address is about a newer version", async () => {
  for (const p of [{ url: null, latest: null }, { url: "javascript:alert(1)" }, { latest: "0.25.0", updateAvailable: true }]) {
    await show(updated(p));
    expect(line()).toBe("You're on v0.24.0.");
    expect(link()).toBeNull();
    await close();
    localStorage.clear();
  }
});
