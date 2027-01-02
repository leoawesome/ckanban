import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.EventSource = class { addEventListener() {} close() {} } as never;
globalThis.fetch = (async () => Response.json({ teammates: [], plans: { claude: {} } })) as never;
let resize: () => void;
globalThis.ResizeObserver = class {
  constructor(private callback: () => void) {}
  observe(el: Element) {
    if (el.matches(".huddle-log")) resize = this.callback;
  }
  disconnect() {}
} as never;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { HuddlePanel } = await import("./HuddlePanel");

test("closing the keyboard can temporarily fit every message without losing the reader's place", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const noop = () => {};
  const h = { id: "h", status: "live", createdAt: new Date(2000).toISOString(), participants: [], findings: [], invited: [], seq: 0 };
  const show = (count: number) => act(async () => root.render(createElement(HuddlePanel, {
    slug: "demo", ticket: { id: "t" }, tickets: [],
    state: { loaded: true, latest: h, huddle: h, list: [h], messages: Array.from({ length: count }, (_, seq) =>
      ({ seq, id: String(seq), kind: "message", from: "pip", text: "Hello", mentions: [], ts: h.createdAt })) },
    onError: noop, onOpenTicket: noop, onOpenOutput: noop, onSelect: noop, onOpenChat: noop,
  } as never)));
  await show(1);
  const log = document.querySelector<HTMLElement>(".huddle-log")!;
  let height = 231, content = 597, top = 0;
  Object.defineProperties(log, {
    clientHeight: { get: () => height },
    scrollHeight: { get: () => Math.max(height, content) },
    scrollTop: { get: () => top, set: (y: number) => { top = Math.max(0, Math.min(y, content - height)); } },
  });
  const scroll = (y: number) => {
    log.scrollTop = y;
    log.dispatchEvent(new Event("scroll"));
  };
  const close = () => {
    height = 610; // Window has grown, controls still folded. Browser clamps before ResizeObserver.
    log.scrollTop = top;
    height = 435;
    resize();
    scroll(top); // Delayed browser scroll event
  };
  try {
    resize();
    expect(top).toBe(366);
    scroll(216);
    close();
    expect(top).toBe(162);
    height = 231;
    resize();
    expect(top).toBe(216);
    close();
    content += 80;
    await show(2);
    expect(top).toBe(162);
    scroll(60);
    close();
    expect(top).toBe(60);
    scroll(content - height);
    height = 231;
    resize();
    expect(top).toBe(content - height);
    content += 80;
    await show(3);
    expect(top).toBe(content - height);
  } finally {
    act(() => root.unmount());
  }
});
