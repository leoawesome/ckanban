// Set-up shared by chatpage-others.test.ts and chatpage-others-moves.test.ts: a board where the Chat page is on from the
// start, with tickets no chat handed out. Imports nothing from src/ (see daemon.ts).
import { expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, startRoomDaemon } from "./huddle-bots";
import { Scripts, type Step, scriptDir, settled } from "./runs";
import { asUser } from "./user-browser";

export type Call = { method: string; path: string; body?: unknown };
export const at = "2026-12-01T08:00:00.000Z";
export const T = (board: string) => `/api/profiles/${board}/tickets`;
export const done: Step = { status: "done", summary: "Read it.", text: "Read it.", tryIt: "Open the page" };
export const blocked: Step = { status: "blocked", summary: "No key.", text: "The oven key is missing." };
export const form = (question: string): Step => ({ status: "questions", summary: "Asked.", text: "One question.", tools: [{ id: `tu_${question.replaceAll(/\W/g, "")}`, name: "mcp__ckanban__ask_questions", input: { questions: [{ question, options: [{ label: "Red" }, { label: "Blue" }] }] } }] });
/** Longer than a state must hold (5 s) and the tick (1 s). */
export const quiet = () => Bun.sleep(7_500);

export interface Kit {
  d: Daemon; s: Scripts; stop(): Promise<void>;
  make(board: string, title: string, steps: Step[], more?: object): Promise<string>;
  /** What the stand-in teammate does: a JSON list, read at each turn. */
  plan: string;
  /** The user's message in a teammate's chat, whose reply makes `calls` and ends with `reply`; resolves with their answers. */
  say(text: string, calls?: Call[], bot?: string, reply?: string): Promise<{ status: number; data: any }[]>;
  /** The news lines of a chat, as `[what, title, text]`. */
  news(id?: string, bot?: string, home?: string): string[][];
  told(n: number, id: string, bot?: string, home?: string): Promise<unknown>;
  /** The saved list of what the board told of these tickets. */
  others(): any;
}

/** A ticket's files: `extra` are more lines of its head. */
export function seed(home: string, board: string, id: string, title: string, extra: string, body = "") {
  const dir = join(home, "profiles", board, "tickets", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ticket.md"), `---\nid: ${id}\ntitle: ${title}\nmode: auto\norder: 1\ncreatedAt: ${at}\nupdatedAt: ${at}\n${extra}---\n${body}\n`);
}

export async function start(name: string, before: (home: string, s: Scripts) => void = () => {}, env: Record<string, string> = {}): Promise<Kit> {
  const root = mkdtempSync(join(tmpdir(), `ck-contract-${name}-`));
  const s = new Scripts(scriptDir(root));
  const [plan, out] = [join(root, "plan.json"), join(root, "out.jsonl")];
  const d = await startRoomDaemon({
    // A wake would come at once.
    env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", FAKE_PLAN_FILE: plan, FAKE_CALL_OUT: out, CKANBAN_TICK_MS: "200", CKANBAN_CHAT_WAKE_MS: "500", ...env },
    before({ home, project }) {
      for (const [i, slug] of ["one", "two"].entries()) {
        const path = join(project, slug);
        mkdirSync(path, { recursive: true });
        mkdirSync(join(home, "profiles", slug), { recursive: true });
        writeFileSync(join(home, "profiles", slug, "profile.json"), JSON.stringify({ name: slug.toUpperCase(), slug, path, workspace: "folder", createdAt: `2026-09-0${i + 1}T08:00:00.000Z` }));
      }
      mkdirSync(join(home, "chat-page"));
      writeFileSync(join(home, "chat-page/settings.json"), JSON.stringify({ on: true, home: "one" }));
      before(home, s);
    },
  });
  const calls = () => (existsSync(out) ? readJsonl(out) : []) as any[];
  const lines = (bot: string, home: string): any[] => {
    const dir = join(d.home, "chat-page", home, bot);
    return existsSync(dir) ? readdirSync(dir).sort().flatMap((f) => readJsonl(join(dir, f))) : [];
  };
  const news = (id?: string, bot = defaultId, home = "one") => lines(bot, home).filter((l) => l.what !== "handed" && (!id || l.ticketId === id)).map((l) => [l.what, l.title, l.text]);
  return {
    d, s, news, plan,
    async stop() { await d.stop(); rmSync(root, { recursive: true, force: true }); },
    async make(board, title, steps, more = {}) {
      const r = await d.api("POST", T(board), { title, body: s.set(title.toLowerCase().replaceAll(/[ \/]/g, "-"), steps), status: "ready", mode: "auto", ...more });
      expect(r.status, r.text).toBe(201);
      return r.data.id;
    },
    async say(text, list = [], bot = defaultId, reply) {
      const before = calls().length;
      writeFileSync(plan, JSON.stringify([{ match: text, calls: list, text: reply }]));
      const r = await asUser(d.url, "POST", `/api/chat-page/chats/${bot}/messages`, { text, typed: true });
      expect(r.status, r.text).toBe(202);
      await until(async () => {
        const v = (await asUser(d.url, "GET", `/api/chat-page/chats/${bot}`)).data;
        return !v.chat.running && v.entries.findLast((e: any) => e.kind === "user")?.text === text && v.entries.some((e: any) => e.kind === "reply" && e.text !== null) && calls().length === before + list.length;
      }, 45_000, `the reply to ${text}`);
      return calls().slice(before).map((x) => ({ status: x.status, data: JSON.parse(x.text) }));
    },
    told: (n, id, bot, home) => until(() => news(id, bot, home).length >= n, 20_000, `${n} lines of ${id}`),
    others: () => { const f = join(d.home, "chat-page/others.json"); return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null; },
  };
}
export const asks = (k: Kit, board: string, id: string) => settled(k.d, board, id, (t) => t.session?.openQuestions === 1);
