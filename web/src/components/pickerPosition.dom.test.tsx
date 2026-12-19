import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => Response.json(Array.from({ length: 5 }, (_, id) =>
  ({ id, name: "choice" + id, text: "Insert " + id, scope: "global" })))) as unknown as typeof fetch;

const { act, createElement, useRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useSnippetPicker } = await import("../features/board/SnippetPicker");

test("all five snippets fit or scroll inside the viewport in a tall description", async () => {
  let select!: () => void;
  function Editor() {
    const ref = useRef<HTMLTextAreaElement>(null);
    const picker = useSnippetPicker({ slug: "test", ref, setValue() {} });
    select = picker.handlers.onSelect;
    return createElement("div", {}, createElement("textarea", { ref, defaultValue: "@" }), picker.popup);
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(createElement(Editor)));
    const editor = document.querySelector("textarea")!;
    editor.setSelectionRange(1, 1);
    editor.getBoundingClientRect = () => new DOMRect(10, 160, 320, window.innerHeight - 250);
    act(select);
    const list = document.querySelector<HTMLElement>(".snippet-pop")!;
    expect(list.querySelectorAll("[role=option]")).toHaveLength(5);
    const height = Math.min(280, parseFloat(list.style.maxHeight) || 280);
    expect(height).toBeGreaterThan(0);
    const offset = parseFloat(list.style.top || list.style.bottom);
    expect(offset + height).toBeLessThanOrEqual(window.innerHeight);
    // A scrolled short editor at the bottom should now open above.
    editor.getBoundingClientRect = () => new DOMRect(10, window.innerHeight - 70, 320, 60);
    editor.dispatchEvent(new Event("scroll"));
    expect(list.style.top).toBe("");
    expect(parseFloat(list.style.bottom)).toBeGreaterThanOrEqual(70);
  } finally {
    act(() => root.unmount());
  }
});
