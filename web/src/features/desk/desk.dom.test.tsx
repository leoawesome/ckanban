// The desk parts in a page (happy-dom): picking with the mouse and the keyboard, off rows, and the one 3D desk at a time.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

const { act, createElement: h, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { deskMate } = await import("./desk");
const { FaceRow, OptionRow, RadioGroup } = await import("./rows");
const { hasTurn, onTurn, takeTurn } = await import("./liveTurn");

let unmount: (() => void) | null = null;
afterEach(() => { unmount?.(); unmount = null; document.body.innerHTML = ""; });
async function render(el: ReturnType<typeof h>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(el); });
  unmount = () => act(() => root.unmount());
}
const radios = () => [...document.querySelectorAll<HTMLElement>('[role="radio"]')];
const press = (el: HTMLElement, key: string) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

test("the row of faces is one Tab stop: arrows move and pick, and its names say who rests", async () => {
  const picks: string[] = [];
  function Page() {
    const [p, setP] = useState<string | null>("codex");
    return h(FaceRow, { label: "Who do you ask?", picked: p, onPick: (x: string) => { picks.push(x); setP(x); }, mates: [deskMate("claude"), deskMate("codex"), { ...deskMate("qa"), state: "resting" as const }] });
  }
  await render(h(Page));
  expect(document.querySelector('[role="radiogroup"]')!.getAttribute("aria-label")).toBe("Who do you ask?");
  expect(radios().map((r) => r.getAttribute("aria-label"))).toEqual(["@claude", "@codex", "@qa, resting"]);
  expect(radios().map((r) => r.tabIndex)).toEqual([-1, 0, -1]);
  await press(radios()[1], "ArrowRight");
  expect(picks).toEqual(["qa"]);
  expect(document.activeElement).toBe(radios()[2]);
  expect(radios().map((r) => r.tabIndex)).toEqual([-1, -1, 0]);
  await press(radios()[2], "ArrowRight");
  expect(picks).toEqual(["qa", "claude"]);
});

test("an off row can be reached but not picked", async () => {
  const pick = mock(() => {});
  await render(h(RadioGroup, { label: "Who starts", children: [
    h(OptionRow, { key: 1, mate: deskMate("claude"), picked: true, onPick: () => {} }),
    h(OptionRow, { key: 2, mate: deskMate("qa"), picked: false, off: "Resting till 16:00", onPick: pick }),
  ] }));
  await press(radios()[0], "ArrowDown");
  expect(document.activeElement).toBe(radios()[1]);
  await act(async () => radios()[1].click());
  expect(pick).not.toHaveBeenCalled();
});

test("one 3D desk at a time: the newest has the turn and gives it back", () => {
  const a = Symbol("a"), b = Symbol("b"), heard = mock(() => {});
  const off = onTurn(heard);
  const endA = takeTurn(a);
  expect(hasTurn(a)).toBe(true);
  const endB = takeTurn(b);
  expect([hasTurn(a), hasTurn(b)]).toEqual([false, true]);
  endB();
  endB();
  expect(hasTurn(a)).toBe(true);
  endA();
  expect([hasTurn(a), hasTurn(b)]).toEqual([false, false]);
  expect(heard).toHaveBeenCalledTimes(4);
  off();
});
