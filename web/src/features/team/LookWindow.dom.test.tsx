import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import { until } from "../../lib/pageWait";
GlobalRegistrator.register({ width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
const { createRoot } = await import("react-dom/client");
const { BotRoutines } = await import("./BotRoutines");
const { BotNavigation } = await import("./botHome");

test("Look around: changes go out together on Save, closing asks first, and the whole activity loads by page and opens its tickets", async () => {
  const original = globalThis.fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const at = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
  const row = { at: at(0), kind: "did", mode: "act", title: "Started “Cake menu”", text: "The menu is ready.", costUsd: 0.7, board: "blue", ticket: "t_1", acted: ["Sent the newsletter"] };
  const view: any = {
    revision: 3, suggestions: [], ideaBoards: [], sources: { details: [] }, access: { agent: {}, connections: [] },
    look: { enabled: false, mode: "suggest", cadence: "1h", when: "work", where: "home", instructions: "" },
    home: { slug: "red", name: "Flower shop" }, recent: [row], more: true,
  };
  const sent: any[] = [], opened: string[] = [];
  globalThis.fetch = (async (_: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push(body);
    if (body.action === "activity") return Response.json(body.before
      ? { rows: [{ at: at(60), kind: "skipped", title: "Skipped", text: "Nothing changed." }], before: null, top: 240 }
      : { rows: [row], before: 120, top: 240 });
    if (body.action === "set") { view.revision++; Object.assign(view.look, body.settings); }
    return Response.json(structuredClone(view));
  }) as any;
  const all = <T extends HTMLElement>(q: string) => [...document.querySelectorAll<T>(q)];
  const button = (label: string) => all<HTMLButtonElement>("button").find((b) => b.textContent!.trim().startsWith(label))!;
  const radio = (label: string) => all("[role=radio]").find((b) => b.textContent!.startsWith(label))!;
  const group = (label: string) => all(`[role=radiogroup][aria-label="${label}"] [role=radio]`).map((r) => r.textContent);
  try {
    root.render(
      <BotNavigation.Provider value={{ draft() {}, schedules() {}, connections() {}, ticket: (id, board) => opened.push(`${board}/${id}`) }}>
        <BotRoutines slug="red" id="bot1" handle="pip" />
      </BotNavigation.Provider>,
    );
    (await until(() => button("Look around"))).click();
    await until(() => document.querySelector(".look-win"));
    expect(document.querySelector(".modal h3")!.textContent).toBe("Look around · @pip");
    expect(group("Where")).toEqual(["Flower shop", "All boards"]);
    expect(document.body.innerText).toContain("It changes nothing.");
    expect(button("Save").disabled).toBe(true);
    expect(button("Run now").disabled).toBe(true);

    radio("Decide and do").click();
    await until(() => document.body.innerText.includes("It never asks first, also before it sends, pays, deletes or publishes."));
    radio("Day at 8:00").click();
    await until(() => group("When").join() === "Weekdays,Every day");
    const area = document.querySelector<HTMLTextAreaElement>(".look-win textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Answer new reviews");
    area.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => document.querySelector(".look-foot [role=status]")!.textContent === "Not saved yet" && area.value === "Answer new reviews");
    all<HTMLButtonElement>(".look-win [aria-label=Close]")[0].click();
    await until(() => document.body.innerText.includes("Discard changes?"));
    button("Cancel").click();
    await until(() => !document.body.innerText.includes("Discard changes?"));
    await until(() => !button("Save").disabled);
    button("Save").click();
    await until(() => document.querySelector(".look-foot [role=status]")!.textContent === "Saved. Switch it on to start.");
    expect(sent.filter((b) => b.action === "set")).toEqual([
      { action: "set", revision: 3, job: "look", settings: { instructions: "Answer new reviews", mode: "act", cadence: "day" } },
    ]);

    button("Show all activity").click();
    await until(() => document.querySelector(".look-acts .look-row"));
    button("Load older").click();
    await until(() => document.querySelectorAll(".look-acts .look-row").length === 2);
    expect(document.querySelector<HTMLElement>(".look-acts")!.innerText).toContain("No AI used.");
    expect(button("Load older")).toBeUndefined();
    expect(sent.filter((b) => b.action === "activity")).toEqual([
      { action: "activity" },
      { action: "activity", before: 120, top: 240 },
    ]);
    document.querySelector<HTMLButtonElement>('[aria-label="Back to Look around"]')!.click();
    await until(() => !document.querySelector(".look-acts"));
    expect(document.querySelector(".look-win")).not.toBeNull();
    document.querySelector<HTMLButtonElement>("button.look-row")!.click();
    await until(() => opened.length);
    expect(opened).toEqual(["blue/t_1"]);
    expect(document.querySelector(".look-win")).toBeNull();
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});
