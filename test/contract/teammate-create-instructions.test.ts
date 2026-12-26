/** A teammate made with its instructions works by them, and its tickets are told its one-line job (contracts/api.md, "Personal bot assignment"). */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { startMcp } from "./mcp";
import { phone, writeRemoteJson } from "./phone";

const p = "/api/profiles/red";

test("a teammate made with instructions gets them and its job in its tickets, and the page can undo them", async () => {
  const d = await startDaemon({ before: ({ home }) => writeRemoteJson(home, true) });
  const m = await startMcp(d);
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30_000, "bot list");
    await d.api("POST", "/api/profiles", { name: "Red", path: d.project });
    await d.api("POST", `${p}/teammates/first`, { ai: "claude", name: "Pip" });
    const make = (name: string, extra: object) => m.call("create_teammate", { name, provider: "claude", scope: "global", ...extra });
    const made = await make("maple", { does: "Counts every apple twice", instructions: "End with the word maple." });
    expect(made.isError, made.text).toBe(false);
    expect((await make("birch", { does: "Only waters the plants" })).isError).toBe(false);
    expect((await make("elm", { instructions: 3 })).isError).toBe(true);
    const mates = (await d.api("GET", `${p}/teammates`)).data.teammates;
    const id = (handle: string) => mates.find((t: any) => t.handle === handle).botId;
    expect(mates.some((t: any) => t.handle === "elm")).toBe(false);

    const run = async (teammate: string, title: string) => {
      const t = await d.api("POST", `${p}/tickets`, { title, body: "Say hello.", status: "ready", mode: "auto", teammate });
      expect(t.status, t.text).toBe(201);
      return until(() => existsSync(d.env.FAKE_ARGS_FILE)
        ? readJsonl(d.env.FAKE_ARGS_FILE).find((x: any) => JSON.stringify(x).includes(title)) : null, 20_000, title);
    };
    const times = (x: any, words: string) => JSON.stringify({ ...x, env: null }).split(words).length - 1;
    const maple = await run(id("maple"), "Maple's work");
    expect(times(maple.args ?? maple, "Your job: Counts every apple twice")).toBe(1);
    expect(times(maple, "End with the word maple.")).toBeGreaterThan(0);
    const birch = await run(id("birch"), "Birch's work");
    expect(times(birch.args ?? birch, "Your job: Only waters the plants")).toBe(1);
    const pip = await run(id("pip"), "Pip's work");
    expect(JSON.stringify(pip)).not.toMatch(/Your job:|End with the word maple/);

    // Asked into another teammate's ticket, it is told the same, once; the ticket's own teammate still has no line.
    const card = (await d.api("POST", `${p}/tickets`, { title: "Pip's desk", body: "Look.", status: "review", teammate: id("pip") })).data.id;
    const visit = async (handle: string) => {
      expect((await d.api("POST", `${p}/tickets/${card}/chat`, { text: `@${handle} what do you see?` })).data.guestTurn).toBeTruthy();
      return until(() => readJsonl(d.env.FAKE_ARGS_FILE).find((x: any) => JSON.stringify(x).includes(`You are @${handle}, a teammate visiting`)), 20_000, `${handle}'s visit`);
    };
    const guest = await visit("birch");
    expect(times(guest.args, "Your job: Only waters the plants")).toBe(1);
    const both = await visit("maple");
    expect(times(both.args, "Your job: Counts every apple twice")).toBe(1);
    expect(times(both, "End with the word maple.")).toBeGreaterThan(0);

    const page = async (action: string, body: object) => (await phone(d, "POST", `${p}/bot-homes/${id("maple")}/${action}`, { page: "soul", ...body }));
    expect((await page("history", {})).data.changes[0]).toMatchObject({ revision: 1, kind: "edit", by: "by an AI outside the board", text: "End with the word maple." });
    expect((await page("edit", { revision: 0, text: "Mine" })).status).toBe(409);
    expect((await page("undo", { revision: 1, target: 1 })).data).toEqual({ revision: 2, text: "" });
  } finally {
    await m.close();
    await d.stop();
  }
}, 60_000);
