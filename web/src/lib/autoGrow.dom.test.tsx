import { expect, test } from "bun:test";
import { autoGrow } from "./autoGrow";

test("ticket drafts fit whole lines above a keyboard that leaves the layout viewport unchanged", () => {
  const viewport = { height: 844 };
  const el = { style: {}, scrollHeight: 460 } as HTMLTextAreaElement;
  const globals = { window: { innerHeight: 844, visualViewport: viewport }, getComputedStyle: () => ({
    lineHeight: "22px", paddingTop: "10px", paddingBottom: "10px", borderTopWidth: "1px", borderBottomWidth: "1px",
  }) };
  const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    Object.assign(globalThis, globals);
    for (const [height, expected] of [[844, 198], [480, 132], [400, 110], [844, 198]]) {
      viewport.height = height;
      autoGrow(el, 8, viewport.height);
      expect(el.style.height).toBe(expected + "px");
      expect(el.style.overflowY).toBe("auto");
    }
  } finally {
    for (const key of Object.keys(globals)) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("a draft in the floating chat window grows by the window's height, not the screen's", async () => {
  const { growRoom } = await import("./autoGrow");
  const saved = Object.getOwnPropertyDescriptor(globalThis, "window");
  try {
    Object.defineProperty(globalThis, "window", { value: { innerHeight: 390 }, configurable: true, writable: true });
    const inChat = { closest: (s: string) => s === ".ai-chat" ? { clientHeight: 216 } : null } as unknown as HTMLElement;
    const loose = { closest: () => null } as unknown as HTMLElement;
    expect(growRoom(inChat)).toBe(216);
    expect(growRoom(loose)).toBe(390);
    expect(growRoom(null)).toBe(390);
  } finally {
    if (saved) Object.defineProperty(globalThis, "window", saved);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("a box between two buttons: several lines get the whole width, one line never does, and it goes back when they are gone", async () => {
  const { autoGrowWide } = await import("./autoGrow");
  const saved = ["window", "getComputedStyle"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  try {
    Object.assign(globalThis, { window: { innerHeight: 844 }, getComputedStyle: () => ({ lineHeight: "22px", paddingTop: "10px", paddingBottom: "10px", borderTopWidth: "1px", borderBottomWidth: "1px" }) });
    // 20 letters fit on a line between the buttons, 40 over the whole width.
    const el = { style: {}, dataset: {} as Record<string, string>, value: "", scrollTop: 0, get scrollHeight() { return 20 + 22 * Math.max(1, Math.ceil(this.value.length / ("wide" in this.dataset ? 40 : 20))); } };
    const grow = (letters: number, wide = true) => { el.value = "a".repeat(letters); autoGrowWide(el as unknown as HTMLTextAreaElement, wide, 8); return ["wide" in el.dataset, el.style.height]; };
    expect(grow(20)).toEqual([false, "44px"]);
    // One line over the whole width, two between the buttons: it stays wide while he types on.
    expect([grow(21), grow(22)]).toEqual([[true, "44px"], [true, "44px"]]);
    expect(grow(80)).toEqual([true, "66px"]);
    expect(grow(0)).toEqual([false, "44px"]);
    expect(grow(80, false)).toEqual([false, "110px"]);
  } finally {
    for (const [k, d] of saved) if (d) Object.defineProperty(globalThis, k, d); else Reflect.deleteProperty(globalThis, k);
  }
});

test("on a phone's Chat page a draft grows by the chat between header and bottom bar, and by what the keyboard leaves", async () => {
  const { growRoom, onRoomChange } = await import("./autoGrow");
  const saved = Object.getOwnPropertyDescriptor(globalThis, "window");
  try {
    const view = Object.assign(new EventTarget(), { height: 465 });
    Object.defineProperty(globalThis, "window", { value: Object.assign(new EventTarget(), { innerHeight: 465, visualViewport: view }), configurable: true, writable: true });
    const chat = { clientHeight: 255 };
    const box = { closest: (s: string) => s.includes(".chatp .chat") ? chat : null } as unknown as HTMLElement;
    expect(growRoom(box, true)).toBe(255);
    expect(growRoom(box)).toBe(465); // a computer keeps the screen's
    Object.assign(chat, { clientHeight: 700 });
    expect(growRoom(box, true)).toBe(465); // an iPhone's keyboard covers the page without making it shorter
    let grown = 0;
    const off = onRoomChange(() => grown++);
    view.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    expect(grown).toBe(2);
    off();
    view.dispatchEvent(new Event("resize"));
    expect(grown).toBe(2);
  } finally {
    if (saved) Object.defineProperty(globalThis, "window", saved);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
