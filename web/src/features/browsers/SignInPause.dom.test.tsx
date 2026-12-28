import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { close() {} } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SignInPauseBanner } = await import("./SignInPause");

const pause = {
  browser: "work", browserName: "Work", site: "buildkite.com", siteName: "buildkite.com", url: "https://buildkite.com/login",
  since: new Date().toISOString(), endsAt: new Date(Date.now() + 30 * 60_000).toISOString(), again: false, window: null, windowSite: null, busyWith: [],
};
const ticket = (signInPause: object | null) => ({ id: "t_1", status: "in_progress", signInPause }) as never;

test("the banner has one button per state, each calling its own route, and says the task carries on after the window closed", async () => {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: { method?: string }) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const errors: string[] = [];
  const show = (p: object | null) => act(async () => root.render(createElement(SignInPauseBanner, { slug: "qa", ticket: ticket(p), onError: (m: string) => void errors.push(m) })));
  const buttons = () => [...document.querySelectorAll<HTMLButtonElement>(".sign-in-pause button")];
  try {
    const base = "/api/board-browsers/work";
    for (const [state, label, route] of [
      [{}, "Sign in", `POST ${base}/sign-in-pause/open`],
      [{ window: "queued", busyWith: ["Report"] }, "Open it now", `POST ${base}/open-now`],
      [{ again: true }, "Try again", `POST ${base}/sign-in-pause/open`],
      [{ window: "open", windowSite: "buildkite.com" }, "I'm signed in", `POST ${base}/sign-in-pause/done`],
    ] as [object, string, string][]) {
      await show({ ...pause, ...state });
      expect(buttons().map((b) => b.textContent)).toEqual(label === "Open it now" ? [label, "Cancel"] : [label]);
      calls.length = 0;
      await act(async () => buttons()[0].click());
      expect(calls).toEqual([route]);
    }
    await show({ ...pause, window: "closing", windowSite: "buildkite.com" });
    expect(buttons()[0].disabled).toBe(true);
    await show(null);
    expect(document.querySelector(".sign-in-pause")?.textContent).toContain("The task is carrying on");
    expect(buttons()).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    act(() => root.unmount());
    globalThis.fetch = original;
  }
});

test("a wait that ended without a window (stopped, or its time ran out) just goes", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = (p: object | null) => act(async () => root.render(createElement(SignInPauseBanner, { slug: "qa", ticket: ticket(p), onError() {} })));
  await show(pause);
  await show(null);
  expect(document.querySelector(".sign-in-pause")).toBeNull();
  act(() => root.unmount());
});

test("inside the app Sign in opens at the task's page without asking the board for a window", async () => {
  const opened: object[] = [];
  const hear = (e: Event) => opened.push((e as CustomEvent).detail);
  window.addEventListener("ckanban:open-in-app", hear);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = (p: object) => act(async () => root.render(createElement(SignInPauseBanner, { slug: "qa", ticket: ticket({ ...pause, inApp: true, ...p }), onError() {} })));
  const buttons = () => [...document.querySelectorAll<HTMLButtonElement>(".sign-in-pause button")];
  await show({});
  await act(async () => buttons()[0].click());
  expect(opened).toEqual([{ browser: "work", url: "https://buildkite.com/login", sign: "buildkite.com" }]);
  await show({ window: "open", windowInApp: true, windowSite: "buildkite.com" });
  expect(buttons().map((b) => b.textContent)).toEqual(["I'm signed in", "Show the sign-in"]);
  window.removeEventListener("ckanban:open-in-app", hear);
  act(() => root.unmount());
});
