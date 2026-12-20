import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());
const { createElement, useRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { useKeepFocusVisible } = await import("./useKeepFocusVisible");

test("a footer appearing scrolls the focused field back into view", () => {
  function Pane({ foot }: { foot: boolean }) {
    const pane = useRef<HTMLDivElement>(null);
    useKeepFocusVisible(pane, foot);
    return createElement("form", null, createElement("div", { ref: pane }, createElement("input", { id: "name" })), foot && createElement("div", null, "Save"));
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root.render(createElement(Pane, { foot: false })));
  const input = document.getElementById("name") as HTMLInputElement;
  const calls: unknown[] = [];
  input.scrollIntoView = (o?: unknown) => { calls.push(o); };
  input.focus();
  flushSync(() => root.render(createElement(Pane, { foot: true })));
  expect(calls).toEqual([{ block: "nearest" }]);
  root.unmount();
});
