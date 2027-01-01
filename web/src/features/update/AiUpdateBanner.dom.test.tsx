import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { AiTool } from "../../lib/api/types/aiTools";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
// happy-dom's own keeps the first answer after a resize.
window.matchMedia = ((q: string) => ({ get matches() { return q.includes("max-width") && innerWidth <= 720; }, addEventListener() {}, removeEventListener() {} })) as never;
globalThis.fetch = (async () => Response.json([])) as unknown as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AiUpdateBanner } = await import("./AiUpdateBanner");
const { setAiTools } = await import("../../hooks/useAiTools");

const tool = (id: string, name: string, version: string, latest: string, update: AiTool["update"] = null) =>
  ({ id, name, installed: true, version, latest, updateAvailable: true, checkedAt: null, managedBy: "own", app: null, update }) as AiTool;
const claude = tool("claude", "Claude", "2.1.357", "2.1.358");
const three = [claude, tool("codex", "Codex", "0.1.0", "0.2.0"), tool("grok", "Grok", "1.0.0", "1.1.0")];

/** The line at this width: its words, its buttons, and whether its text takes a row of its own on a phone. */
function line(width: number, tools: AiTool[]) {
  window.happyDOM.setInnerWidth(width);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => { setAiTools(tools); root.render(createElement(AiUpdateBanner)); });
  const bar = host.querySelector(".update-banner")!;
  const got = { text: bar.querySelector("span")!.textContent, buttons: [...bar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent), ownRow: bar.classList.contains("has-action") };
  act(() => root.unmount());
  host.remove();
  return got;
}

test("on a phone a new version is one short line beside its buttons", () => {
  expect(line(390, [claude])).toEqual({ text: "Claude 2.1.358 is out", buttons: ["Update", "Hide"], ownRow: false });
  expect(line(390, three)).toEqual({ text: "3 updates are out", buttons: ["Update all", "Hide"], ownRow: false });
});

test("on a computer it also names the version you have", () => {
  expect(line(1280, [claude]).text).toBe("Claude 2.1.358 is out (you have 2.1.357).");
  expect(line(1280, three).text).toContain("Codex 0.2.0 (you have 0.1.0), Grok 1.1.0 (you have 1.0.0).");
});

test("on a phone a failed update keeps its full words on their own row", () => {
  const update = { state: "failed", from: "2.1.357", to: "2.1.358", waiting: 0, error: "npm couldn't write to its folder.", newModels: [], startedAt: "", finishedAt: "2026-12-24T10:00:00Z" } as AiTool["update"];
  expect(line(390, [{ ...claude, update }])).toEqual({ text: "Claude didn't update. npm couldn't write to its folder.", buttons: ["Try again", "Hide"], ownRow: true });
});
