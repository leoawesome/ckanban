// The plan list: one line per limit an AI has, no empty slot for one it doesn't, and Claude's 5h line opens what used it.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} } });
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { PlanList } = await import("./PlanUsage");

const soon = new Date(Date.now() + 2 * 3600_000).toISOString();
const cell = (label: string, percent: number) => ({ label, word: label, percent, resetsAt: soon });
const claude = { key: "claude", bot: "claude", name: "Claude", plan: null, short: cell("5h", 22), long: cell("Week", 37), extra: [] };
const grok = { key: "grok", bot: "grok", name: "Grok", plan: null, short: null, long: cell("Month", 13), extra: [] };

let root: ReturnType<typeof createRoot> | null = null;
let used = 0;
async function show(rows: object[]) {
  used = 0;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(createElement(PlanList, { state: { usage: null, plan: null }, rows, onUse: () => { used++; } } as never)));
}
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = "";
});
const lines = () => [...document.querySelectorAll(".plan-row")].map((r) => [...r.querySelectorAll(".usage-plan-line")].map((l) => `${l.querySelector(".plan-label")!.textContent} ${l.querySelector("b")!.textContent}`));

test("the usage grid leaves task progress in a flex row", async () => {
  const style = document.createElement("style");
  style.textContent = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
  document.body.append(style);
  const progress = document.createElement("span");
  progress.className = "plan-line";
  document.body.append(progress);
  await show([claude]);
  expect(getComputedStyle(progress).display).toBe("flex");
  expect(getComputedStyle(document.querySelector(".plan-label")!.parentElement!).display).toBe("grid");
});

test("each AI gets a line per limit it has", async () => {
  await show([claude, grok]);
  expect(lines()).toEqual([["5h 22%", "Week 37%"], ["Month 13%"]]);
  expect(document.body.textContent).toContain("Resets");
  expect(document.body.textContent).not.toContain("–");
});

test("only Claude's 5h line opens what used the 5 hours", async () => {
  await show([claude, { ...grok, short: cell("5h", 5) }]);
  const buttons = [...document.querySelectorAll("button")];
  expect(buttons.map((b) => b.title)).toEqual(["What used the 5 hours"]);
  await act(async () => buttons[0].click());
  expect(used).toBe(1);
});
