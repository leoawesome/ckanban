/** The teammate gives the user a file in its Chat page chat (`send_file`): from which folders, and who may ask (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, fixtureBot } from "./huddle-bots";
import { type Mcp, startMcp } from "./mcp";
import { type Kit, T, done, start } from "./others-chat";
import { settled } from "./runs";
import { asUser } from "./user-browser";

const chatOf = (bot: string) => `/api/chat-page/chats/${bot}`;
const PDF = Buffer.from("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const OUTSIDE = "only takes files from this chat's own folder";
let k: Kit, rex: string, never: string, pip: any, mcp: Mcp, poster: string, own: string;

const folder = (bot: string) => join(k.d.home, "profiles/one/chats", `home${bot}`, "outputs");
const ticket = (id: string, ...more: string[]) => join(k.d.home, "profiles/two/tickets", id, ...more);
const pass = (env: any) => ({ "x-ckanban-quick-chat": env.CKANBAN_QUICK_CHAT, "x-ckanban-team-pass": env.CKANBAN_TEAM_TOKEN });
const give = (path: unknown, headers: Record<string, string> = pass(pip), bot = defaultId) => k.d.api("POST", `${chatOf(bot)}/send-file`, { path }, headers);
/** A reply that works until the end of the tests: its environment. */
const held = async (bot: string, text: string, path = `${chatOf(bot)}/messages`) => {
  const args = k.d.env.FAKE_ARGS_FILE!, n = existsSync(args) ? readJsonl(args).length : 0;
  writeFileSync(k.plan, JSON.stringify([{ match: text, calls: [{ method: "GET", path: "/api/profiles", waitFile: never }] }]));
  expect((await asUser(k.d.url, "POST", path, { text })).status).toBeLessThan(300);
  const run: any = await until(() => existsSync(args) && (readJsonl(args).slice(n) as any[]).find((x) => !x.side && x.prompt?.startsWith(text)), 15_000, `the pass of ${text}`);
  return { ...run.env, prompt: run.prompt as string };
};
const refused = async (path: string, status: number, words: string) => {
  const r = await give(path);
  expect([path, r.status, r.data.error]).toEqual([path, status, expect.stringContaining(words)]);
};

beforeAll(async () => {
  k = await start("file", undefined, { FAKE_ENV_KEYS: "CKANBAN_TEAM_TOKEN,CKANBAN_QUICK_CHAT", CKANBAN_CHAT_WAKE_MS: "3600000" });
  never = join(mkdtempSync(join(tmpdir(), "ck-contract-file-")), "never");
  rex = fixtureBot(k.d, "rex", { provider: "claude" });
  poster = await k.make("two", "Autumn poster", [{ ...done, outputs: { "notes.md": "# Poster\n" } }]);
  await settled(k.d, "two", poster, (t) => t.outcome === "done");
  writeFileSync(ticket(poster, "outputs", "poster.pdf"), PDF);
  const held1 = await held(defaultId, "Give me the files");
  pip = held1;
  own = folder(defaultId);
  mcp = await startMcp(k.d, { env: { CKANBAN_QUICK_CHAT: pip.CKANBAN_QUICK_CHAT, CKANBAN_TEAM_TOKEN: pip.CKANBAN_TEAM_TOKEN } });
}, 90_000);
afterAll(async () => { await mcp?.close(); await k?.stop(); }, 30_000);

test("the teammate is told its own folder, which is there, and gets a file's link to put in its reply", async () => {
  expect(existsSync(own)).toBe(true);
  expect(pip.prompt).toContain(own);
  writeFileSync(join(own, "prices.csv"), "cake,12\n");
  const r = await mcp.call("send_file", { path: join(own, "prices.csv") });
  expect(r.text).toMatch(/^Ready: prices\.csv \(1 KB\)\. Put this line in your reply, unchanged and on a line of its own; without it the user sees nothing:\n\[prices\.csv\]\(\/api\/attachments\/[0-9a-f]{32}\.csv\)$/);
  expect(r.isError).toBe(false);
  writeFileSync(join(k.d.project, "one", "shop.png"), PNG);
  const pic = await mcp.call("send_file", { path: join(k.d.project, "one", "shop.png") });
  expect(pic.text).toMatch(/\n!\[shop\.png\]\(\/api\/attachments\/[0-9a-f]{32}\.png\)$/);
});

test("a result of any board's ticket is a copy: it still opens when the ticket is deleted", async () => {
  const r = await give(ticket(poster, "outputs", "poster.pdf"));
  expect([r.status, r.data]).toEqual([201, { name: "poster.pdf", url: expect.stringMatching(/^\/api\/attachments\/[0-9a-f]{32}\.pdf$/), bytes: PDF.length, image: false }]);
  const other = await k.make("two", "Old flyer", [done]);
  await settled(k.d, "two", other, (t) => t.outcome === "done");
  mkdirSync(ticket(other, "outputs"), { recursive: true });
  writeFileSync(ticket(other, "outputs", "flyer.pdf"), PDF);
  const flyer = await give(ticket(other, "outputs", "flyer.pdf"));
  expect(flyer.status).toBe(201);
  expect((await asUser(k.d.url, "DELETE", `${T("two")}/${other}`)).status).toBeLessThan(300);
  await until(() => !existsSync(ticket(other, "outputs", "flyer.pdf")), 10_000, "the ticket to go");
  const res = await fetch(`${k.d.url}${flyer.data.url}`);
  expect(Buffer.from(await res.arrayBuffer()).equals(PDF)).toBe(true);
  // What is left of its folder is no ticket's result.
  mkdirSync(ticket(other, "outputs"), { recursive: true });
  writeFileSync(ticket(other, "outputs", "flyer.pdf"), PDF);
  await refused(ticket(other, "outputs", "flyer.pdf"), 403, OUTSIDE);
}, 60_000);

test("every other folder is refused, also through a link or a ..; the refusal names the folder to copy to", async () => {
  mkdirSync(folder(rex), { recursive: true });
  writeFileSync(join(folder(rex), "rex.pdf"), PDF);
  writeFileSync(join(k.d.project, "two", "plan.pdf"), PDF);
  writeFileSync(join(k.d.home, "profiles/one/chats", "loose.md"), "x");
  symlinkSync(ticket(poster, "ticket.md"), join(own, "link.md"));
  symlinkSync(ticket(poster), join(own, "folder"));
  symlinkSync(folder(rex), ticket(poster, "outputs", "rex"));
  for (const p of [
    ticket(poster, "ticket.md"), ticket(poster, "outputs", "..", "ticket.md"), join(own, "link.md"), join(own, "folder", "ticket.md"),
    join(folder(rex), "rex.pdf"), ticket(poster, "outputs", "rex", "rex.pdf"), join(own, "..", "..", "loose.md"), join(k.d.home, "chat-page/settings.json"), join(k.d.project, "two", "plan.pdf"), "/etc/hosts",
  ]) await refused(p, 403, OUTSIDE);
  writeFileSync(ticket(poster, "activity.jsonl"), "{}\n");
  await refused(ticket(poster, "activity.jsonl"), 403, OUTSIDE);
  const r = await give("/etc/hosts");
  expect(r.data.error).toContain(`Copy the file into ${own} and call send_file again`);
  expect(r.data.error).not.toContain("this ticket");
});

test("hidden files, folders, unknown kinds and a path that is none are refused in the chat's words", async () => {
  writeFileSync(join(own, ".env"), "SECRET=1\n");
  mkdirSync(join(k.d.project, "one", ".keys"), { recursive: true });
  writeFileSync(join(k.d.project, "one", ".keys", "a.txt"), "x");
  writeFileSync(join(own, "model.bin"), "x");
  await refused(join(own, ".env"), 403, "Hidden files");
  await refused(join(k.d.project, "one", ".keys", "a.txt"), 403, "Hidden files");
  await refused(own, 403, OUTSIDE);
  mkdirSync(join(own, "sub"));
  await refused(join(own, "sub"), 400, "is a folder");
  await refused(join(own, "nope.pdf"), 404, "no such file");
  await refused("prices.csv", 400, "absolute path");
  await refused("", 400, "path is required");
  const odd = await give(join(own, "model.bin"));
  expect([odd.status, odd.data.error]).toEqual([415, expect.not.stringContaining("ticket")]);
});

test("only the teammate's own live reply in this chat: not another teammate's, a ticket's run, a stranger or the user's browser", async () => {
  const file = join(own, "prices.csv");
  const none = async (who: string, headers: Record<string, string>) => {
    const r = await give(file, headers);
    expect([who, r.status, r.data.error]).toEqual([who, 403, expect.stringContaining("Only the teammate's own reply in this chat")]);
  };
  await none("a stranger", {});
  await none("the chat's name without its pass", { "x-ckanban-quick-chat": pip.CKANBAN_QUICK_CHAT });
  await none("another teammate", pass(await held(rex, "Rex looks")));
  await none("the same teammate on another board", pass(await held(defaultId, "Home on two", `/api/profiles/two/bot-homes/${defaultId}/message`)));
  expect((await asUser(k.d.url, "POST", `${chatOf(defaultId)}/send-file`, { path: file })).status).toBe(403);
  const run = await k.make("two", "Peek", [{ ...done, calls: [{ method: "POST", path: `${chatOf(defaultId)}/send-file`, body: { path: file } }] }]);
  await settled(k.d, "two", run, (t) => t.outcome === "done");
  expect((readJsonl(join(k.s.dir, "peek.out.jsonl"))[0] as any).status).toBe(403);
}, 60_000);

test("with the page off a home chat is refused as before", async () => {
  expect((await asUser(k.d.url, "PATCH", "/api/chat-page", { on: false })).status).toBe(200);
  const r = await mcp.call("send_file", { path: join(own, "prices.csv") });
  expect([r.isError, r.text]).toEqual([true, expect.stringContaining("send_file works in a ticket's run and a ticket's chat")]);
  expect((await give(join(own, "prices.csv"))).status).toBe(403);
  expect((await asUser(k.d.url, "PATCH", "/api/chat-page", { on: true })).status).toBe(200);
});
