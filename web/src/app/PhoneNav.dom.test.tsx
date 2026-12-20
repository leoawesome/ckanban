import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 390, height: 844 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => Response.json([])) as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { PhoneTools, MoreSheet, PhoneNav } = await import("./PhoneNav");
const host = document.body.appendChild(document.createElement("div"));
let root: ReturnType<typeof createRoot>;
afterEach(() => act(() => root.unmount()));
const click = (selector: string) => act(() => host.querySelector<HTMLButtonElement>(selector)!.click());
const shortcuts = ["Terminal", "Files", "Connections"];
const names = [...shortcuts, "Schedules", "Automations", "Board settings"];

for (const [scheduleFails, connections, ais] of [[0, 0, 1], [1, 0, 2], [0, 13, 5], [1, 13, 24]]) {
  test(`Tools with ${ais} ais, ${scheduleFails} failed schedules and ${connections} connection issues`, () => {
    root = createRoot(host);
    const calls: string[] = [];
    const items = names.map((label) => ({ label, onSelect: () => calls.push(label), badge: label === "Terminal" ? "board folder" : null }));
    act(() => root.render(createElement(PhoneTools, {
      items, scheduleFails, connections, ais, runs: 1, warning: ais > 1 ? "Claude is full" : null,
      usage: "Usage details", onClose: () => calls.push("close"),
    })));
    const labels = (selector: string) => Array.from(host.querySelectorAll(selector), (el) => el.textContent);
    expect(labels(".more-grid .sheet-label")).toEqual(shortcuts.filter(name => !connections || name !== "Connections"));
    expect(labels(".sheet-label").filter((name) => !name?.startsWith("Plan usage")).sort()).toEqual([...names].sort());
    expect(host.textContent).toContain("board folder");
    expect(host.textContent?.includes("Needs attention")).toBe(!!(scheduleFails || connections));
    const before = host.textContent!.split("Plan usage")[0];
    expect(before.includes("Schedules")).toBe(!!scheduleFails);
    expect(before.includes("Connections")).toBe(true);
    expect(host.textContent).toContain(`${ais} AI${ais === 1 ? "" : "s"} · 1 run`);
    expect(host.textContent?.includes("Claude is full")).toBe(ais > 1);
    const content = host.querySelector<HTMLElement>(".more-content")!;
    content.scrollTop = 80;
    click(".more-usage");
    expect(content.textContent).toBe("Usage details");
    expect(content.scrollTop).toBe(0);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Back to Tools");
    click('[aria-label="Back to Tools"]');
    expect(document.activeElement).toBe(host.querySelector(".more-usage"));
    expect(content.scrollTop).toBe(80);
    click(".more-grid button");
    expect(calls).toEqual(["close", "Terminal"]);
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

test("Tools omits an unknown AI count and keeps the run count", () => {
  root = createRoot(host);
  act(() => root.render(createElement(PhoneTools, {
    items: [], scheduleFails: 0, connections: 0, ais: null, runs: 1, warning: null,
    usage: "Usage details", onClose() {},
  })));
  expect(host.querySelector(".more-usage small")?.textContent).toBe("1 run");
});

test("the bottom bar: Board, Inbox with its count spelled out, Team, Tools, More", () => {
  root = createRoot(host);
  const tabs: string[] = [];
  act(() => root.render(createElement(PhoneNav, {
    tab: "inbox", alerts: 2, inbox: 5, onTab: (t: string) => tabs.push(t), onTools() {}, onMore() {}, toolsAlert: false,
  })));
  expect(Array.from(host.querySelectorAll(".pn-label"), (l) => l.textContent)).toEqual(["Board", "Inbox", "Team", "Tools", "More"]);
  const inbox = host.querySelector<HTMLButtonElement>(".pn-item:nth-child(2)")!;
  expect(inbox.getAttribute("aria-label")).toBe("Inbox, 2 urgent alerts and 5 tickets need you");
  expect(inbox.getAttribute("aria-current")).toBe("page");
  expect(inbox.querySelector(".pn-badge.urgent")?.textContent).toBe("7");
  click(".pn-item:nth-child(2)");
  expect(tabs).toEqual(["inbox"]);
});
