// The start form's teammates (usePresetsState) in a browser-like page (happy-dom): switching to a board whose list
// can't load shows that board's own "couldn't load" state, never the teammates of the board before.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

/** Each board's teammates; a board missing here answers 500. */
const lists: Record<string, { name: string }[]> = {};
globalThis.fetch = (async (url: string) => {
  const slug = /\/api\/profiles\/([^/]+)\/huddle-presets/.exec(String(url))?.[1];
  const list = slug ? lists[decodeURIComponent(slug)] : undefined;
  if (!list) return new Response(JSON.stringify({ error: "down" }), { status: 500, headers: { "content-type": "application/json" } });
  return new Response(JSON.stringify(list), { headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { usePresetsState } = await import("./HuddleRoster");

let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  for (const k of Object.keys(lists)) delete lists[k];
});

function Probe({ slug, reload }: { slug: string; reload?: number }) {
  const { presets, failed } = usePresetsState(slug, reload);
  return createElement("p", { id: "out" }, `${failed ? "failed" : "ok"}:${presets ? presets.map((p) => p.name).join(",") : "none"}`);
}

async function show(slug: string, reload = 0) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root!.render(createElement(Probe, { slug, reload }));
  });
  // Let the fetch answer and the state settle.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  return document.getElementById("out")!.textContent;
}

test("another board whose teammates can't load shows its own state, not the last board's teammates", async () => {
  lists.home = [{ name: "alpha" }, { name: "beta" }];
  expect(await show("home")).toBe("ok:alpha,beta");
  expect(await show("other")).toBe("failed:none");
});

test("the same board failing on a reload keeps the teammates it showed", async () => {
  lists.home = [{ name: "alpha" }];
  expect(await show("home")).toBe("ok:alpha");
  delete lists.home;
  expect(await show("home", 1)).toBe("failed:alpha");
});
