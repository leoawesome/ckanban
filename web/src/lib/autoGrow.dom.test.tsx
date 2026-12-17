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
