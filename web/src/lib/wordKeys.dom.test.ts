import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
const { quietWordKeys } = await import("./wordKeys");

let stop: (() => void) | undefined;
const heard: string[] = [];
const listen = (e: KeyboardEvent) => void heard.push(e.key);
afterEach(() => { stop?.(); window.removeEventListener("keydown", listen, true); heard.length = 0; });
function press(vendor: string, key: string, keyCode: number, isComposing = false) {
  stop = quietWordKeys(vendor);
  window.addEventListener("keydown", listen, true);
  const e = new KeyboardEvent("keydown", { key, bubbles: true, isComposing });
  Object.defineProperty(e, "keyCode", { value: keyCode });
  document.body.dispatchEvent(e);
  return [...heard];
}

test("in Apple's browsers the Enter that ends a Chinese or Japanese word reaches no shortcut or list", () => {
  expect(press("Apple Computer, Inc.", "Enter", 229)).toEqual([]);
});
test("an ordinary Enter does", () => {
  expect(press("Apple Computer, Inc.", "Enter", 13)).toEqual(["Enter"]);
});
test("other browsers keep every key: some Android keyboards send 229 for ordinary ones", () => {
  expect(press("Google Inc.", "Enter", 229)).toEqual(["Enter"]);
});
