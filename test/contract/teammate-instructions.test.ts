/** An AI reads and changes a teammate's instructions for the user (`manage_teammate`; contracts/api.md, "Personal bot assignment"). */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { startMcp } from "./mcp";
import { phone, writeRemoteJson } from "./phone";
import { asUser } from "./user-browser";

const p = "/api/profiles/red";

test("instructions are read first, saved for one place, kept in the history with who did it, and taken back", async () => {
  const d = await startDaemon({ env: { FAKE_MODE: "slow", FAKE_ENV_PREFIXES: "CKANBAN_TEAM_TOKEN,CKANBAN_TICKET,CKANBAN_QUICK_CHAT" } });
  const open: { close(): Promise<unknown> }[] = [];
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30_000, "bot list");
    await d.api("POST", "/api/profiles", { name: "Red", path: d.project });
    const pip = (await d.api("POST", `${p}/teammates/first`, { ai: "claude", name: "Pip" })).data.default;
    const id = (await d.api("POST", `${p}/teammates/create`, { name: "maple", provider: "claude", scope: "global" })).data.teammate.name;
    writeRemoteJson(d.home, true);
    const ticket = (await d.api("POST", `${p}/tickets`, { title: "Set up Maple", status: "backlog" })).data.id;
    await d.api("POST", `${p}/tickets/${ticket}/chat`, { text: "Maple should answer in one line." });
    const env: any = await until(() => existsSync(d.env.FAKE_ARGS_FILE)
      ? readJsonl(d.env.FAKE_ARGS_FILE).find((c: any) => c.env?.CKANBAN_TICKET && c.env.CKANBAN_TEAM_TOKEN)?.env : null, 15_000, "the chat");
    const m = await startMcp(d, { env });
    open.push(m);
    const call = (action: string, extra: object = {}) => m.call("manage_teammate", { action, name: "@maple", ...extra });
    const good = async (action: string, extra: object = {}) => {
      const r = await call(action, extra);
      expect(r.isError, r.text).toBe(false);
      return JSON.parse(r.text);
    };

    expect(await good("instructions")).toMatchObject({
      teammate: { id, handle: "maple" }, onBoard: "red",
      everywhere: { revision: 0, text: "" }, board: { revision: 0, text: "" }, chat_page: { revision: 0, text: "" },
    });

    // What is missing or wrong saves nothing.
    for (const bad of [{ place: "chat_page", text: "x" }, { revision: 0, text: "x" }, { place: "all", revision: 0, text: "x" }, { place: "board", revision: 0 }]) {
      expect((await call("write_instructions", bad)).isError).toBe(true);
    }
    expect((await call("write_instructions", { name: "nobody", place: "board", revision: 0, text: "x" })).isError).toBe(true);

    // The user wrote a line themselves meanwhile: the AI hears of it instead of writing over it.
    expect((await phone(d, "POST", `${p}/bot-homes/${id}/edit`, { page: "soul", revision: 0, text: "Use plain words." })).status).toBe(200);
    const stale = await call("write_instructions", { place: "everywhere", revision: 0, text: "Answer in one line." });
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain("Read them again");
    const both = await good("write_instructions", { place: "everywhere", revision: 1, text: "Use plain words.\nAnswer in one line." });
    expect(both).toMatchObject({ before: { revision: 1, text: "Use plain words." }, everywhere: { revision: 2, text: "Use plain words.\nAnswer in one line." } });

    // The history says who, for the AI and on the user's page; the user's own change has no name.
    const { history } = await good("instructions", { place: "everywhere" });
    expect(history[0].by).toContain(ticket);
    expect(history[1].by).toBeUndefined();
    const page = (await phone(d, "POST", `${p}/bot-homes/${id}/history`, { page: "soul" })).data.changes;
    expect(page[0]).toMatchObject({ kind: "edit", by: history[0].by });

    expect((await good("undo_instructions", { place: "everywhere", revision: 2 })).everywhere).toEqual({ revision: 3, text: "Use plain words." });
    expect((await good("instructions", { place: "everywhere" })).history[0]).toMatchObject({ kind: "undo", by: history[0].by });

    // The Chat page's lines are a place of their own: where the user sees and undoes them, and no ticket gets them.
    // Whether it may decide on tickets' questions only the user says, in the chat itself.
    const grant = await call("write_instructions", { place: "chat_page", revision: 0, text: "- Decide for the user on the questions of tickets you hand out." });
    expect(grant.isError).toBe(true);
    expect(grant.text).toContain("Only the user can let a teammate decide");
    await good("write_instructions", { place: "chat_page", revision: 0, text: "Website work goes to Pip." });
    expect(readFileSync(join(d.home, "bots-v1/active", id, "soul.json"), "utf8")).not.toContain("Website");
    expect(existsSync(join(d.home, "bots-v1/active", id, "boards/red/soul.json"))).toBe(false);
    expect((await asUser(d.url, "PATCH", "/api/chat-page", { on: true, home: "red" })).status).toBe(200);
    expect((await asUser(d.url, "GET", `/api/chat-page/chats/${id}/rules`)).data).toMatchObject({ revision: 1, text: "Website work goes to Pip.", undo: 1 });

    // A saved key reads as stars: saving those back is refused, and so is a look at the key through a refusal.
    const key = "maple-key-0123456789abcdef";
    const saved = "2026-11-01T08:00:00.000Z";
    const pass = { id: "k1", kind: "key", name: "Maple", claudeName: null, envName: "MAPLE_KEY", board: "red", secret: key, status: "connected", error: null, createdAt: saved, savedAt: saved };
    writeFileSync(join(d.home, "automation-passes.json"), JSON.stringify({ version: 1, passes: [pass] }), { mode: 0o600 });
    expect((await phone(d, "POST", `${p}/bot-homes/${id}/edit`, { page: "soul", revision: 3, text: `Use ${key}.` })).status).toBe(200);
    const seen = await until(async () => {
      const t = (await good("instructions", { place: "everywhere" })).everywhere.text;
      return t.includes("***") ? t : null;
    }, 10_000, "the key hidden");
    const starred = await call("write_instructions", { place: "everywhere", revision: 4, text: `${seen}\nBe brief.` });
    expect(starred.isError).toBe(true);
    const guess = await call("write_instructions", { place: "everywhere", revision: 99, text: "x" });
    expect(starred.text + guess.text).not.toContain(key);
    expect(JSON.parse(readFileSync(join(d.home, "bots-v1/active", id, "soul.json"), "utf8")).text).toBe(`Use ${key}.`);

    // The user's own AI outside the board is named as one too.
    const outside = await startMcp(d);
    open.push(outside);
    expect((await outside.call("manage_teammate", { action: "undo_instructions", name: id, place: "everywhere", revision: 4 })).isError).toBe(false);
    expect((await good("instructions", { place: "everywhere" })).history[0].by).toContain("outside the board");

    // One board only, and nobody else's instructions moved.
    await good("write_instructions", { place: "board", revision: 0, text: "Red paint only." });
    expect(JSON.parse(readFileSync(join(d.home, "bots-v1/active", id, "boards/red/soul.json"), "utf8")).text).toBe("Red paint only.");
    expect(JSON.parse((await m.call("manage_teammate", { action: "instructions", name: pip })).text)).toMatchObject({ everywhere: { text: "" }, board: { text: "" }, chat_page: { text: "" } });

    // The ticket's own history has the changes, and not the looks.
    for (const action of ["list", "gallery", "settings", "now"]) {
      const looked = await m.call("manage_teammate", { action, name: id });
      expect(looked.isError, looked.text).toBe(false);
    }
    expect((await m.call("manage_teammate", { action: "avatar", name: id, animal: "owl" })).isError).toBe(false);
    const notes = (await d.api("GET", `${p}/tickets/${ticket}/comments`)).data;
    const words = JSON.stringify(notes);
    expect(words).toContain("Changed the instructions of the teammate @maple (chat_page)");
    expect(words).toContain("Took back a change of the instructions of the teammate @maple (everywhere)");
    expect(words).toContain(`Changed a teammate (avatar ${id})`);
    expect(words).not.toMatch(/Changed a teammate \((list|gallery|settings|now|instructions) /);
    expect(notes.map((n: any) => n.text ?? n.body ?? "").filter((t: string) => /^\s*(\(|\.|$)/.test(t))).toEqual([]);

    // A caller that only claims to be a chat can't.
    const fake = await startMcp(d, { env: { CKANBAN_QUICK_CHAT: `red/home${id}` } });
    open.push(fake);
    expect((await fake.call("manage_teammate", { action: "write_instructions", name: id, place: "board", revision: 1, text: "Mine." })).isError).toBe(true);
  } finally {
    await Promise.all(open.map((m) => m.close()));
    await d.stop();
  }
}, 60_000);
