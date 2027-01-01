/** A teammate's chat on the Chat page with a stand-in AI, for the tests of what its tools do there. */
import { expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, startRoomDaemon } from "./huddle-bots";
import { startMcp } from "./mcp";
import { asUser } from "./user-browser";

export const chat = `/api/chat-page/chats/${defaultId}`;
export const all = "/api/chat-page/questions";

interface ToolAnswer { text: string; isError?: boolean }

/** One board and a stand-in AI whose replies wait while `hold` is on. */
export async function startChatRoom(seed?: (home: string) => void, stubs?: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "ck-contract-questions-"));
  const gate = join(dir, "gate"), calls = join(dir, "calls.json");
  writeFileSync(gate, "");
  writeFileSync(calls, JSON.stringify([{ method: "GET", path: "/api/profiles", waitFile: gate }]));
  const d: Daemon = await startRoomDaemon({
    fakeMode: "call",
    stubs,
    env: { CKANBAN_TICK_MS: "200", FAKE_ENV_KEYS: "CKANBAN_TEAM_TOKEN,CKANBAN_QUICK_CHAT", FAKE_CALLS_FILE: calls, FAKE_CALL_OUT: join(dir, "out.jsonl") },
    before(dirs) {
      mkdirSync(join(dirs.home, "profiles/one"), { recursive: true });
      writeFileSync(join(dirs.home, "profiles/one/profile.json"), JSON.stringify({ name: "ONE", slug: "one", path: dirs.project, baseBranch: "main", createdAt: "2026-09-01T08:00:00.000Z" }));
      mkdirSync(join(dirs.home, "chat-page"));
      writeFileSync(join(dirs.home, "chat-page/settings.json"), JSON.stringify({ on: true, home: "one" }));
      seed?.(dirs.home);
    },
  });
  const user = (method: string, path: string, body?: unknown) => asUser(d.url, method as "GET", path, body as object);
  const file = () => JSON.parse(readFileSync(join(d.home, `profiles/one/chats/home${defaultId}.json`), "utf8"));
  const prompts = () => readJsonl(d.env.FAKE_ARGS_FILE).filter((x: any) => !x.side && x.env?.CKANBAN_QUICK_CHAT) as any[];
  const p = {
    d, user, file, prompts,
    hold: () => existsSync(gate) && unlinkSync(gate),
    go: () => writeFileSync(gate, ""),
    list: async () => (await user("GET", all)).data.questions as any[],
    async send(text: string) {
      const r = await user("POST", `${chat}/messages`, { text, typed: true });
      expect(r.status, r.text).toBe(202);
    },
    turn: (n: number) => until(() => prompts()[n - 1], 15_000, `turn ${n}`),
    idle: (n: number) => until(async () => {
      const c = file();
      return (c.homeTurns ?? 0) >= n && !c.homePending && !c.homeQueue && !(await user("GET", chat)).data.chat.running ? c : null;
    }, 30_000, `${n} replies`),
    /** `use` with the tools of the reply to `text`, which is turn `n`. */
    async reply(n: number, text: string, use: (tool: (a: object) => Promise<ToolAnswer>, turn: any, any: (name: string, a: object) => Promise<ToolAnswer>) => Promise<void>) {
      p.hold();
      await p.send(text);
      const turn = await p.turn(n);
      const mcp = await startMcp(d, { env: turn.env });
      try {
        const call = (name: string, a: object) => mcp.call(name, a as Record<string, unknown>) as Promise<ToolAnswer>;
        await use((a) => call("chat_questions", a), turn, call);
      } finally {
        await mcp.close();
        p.go();
      }
      await p.idle(n);
    },
    said: async () => ((await user("GET", chat)).data.entries as any[]).filter((e) => e.kind === "user"),
  };
  return p;
}
