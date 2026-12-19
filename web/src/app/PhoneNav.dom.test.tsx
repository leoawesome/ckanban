import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 390, height: 844 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => Response.json([])) as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { PhoneMore, MoreSheet } = await import("./PhoneNav");
const host = document.body.appendChild(document.createElement("div"));
let root: ReturnType<typeof createRoot>;
afterEach(() => act(() => root.unmount()));
const click = (selector: string) => act(() => host.querySelector<HTMLButtonElement>(selector)!.click());
const shortcuts = ["Team", "Board settings", "Search", "Files", "Terminal", "Browsers"];
const names = [...shortcuts, "Schedules", "Connections", "Automations", "Notifications", "Looks", "Snippets", "Devices",
  "Chat with…", "Choose floating chats…", "Phone access", "Report a bug"];

for (const [scheduleFails, connections, accounts] of [[0, 0, 1], [1, 0, 2], [0, 13, 5], [1, 13, 24]]) {
  test(`More with ${accounts} accounts, ${scheduleFails} failed schedules and ${connections} connection issues`, () => {
    root = createRoot(host);
    const calls: string[] = [];
    const items = names.map((label) => ({ label, onSelect: () => calls.push(label), badge: label === "Team" ? "1 live new" : null }));
    act(() => root.render(createElement(PhoneMore, {
      items, scheduleFails, connections, accounts, runs: 1, warning: accounts > 1 ? "Claude B is full" : null,
      usage: "Usage details", startUsage: false, bottom: "Theme", onClose: () => calls.push("close"),
    })));
    const labels = (selector: string) => Array.from(host.querySelectorAll(selector), (el) => el.textContent);
    expect(labels(".more-grid .sheet-label")).toEqual(shortcuts);
    expect(labels(".sheet-label").filter((name) => !name?.startsWith("Plan usage")).sort()).toEqual([...names].sort());
    expect(host.textContent).toContain("1 live new");
    expect(host.textContent?.includes("Needs attention")).toBe(!!(scheduleFails || connections));
    const before = host.textContent!.split("Plan usage")[0];
    expect(before.includes("Schedules")).toBe(!!scheduleFails);
    expect(before.includes("Connections")).toBe(!!connections);
    expect(host.textContent).toContain(`${accounts} account${accounts === 1 ? "" : "s"} · 1 run`);
    expect(host.textContent?.includes("Claude B is full")).toBe(accounts > 1);
    const content = host.querySelector<HTMLElement>(".more-content")!;
    content.scrollTop = 80;
    click(".more-usage");
    expect(content.textContent).toBe("Usage details");
    expect(content.scrollTop).toBe(0);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Back to More");
    click('[aria-label="Back to More"]');
    expect(document.activeElement).toBe(host.querySelector(".more-usage"));
    expect(content.scrollTop).toBe(80);
    click(".more-grid button");
    expect(calls).toEqual(["close", "Team"]);
  });
}

for (const label of ["Chat actions", "Add"]) {
  test(`${label} keeps plain actions and disabled reasons`, () => {
    root = createRoot(host);
    const calls: string[] = [];
    const item = { label: "Photo", onSelect: () => calls.push("photo") };
    act(() => root.render(createElement(MoreSheet, { label, onClose: () => calls.push("close"),
      items: [item, { ...item, label: "Unavailable", off: "Disabled" }] })));
    expect(host.querySelector("[role=dialog]")?.getAttribute("aria-label")).toBe(label);
    expect(host.querySelector(".phone-more")).toBeNull();
    click("[aria-disabled=true]");
    expect(calls).toEqual([]);
    click(".sheet-item");
    expect(calls).toEqual(["close", "photo"]);
  });
}

test("More omits an unknown account count and keeps the run count", () => {
  root = createRoot(host);
  act(() => root.render(createElement(PhoneMore, {
    items: [], scheduleFails: 0, connections: 0, accounts: null, runs: 1, warning: null,
    usage: "Usage details", startUsage: false, bottom: "Theme", onClose() {},
  })));
  expect(host.querySelector(".more-usage small")?.textContent).toBe("1 run");
});
