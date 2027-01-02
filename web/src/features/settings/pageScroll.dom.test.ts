import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import { watchPageScroll } from "./pageScroll";

GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());

test("switching scrollers survives layout resets, focus correction and scrolling with the keyboard open", () => {
  const column = document.createElement("div");
  column.style.setProperty("--sp-3", "8px");
  column.innerHTML = '<main class="settings-page"><div class="bset-pane"><input></div><footer class="bset-foot"></footer></main>';
  document.body.append(column);
  const pane = column.querySelector<HTMLElement>(".bset-pane")!;
  const input = column.querySelector("input")!;
  const media = Object.assign(new EventTarget(), { matches: false });
  column.getBoundingClientRect = () => new DOMRect(0, 50, 390, 415);
  pane.getBoundingClientRect = () => new DOMRect(0, (media.matches ? 180 : 150) - column.scrollTop, 390, 2000);
  input.getBoundingClientRect = () => new DOMRect(0, pane.getBoundingClientRect().top + 800 - pane.scrollTop, 80, 40);
  column.querySelector("footer")!.getBoundingClientRect = () => new DOMRect(0, 350, 390, 55);
  const stop = watchPageScroll(column, media as MediaQueryList);
  const scroll = (el: HTMLElement, top: number) => {
    el.scrollTop = top;
    el.dispatchEvent(new Event("scroll"));
  };
  const resize = (short: boolean) => {
    media.matches = short;
    scroll(short ? pane : column, 0); // layout reset can arrive before the media event
    media.dispatchEvent(new Event("change"));
    column.dispatchEvent(new Event("scroll"));
  };
  scroll(pane, 500);
  input.focus();
  resize(true);
  expect(column.scrollTop).toBeGreaterThanOrEqual(678);
  expect(input.getBoundingClientRect().top).toBeGreaterThanOrEqual(50);
  resize(false);
  expect(pane.scrollTop).toBe(500);
  input.blur();
  resize(true);
  expect(column.scrollTop).toBe(530); // 30 more pixels of notices
  scroll(column, 780);
  resize(false);
  expect(pane.scrollTop).toBe(750);
  resize(true);
  const next = pane.cloneNode(true) as HTMLElement;
  pane.replaceWith(next);
  resize(false);
  expect(next.scrollTop).toBe(0);
  stop();
  column.remove();
});
