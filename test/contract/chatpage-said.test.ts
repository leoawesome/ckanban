/** The short messages of a reply on the Chat page: kept with it in their place among its steps, the answer not among them (contracts/api.md, `said`). */
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { defaultId } from "./huddle-bots";
import { start } from "./others-chat";
import { asUser } from "./user-browser";

test("a reply keeps its short messages, and one without any is saved as before", async () => {
  const k = await start("said", undefined, { FAKE_TRANSCRIPT: "" });
  try {
    const chat = `/api/chat-page/chats/${defaultId}`;
    const read = (path: string, say?: string) => ({ name: "Read", input: { file_path: path }, say });
    writeFileSync(k.plan, JSON.stringify([
      { match: "Check the oven", results: true, tools: [read("/shop/oven.txt", "I look at the oven."), read("/shop/log.txt"), read("/shop/key.txt", "Now the key.")], text: "The oven works." },
      { match: "Check the door", results: true, tools: [read("/shop/door.txt")], text: "The door is shut." },
    ]));
    const reply = async (text: string, n: number) => {
      expect((await asUser(k.d.url, "POST", `${chat}/messages`, { text, typed: true })).status).toBe(202);
      return until(async () => {
        const v = (await asUser(k.d.url, "GET", chat)).data;
        const l = v.entries.filter((e: any) => e.kind === "reply");
        return !v.chat.running && l.length === n ? l[n - 1] : null;
      }, 20_000, text);
    };
    const first = await reply("Check the oven", 1);
    expect(first.steps).toHaveLength(3);
    expect(first.said).toEqual([{ at: 0, text: "I look at the oven." }, { at: 2, text: "Now the key." }]);
    expect(first.text).toContain("The oven works.");
    const file = JSON.parse(readFileSync(join(k.d.home, `profiles/one/chats/home${defaultId}.turns/1.json`), "utf8"));
    expect(file.said).toEqual(first.said);
    const second = await reply("Check the door", 2);
    expect(second.steps).toHaveLength(1);
    expect("said" in second).toBe(false);
  } finally { await k.stop(); }
}, 60_000);
