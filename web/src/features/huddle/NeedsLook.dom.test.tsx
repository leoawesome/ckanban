// The "Needs a look" section beside a huddle's chat (happy-dom): it keeps its place while the huddle runs, with a
// quiet "nothing needs a look" line when no seat does, and hides once the huddle is closed.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
// The board's live events (the Claude accounts list subscribes to them): a quiet stream.
(globalThis as { EventSource?: unknown }).EventSource ??= class { onmessage = null; onerror = null; onopen = null; addEventListener() {} close() {} };

// Providers and avatars ask the server; an empty answer is enough here.
globalThis.fetch = (async () => new Response("[]", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { NeedsLook } = await import("./HuddleTable");
const { seatView } = await import("./runningSeatText");
import type { Huddle, HuddleParticipant } from "../../lib/api";

let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  document.body.innerHTML = "";
});

function seat(handle: string, extra: Partial<HuddleParticipant> = {}): HuddleParticipant {
  return {
    handle, role: "reviewer", preset: "reviewer", model: null, mode: "active", lead: false, canEdit: false, workspace: "shared",
    status: "working", kind: "agent", joinedAt: "2026-12-16T10:00:00Z", running: true, ...extra,
  } as HuddleParticipant;
}

async function render(status: Huddle["status"], ps: HuddleParticipant[]) {
  const closed = status === "closed";
  const h = { status, participants: ps } as unknown as Huddle;
  const seats = ps.map((p) => ({ p, v: seatView(p, { closed, waitingOnYou: false }) }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root!.render(createElement(NeedsLook, { h, seats, open: null, onOpen: () => {} }));
    await new Promise((r) => setTimeout(r, 10));
  });
  return document.querySelector(".hd-look");
}

test("a running huddle with nothing to look at keeps the heading, a 0 count and the empty line", async () => {
  const el = await render("live", [seat("qa"), seat("reviewer")]);
  expect(el).not.toBeNull();
  expect(el!.querySelector("h3")!.textContent).toContain("Needs a look");
  expect(el!.querySelector(".hd-cap")!.textContent).toBe("0");
  expect(el!.querySelector(".hd-look-empty")!.textContent).toBe("Nothing needs a look. Every helper runs on its own AI.");
  expect(el!.querySelectorAll(".hd-look-row").length).toBe(0);
});

test("a closed huddle shows no Needs a look section", async () => {
  expect(await render("closed", [seat("qa")])).toBeNull();
});

test("a seat that fell back shows its row and no empty line", async () => {
  const ai = {
    state: "fallback", saved: { provider: "codex", model: null, effort: null }, now: { provider: "claude", model: "opus", effort: null },
  } as unknown as HuddleParticipant["ai"];
  const el = await render("live", [seat("qa", { ai }), seat("reviewer")]);
  expect(el!.querySelector(".hd-cap")!.textContent).toBe("1");
  expect(el!.querySelectorAll(".hd-look-row").length).toBe(1);
  expect(el!.textContent).toContain("@qa");
  expect(el!.querySelector(".hd-look-empty")).toBeNull();
});
