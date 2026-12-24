// The phone's Back over the search window (All boards), with the page's own search under it (happy-dom's real history).
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/demo", width: 390, height: 844 });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async (url: string) => Response.json(String(url).includes("scope=open") ? [{ profile: "west", profileName: "West", title: "Quartz", id: "t_1", status: "backlog", body: "", summary: "" }] : [])) as unknown as typeof fetch;

const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { CommandBar } = await import("./CommandBar");
const { layersOf, useBackEntry } = await import("./backEntry");

let root: ReturnType<typeof createRoot>;
const later = (ms = 30) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
afterEach(async () => { await act(async () => root.unmount()); await later(); });
const back = async () => { await act(async () => history.back()); await later(); };
const shown = () => ({ bar: !!document.querySelector(".cmdbar"), search: !!document.querySelector("#search") });

/** What the history entry held when the result opened: the ticket comes after the search window's own step is gone. */
let openedAt: number | null = null;
const noop = () => {};
function Page() {
  const [search, setSearch] = useState(true);
  const [bar, setBar] = useState(false);
  const [team, setTeam] = useState(false);
  useBackEntry(team, () => setTeam(false), { keep: true });
  useBackEntry(search, () => setSearch(false), { keep: true });
  return <>
    {team && <div id="team" />}
    {search && <button id="search" onClick={() => setBar(true)} />}
    {bar && <CommandBar profiles={[]} current="east" tickets={[]} needYou={new Map()} actions={[{ id: "x", label: "Do it", run: () => { setSearch(false); setTeam(true); } }]}
      onOpenTicket={() => { openedAt = layersOf(history.state).length; history.pushState(null, "", "#/west/t_1"); }}
      onOpenChat={noop} onSwitchBoard={noop} onClose={() => setBar(false)} />}
  </>;
}
async function start(width: number) {
  openedAt = null;
  await act(async () => { window.happyDOM.setViewport({ width, height: 844 }); });
  history.replaceState(null, "", "#/demo");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Page />));
  await act(async () => document.querySelector<HTMLElement>("#search")!.click());
  await later();
}
const row = (text: string) => [...document.querySelectorAll<HTMLElement>(".cmdbar-item")].find((r) => r.textContent!.includes(text))!;

test("Back closes the search window only, then the search under it", async () => {
  await start(390);
  expect(shown()).toEqual({ bar: true, search: true });
  await back();
  expect(shown()).toEqual({ bar: false, search: true });
  await back();
  expect(shown()).toEqual({ bar: false, search: false });
  expect(location.hash).toBe("#/demo");
});

test("a picked result still opens, and one Back from it is the page without the window", async () => {
  await start(390);
  await act(async () => row("Quartz").click());
  await later();
  expect([openedAt, location.hash, shown().bar]).toEqual([1, "#/west/t_1", false]);
  await back();
  expect([location.hash, layersOf(history.state).length, shown()]).toEqual(["#/demo", 1, { bar: false, search: true }] as unknown[] as never);
});

test("an action that opens another page over the search leaves one Back step, that page's", async () => {
  await start(390);
  await act(async () => row("Do it").click());
  await later();
  expect([!!document.querySelector("#team"), shown(), layersOf(history.state).length]).toEqual([true, { bar: false, search: false }, 1] as unknown[] as never);
  await back();
  expect([!!document.querySelector("#team"), layersOf(history.state).length]).toEqual([false, 0] as unknown[] as never);
});

test("on a computer the window adds no Back step and a result opens at once", async () => {
  await start(1280);
  expect(layersOf(history.state)).toHaveLength(1);
  await act(async () => { row("Quartz").click(); expect(openedAt).toBe(1); });
});
