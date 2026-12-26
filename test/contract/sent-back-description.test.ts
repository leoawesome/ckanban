// Outside-in contract: a ticket whose description changed after its AI got it is sent back with the new text, once
// (`descriptionSent` in ticket.md). Unchanged, the prompt says nothing about it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Daemon } from "./daemon";
import { parseTicketFile, readJsonl } from "./files";
import { defaultId, startAgentDaemon } from "./huddle-bots";
import { settled } from "./runs";

let d: Daemon;
const SLUG = "sentback";
const P = `/api/profiles/${SLUG}`;
const NEWS = "The description changed since you last got it.";

beforeAll(async () => {
  d = await startAgentDaemon({ env: { FAKE_TRANSCRIPT: "1" } });
  expect((await d.api("POST", "/api/profiles", { name: "Sentback", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

test("a changed description goes along once when the ticket is sent back", async () => {
  const t = (await d.api("POST", `${P}/tickets`, { teammate: defaultId, title: "Sent back", body: "Look at the old site.", mode: "auto", status: "ready" })).data;
  const T = `${P}/tickets/${t.id}`;
  const meta = () => parseTicketFile(readFileSync(join(d.home, "profiles", SLUG, "tickets", t.id, "ticket.md"), "utf8")).meta;
  const last = () => (readJsonl(d.env.FAKE_ARGS_FILE) as any[]).filter((l) => typeof l.prompt === "string" && l.prompt.includes("Sent back")).at(-1).prompt as string;
  let runs = 1;
  await settled(d, SLUG, t.id, (x) => x.runCount === runs);
  expect(last()).toContain("Look at the old site.");
  const mark = meta().descriptionSent;
  expect(mark).toStartWith(`${meta().sessionId}|`);

  const sendBack = async () => {
    runs++;
    expect((await d.api("PATCH", T, { status: "ready" })).status).toBe(200);
    await settled(d, SLUG, t.id, (x) => x.runCount === runs);
    const prompt = last();
    expect(prompt).toContain("was sent back to you");
    return prompt;
  };
  expect(await sendBack()).not.toContain(NEWS);
  expect(meta().descriptionSent).toBe(mark);

  expect((await d.api("PATCH", T, { body: "Look at the new site instead." })).status).toBe(200);
  const told = await sendBack();
  expect(told).toContain(NEWS);
  expect(told.split("Look at the new site instead.").length).toBe(2);
  expect(meta().descriptionSent).not.toBe(mark);
  expect(await sendBack()).not.toContain(NEWS);
}, 120_000);
