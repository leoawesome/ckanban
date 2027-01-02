import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async () => Response.json({ state: "ready" }),
});
Object.assign(window, { isSecureContext: true, MediaRecorder: class {}, OfflineAudioContext: class {} });
Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => new Promise(() => {}) } });
const { act, createElement, useRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useLayer } = await import("../../lib/layers");
const { useSpeechControls } = await import("./SpeechControls");
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterAll(() => {
  act(() => root.unmount());
  return GlobalRegistrator.unregister();
});

test("Escape cancels microphone access before the ticket's own Escape handler", async () => {
  let closed = false;
  function Ticket({ owner }: { owner: boolean }) {
    useLayer(() => { closed = true; }, { base: true });
    const controls = useSpeechControls("a", owner ? () => {} : undefined, useRef(null));
    return createElement("div", null, controls.status, controls.bar, controls.button?.(() => false));
  }
  await act(async () => root.render(createElement(Ticket, { owner: false })));
  expect(document.querySelector(".speech-icon")).toBeNull();
  await act(async () => root.render(createElement(Ticket, { owner: true })));
  await act(async () => document.querySelector<HTMLButtonElement>(".speech-icon")!.click());
  expect(document.querySelector(".speech-bar")).toBeTruthy();
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(closed).toBe(false);
  expect(document.querySelector(".speech-bar")).toBeNull();
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(closed).toBe(true);
});
