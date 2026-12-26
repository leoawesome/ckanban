/** One press of Try again counts once: pressed while the teammate deals with ticket news and a restart holds new work, it
 *  must not send a later question by itself (contracts/data-files.md, `homeRetryNext`). */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, startRoomDaemon } from "./huddle-bots";
import { Scripts, scriptDir } from "./runs";
import { asUser } from "./user-browser";

const chat = `/api/chat-page/chats/${defaultId}`;
const T = "/api/profiles/one/tickets";
const WOKEN = "Woken by the board";

async function stage() {
  const root = mkdtempSync(join(tmpdir(), "ck-contract-retry-"));
  const s = new Scripts(scriptDir(root));
  const plan = join(root, "plan.json"), out = join(root, "out.jsonl"), never = join(root, "never");
  const plans = (...l: any[]) => writeFileSync(plan, JSON.stringify(l));
  plans();
  const d = await startRoomDaemon({
    env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", FAKE_PLAN_FILE: plan, FAKE_CALL_OUT: out, CKANBAN_TICK_MS: "200", CKANBAN_CHAT_WAKE_MS: "2000", CKANBAN_RESTART_QUIET_MAX_MS: "500", FAKE_LIMIT_TOOL: "mcp__ckanban__create_ticket" },
    before({ home, project }) {
      const path = join(project, "one");
      mkdirSync(path, { recursive: true });
      mkdirSync(join(home, "profiles/one"), { recursive: true });
      writeFileSync(join(home, "profiles/one/profile.json"), JSON.stringify({ name: "ONE", slug: "one", path, workspace: "folder", createdAt: "2026-09-01T08:00:00.000Z" }));
      mkdirSync(join(home, "chat-page"));
      writeFileSync(join(home, "chat-page/settings.json"), JSON.stringify({ on: true, home: "one" }));
    },
  });
  const file = () => JSON.parse(readFileSync(join(d.home, `profiles/one/chats/home${defaultId}.json`), "utf8"));
  const running = async () => (await asUser(d.url, "GET", chat)).data.chat.running;
  const send = async (body: any) => { const r = await asUser(d.url, "POST", `${chat}/messages`, body); expect(r.status, r.text).toBe(202); };
  const again = () => send({ retry: file().homePending.token });
  const seen = (w: string) => readJsonl(d.env.FAKE_ARGS_FILE).filter((x: any) => !x.side && x.prompt?.startsWith(w)).length;
  const wakes = () => readJsonl(d.env.FAKE_ARGS_FILE).filter((x: any) => x.prompt?.includes(WOKEN)).length;
  const cakes = s.gate("cakes"), busy = s.gate("busy");
  const make = (title: string, f: string) => ({ method: "POST", path: T, body: { title, body: s.set(title.toLowerCase(), [{ status: "done", summary: "Baked.", text: "Baked.", waitFile: f }]), status: "ready", mode: "auto" } });
  plans({ match: "Please bake", calls: [make("Cakes", cakes.file), make("Busy", busy.file)] });
  await send({ text: "Please bake", typed: true });
  await until(async () => s.runs("cakes").length === 1 && s.runs("busy").length === 1 && !(await running()), 30_000, "both tickets");
  // A question the user stops: it keeps its Try again.
  const hang = [{ method: "GET", path: "/api/profiles", waitFile: never }];
  plans({ match: "Order one box", calls: hang }, { match: WOKEN, calls: hang, text: "NO_MESSAGE" });
  await send({ text: "Order one box", typed: true });
  await until(() => seen("Order one box") === 1, 15_000, "the question");
  await asUser(d.url, "POST", `${chat}/stop`, {});
  await until(async () => !(await running()), 15_000, "stopped");
  cakes.release();
  await until(() => wakes() === 1, 40_000, "the wake");
  // A restart that waits and now holds new work.
  expect((await d.api("POST", "/api/restart", {})).status).toBe(200);
  await Bun.sleep(1500);
  await again();
  await until(async () => !(await running()), 15_000, "the wake's end");
  await Bun.sleep(1000);
  return { d, plans, file, running, send, again, seen, wakes, busy, hang };
}

test("Try again pressed twice, then a usage limit after a tool: nothing goes out without another press", async () => {
  const p = await stage();
  try {
    p.plans();
    const over = Math.floor(Date.now() / 1000) + 25;
    writeFileSync(join(p.d.env.CLAUDE_CONFIG_DIR!, ".fake-limit"), String(over));
    await p.again();
    await until(() => p.file().accountBlock, 15_000, "the limit");
    p.busy.release();
    await p.d.exited();
    await p.d.respawn();
    const n = p.seen("Order one box");
    await Bun.sleep(Math.max(0, over * 1000 - Date.now()) + 5000);
    expect(p.seen("Order one box")).toBe(n);
  } finally { await p.d.stop(); }
}, 150_000);

test("a new message in place of the second press: a later one the user stops stays stopped", async () => {
  const p = await stage();
  try {
    p.plans();
    await p.send({ text: "What time is it", typed: true });
    await until(async () => p.file().homeTurns === 2 && !(await p.running()), 20_000, "its reply");
    p.busy.release();
    await p.d.exited();
    await p.d.respawn();
    await Bun.sleep(8000);
    p.plans({ match: "Send the list", calls: p.hang });
    await p.send({ text: "Send the list", typed: true });
    await until(() => p.seen("Send the list") === 1, 15_000, "the later message");
    await asUser(p.d.url, "POST", `${chat}/stop`, {});
    await Bun.sleep(4000);
    expect(p.seen("Send the list")).toBe(1);
  } finally { await p.d.stop(); }
}, 150_000);

test("Stop after Try again takes that press back: the question isn't asked, and keeps its Try again", async () => {
  const p = await stage();
  try {
    // The news wake it again after the restart, and it has nothing to say.
    p.plans({ match: WOKEN, text: "NO_MESSAGE" });
    expect(p.file().homeRetryNext).toBe(true);
    await asUser(p.d.url, "POST", `${chat}/stop`, {});
    p.busy.release();
    await p.d.exited();
    await p.d.respawn();
    await Bun.sleep(8000);
    expect(p.seen("Order one box")).toBe(1);
    expect(p.file().homePending.user).toBe("Order one box");
    await p.again();
    await until(() => p.seen("Order one box") === 2, 15_000, "the next press");
  } finally { await p.d.stop(); }
}, 150_000);
