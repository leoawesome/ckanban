// Which marks the Chat page's scroll bars get, without a layout: sizes are made up.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { watchScrolling } from "./scrollLine";

GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());
let box: HTMLElement, stop: () => void;
const size = (o: Record<string, number>) => { for (const [k, value] of Object.entries(o)) Object.defineProperty(box, k, { configurable: true, writable: true, value }); };
const has = (name: string, el: Element = box) => el.hasAttribute(`data-${name}`);
const mouse = (type: string, x: number, o: object = {}) => box.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, ...o }));
beforeEach(() => {
  box = document.body.appendChild(document.createElement("div"));
  // 200 wide with a bar of 12 at its right.
  size({ scrollHeight: 1000, clientHeight: 100, offsetWidth: 200, clientWidth: 188, clientLeft: 0, scrollTop: 0 });
  box.getBoundingClientRect = () => ({ left: 10 }) as DOMRect;
  stop = watchScrolling();
});
afterEach(() => { stop(); document.body.innerHTML = ""; });
const scroll = (top: number) => { box.scrollTop = top; box.dispatchEvent(new Event("scroll")); };

test("scrolling marks the box, but not a log that follows its end", () => {
  scroll(900);
  expect([has("scrolling"), has("moved")]).toEqual([false, true]);
  scroll(300);
  expect(has("scrolling")).toBe(true);
  scroll(0);
  expect(has("moved")).toBe(false);
  stop();
  expect(has("scrolling")).toBe(false);
});

test("the mouse on the bar widens it, also while it is dragged away from it", () => {
  mouse("mousemove", 100);
  expect(has("on-bar")).toBe(false);
  mouse("mousemove", 200);
  expect(has("on-bar")).toBe(true);
  mouse("mousemove", 50, { buttons: 1 });
  expect(has("on-bar")).toBe(true);
  mouse("mousemove", 50);
  expect(has("on-bar")).toBe(false);
});

test("the page knows the keyboard until the next click", () => {
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  expect(has("keys", document.documentElement)).toBe(true);
  box.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(has("keys", document.documentElement)).toBe(false);
});
