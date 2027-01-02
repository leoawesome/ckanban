import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let intersect: (entries: { target: Element; isIntersecting: boolean }[]) => void;
const watched = new Set<Element>();
globalThis.IntersectionObserver = class {
  constructor(cb: typeof intersect) { intersect = cb; }
  observe(el: Element) { watched.add(el); }
  unobserve(el: Element) { watched.delete(el); }
} as any;
mock.module("./face3d", () => ({ useSupport3D: () => "ok", usePicture: () => "strip.png", startEngine: () => {} }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AvatarFace } = await import("./AvatarFace");
const { DeskFace } = await import("../desk/DeskFace");
const { deskMate } = await import("../desk/desk");
const mate = deskMate("baker");

async function mount(mood: "idle" | "working" | "done" | "failed", desk = false) {
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  const animation = { animationName: "av3-run", ready: Promise.resolve(), startTime: 517, playState: "running" };
  HTMLImageElement.prototype.getAnimations = () => [animation as any];
  await act(async () => root.render(desk
    ? createElement(DeskFace, { mate, state: mood === "working" ? "working" : "plain" })
    : createElement(AvatarFace, { look: mate.look, mood })));
  const strip = box.querySelector(".av3-strip")!;
  strip.dispatchEvent(new AnimationEvent("animationstart", { animationName: "av3-run", bubbles: true }));
  await window.happyDOM.waitUntilComplete();
  return { box, animation, face: box.querySelector(".av3")!, close: () => act(async () => root.unmount()) };
}

test("loops use their nearest previous frame boundary and one-shot clips keep their starts", async () => {
  for (const mood of ["idle", "working", "done", "failed"] as const) {
    const { animation, close } = await mount(mood);
    expect(animation.startTime).toBeCloseTo(mood === "done" || mood === "failed" ? 517 : 500);
    await close();
  }
});

for (const desk of [false, true]) {
  const kind = desk ? "desk" : "avatar";
  test(kind + " pauses outside the view and realigns the browser's new start on resume", async () => {
    const { face, animation, close } = await mount("idle", desk);
    expect(watched.has(face)).toBe(true);
    intersect([{ target: face, isIntersecting: false }]);
    expect(face.hasAttribute("data-still")).toBe(true);
    await window.happyDOM.waitUntilComplete();
    animation.startTime = 1642;
    intersect([{ target: face, isIntersecting: true }]);
    await window.happyDOM.waitUntilComplete();
    expect(face.hasAttribute("data-still")).toBe(false);
    expect(animation.startTime).toBe(1625);
    await close();
    expect(watched.has(face)).toBe(false);
  });

  test(kind + " turns a whole SVG layer, never a shape inside it", async () => {
    const { box, close } = await mount("working", desk);
    expect(box.querySelectorAll("svg .bd")).toHaveLength(0);
    expect(box.querySelector("svg.bd > circle")).toBeTruthy();
    await close();
  });
}

const { LiveLine, useWorkingRing } = await import("../chat/ConvTurn");

function Reply() {
  const log = { current: null };
  useWorkingRing(log, true);
  return <div ref={log}><div className="turn"><span className="turn-av claude" />
    <LiveLine action="Working" />
  </div></div>;
}

for (const [selector, duration, steps] of [
  [".ringing", 1100, 26], [".typing-dots i", 1200, 29], ["svg.bd", 1000, 24],
] as const) {
  test(selector + " samples the whole cycle on the shared 24 Hz clock", async () => {
    const box = document.body.appendChild(document.createElement("div"));
    const root = createRoot(box);
    const original = Element.prototype.getAnimations;
    const animations = new Map<Element, any>();
    Element.prototype.getAnimations = function () {
      if (!this.matches(selector)) return [];
      if (!animations.has(this)) {
        const timing = { duration, delay: this.matches("i") ? [...this.parentElement!.children].indexOf(this) * 150 : 0 };
        let frames = [0, .3, .6, 1].map(offset => ({ offset, easing: "ease-in-out" }));
        animations.set(this, {
          animationName: this.matches("i") ? "typing-bob" : "spin",
          startTime: 517, playState: "running", ready: Promise.resolve(),
          effect: { target: this, getTiming: () => ({ ...timing }), updateTiming: (t: object) => Object.assign(timing, t),
            getKeyframes: () => frames, setKeyframes: (f: typeof frames) => { frames = f; } },
        });
      }
      return [animations.get(this)];
    };
    try {
      await act(async () => root.render(<><Reply /><DeskFace mate={mate} state="working" /></>));
      expect(box.querySelectorAll(selector)).toHaveLength(steps === 29 ? 3 : 1);
      for (const el of box.querySelectorAll(selector)) {
        const [a] = el.getAnimations();
        expect(a.startTime).toBeCloseTo(500);
        const timing = a.effect!.getTiming();
        expect(timing.easing).toBe(`steps(${steps})`);
        expect(timing.duration).toBeCloseTo(steps * 1000 / 24);
        expect(timing.delay).toBe(0);
        if (el.matches("i")) {
          const peak = .3 + [...el.parentElement!.children].indexOf(el) * 150 / Number(timing.duration);
          expect((a.effect as KeyframeEffect).getKeyframes()).toContainEqual({ offset: peak, easing: "ease-in-out" });
        }
      }
    } finally {
      Element.prototype.getAnimations = original;
      await act(async () => root.unmount());
    }
  });
}
