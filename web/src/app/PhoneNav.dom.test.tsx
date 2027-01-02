import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 390, height: 844 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => Response.json([])) as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { menuTabSays, PhoneMenu, MoreSheet, PhoneNav } = await import("./PhoneNav");
const host = document.body.appendChild(document.createElement("div"));
let root: ReturnType<typeof createRoot>;
afterEach(() => act(() => root.unmount()));
const click = (selector: string) => act(() => host.querySelector<HTMLButtonElement>(selector)!.click());
const labels = (selector: string) => Array.from(host.querySelectorAll(selector), (el) => el.textContent);
const tiles = ["Team", "Terminal", "Files", "Schedules", "Connections", "Sent messages"];
const boardOnly = ["Terminal", "Files", "Schedules", "Board settings", "Snippets"];
const every = ["Team", ...boardOnly, "Connections", "Sent messages", "Phone access", "Notifications", "Keyboard shortcuts", "Report a bug"];

test("Menu: plan usage on top, then its items in order and the version, nothing else", () => {
  root = createRoot(host);
  const calls: string[] = [];
  const items = [...every, "Quick chats"].map((label) => ({ label, onSelect: () => calls.push(label), badge: label === "Schedules" ? "2 failed" : label === "Quick chats" ? <span className="pn-dot" aria-label="New reply" /> : null }));
  act(() => root.render(createElement(PhoneMenu, { items, usage: "Usage details", footer: "ckanban v1", onClose: () => calls.push("close") })));
  expect(host.querySelector("[role=dialog]")?.getAttribute("aria-label")).toBe("Menu");
  expect(labels(".menu-tiles .sheet-label")).toEqual(tiles);
  expect(labels(".menu-rows :is(.sheet-label, .theme-picker-label)")).toEqual(["Board settings", "Notifications", "Theme", "Report a bug"]);
  expect(labels(".menu-content :is(.sheet-label, .theme-picker-label)")).toEqual([...tiles, "Quick chats", "Board settings", "Notifications", "Theme", "Report a bug"]);
  expect(host.querySelector(".menu-content > .sheet-item .pn-dot")?.getAttribute("aria-label")).toBe("New reply");
  const text = host.querySelector(".menu-content")!.textContent!;
  expect(text.startsWith("Usage details")).toBe(true);
  expect(text.endsWith("ckanban v1")).toBe(true);
  expect(labels(".menu-tiles .sheet-item")[3]).toBe("Schedules2 failed");
  expect(host.querySelector(".menu-tiles button:first-child > svg")).toBeTruthy();
  click(".menu-tiles button");
  expect(calls).toEqual(["close", "Team"]);
});

test("Menu without a board leaves out what needs one", () => {
  root = createRoot(host);
  const items = every.filter((l) => !boardOnly.includes(l)).map((label) => ({ label, onSelect() {} }));
  act(() => root.render(createElement(PhoneMenu, { items, usage: null, onClose() {} })));
  expect(labels(".sheet-label")).toEqual(["Team", "Connections", "Sent messages", "Notifications", "Report a bug"]);
});

test("the bar has the Chat tab, with its count, only while the Chat page is on", () => {
  root = createRoot(host);
  const show = (chat?: number) => act(() => root.render(createElement(PhoneNav, { tab: "chat", onTab() {}, urgent: 0, inbox: 0, onMenu() {}, chat } as Parameters<typeof PhoneNav>[0])));
  show();
  expect(labels(".phone-nav button")).not.toContain("Chat");
  show(0);
  expect(labels(".phone-nav button")).toEqual(["Board", "Chat", "Inbox", "Menu"]);
  show(3);
  expect(host.querySelector(".phone-nav [aria-current]")!.getAttribute("aria-label")).toBe("Chat, 3 new");
});

for (const label of ["Chat actions", "Add"]) {
  test(`${label} keeps plain actions and disabled reasons`, () => {
    root = createRoot(host);
    const calls: string[] = [];
    const item = { label: "Photo", onSelect: () => calls.push("photo") };
    act(() => root.render(createElement(MoreSheet, { label, onClose: () => calls.push("close"),
      items: [item, { ...item, label: "Unavailable", off: "Disabled" }] })));
    expect(host.querySelector("[role=dialog]")?.getAttribute("aria-label")).toBe(label);
    expect(host.querySelector(".phone-menu")).toBeNull();
    click("[aria-disabled=true]");
    expect(calls).toEqual([]);
    click(".sheet-item");
    expect(calls).toEqual(["close", "photo"]);
  });
}

test("the Menu tab says why it shows its dot", () => {
  expect(menuTabSays(0, 0, null)).toBeUndefined();
  expect(menuTabSays(0, 1, null, 0, false, "2 huddles live")).toBe("2 huddles live and 1 schedule failed");
  expect(menuTabSays(1, 0, null)).toBe("1 connection needs attention");
  expect(menuTabSays(2, 1, null)).toBe("2 connections need attention and 1 schedule failed");
  expect(menuTabSays(1, 2, "Codex, Grok are full")).toBe("1 connection needs attention, 2 schedules failed and Codex, Grok are full");
});

test("the bottom bar: Board, Inbox with its count spelled out, Menu", () => {
  root = createRoot(host);
  const tabs: string[] = [];
  act(() => root.render(createElement(PhoneNav, {
    tab: "inbox", urgent: 2, inbox: 5, onTab: (t: string) => tabs.push(t), onMenu: () => tabs.push("menu"), menuNews: "Claude is full",
  })));
  expect(Array.from(host.querySelectorAll(".pn-label"), (l) => l.textContent)).toEqual(["Board", "Inbox", "Menu"]);
  const inbox = host.querySelector<HTMLButtonElement>(".pn-item:nth-child(2)")!;
  expect(inbox.getAttribute("aria-label")).toBe("Inbox, 5 waiting, 2 urgent");
  expect(inbox.getAttribute("aria-current")).toBe("page");
  expect(inbox.querySelector(".pn-badge.urgent")?.textContent).toBe("5");
  click(".pn-item:nth-child(2)");
  const menu = host.querySelector<HTMLButtonElement>(".pn-item:last-child")!;
  expect(menu.getAttribute("aria-label")).toBe("Menu, Claude is full");
  expect(menu.querySelector(".pn-dot")).toBeTruthy();
  click(".pn-item:last-child");
  expect(tabs).toEqual(["inbox", "menu"]);
});
