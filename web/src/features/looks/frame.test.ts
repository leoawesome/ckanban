// The host frame's own script (frame.ts hostDocument), run on its own with a stand-in page: which look requests it
// marks with the user's tap. The browser's user activation is `active` below: a mouse press turns it on, and it runs
// out about 5 seconds later (letting go of a mouse gives none).
import { expect, test } from "bun:test";
import { hostDocument } from "./frame";

function host() {
  const script = /<script>([\s\S]*)<\/script>$/.exec(hostDocument("<p>look</p>"))![1];
  const out: Record<string, unknown>[] = [];
  const handlers: ((e: { source: unknown; data: unknown }) => void)[] = [];
  const look = { postMessage: () => {} };
  const parent = { postMessage: (m: Record<string, unknown>) => { out.push(m); } };
  const activation = { isActive: false };
  let now = 1_000_000;
  const frameEl = { contentWindow: look, addEventListener: () => {}, focus: () => {} };
  const run = new Function("document", "navigator", "parent", "addEventListener", "setInterval", "clearInterval", "Date", script);
  run(
    { getElementById: () => frameEl },
    { userActivation: activation },
    parent,
    (type: string, fn: (e: { source: unknown; data: unknown }) => void) => { if (type === "message") handlers.push(fn); },
    () => 0, () => {},
    { now: () => now },
  );
  const fromLook = (data: unknown) => { for (const f of handlers) f({ source: look, data }); return out[out.length - 1]; };
  return { out, activation, fromLook, wait: (ms: number) => { now += ms; } };
}

test("a mouse drag held longer than the tap mark lasts still gives its one move (built-in looks only take moves)", () => {
  const h = host();
  // The press starts the drag while the tap mark is fresh; the look says so.
  h.activation.isActive = true;
  h.fromLook({ type: "drag" });
  // Held for 8 seconds: the browser's mark ran out, and letting go of a mouse gives no new one.
  h.wait(8000);
  h.activation.isActive = false;
  const m = h.fromLook({ type: "move", id: "a", to: "ready", before: null });
  expect(m).toMatchObject({ from: "look", tap: true });
  // One move per drag: a second move from the same drag has no mark.
  expect(h.fromLook({ type: "move", id: "b", to: "ready", before: null })).toMatchObject({ tap: false });
});

test("a drag start without a tap, or a move long after it, gives no mark; the drag note never reaches the board", () => {
  const h = host();
  const before = h.out.length;
  h.fromLook({ type: "drag" });
  expect(h.out.length).toBe(before);
  expect(h.fromLook({ type: "move", id: "a", to: "ready", before: null })).toMatchObject({ tap: false });
  h.activation.isActive = true;
  h.fromLook({ type: "drag" });
  h.activation.isActive = false;
  h.wait(31_000);
  expect(h.fromLook({ type: "move", id: "a", to: "ready", before: null })).toMatchObject({ tap: false });
  // A drag start doesn't mark an open.
  h.activation.isActive = true;
  h.fromLook({ type: "drag" });
  h.activation.isActive = false;
  expect(h.fromLook({ type: "open", what: "ticket", id: "a" })).toMatchObject({ tap: false });
});
