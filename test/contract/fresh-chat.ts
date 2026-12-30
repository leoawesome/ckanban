// Set-up shared by chatpage-fresh.test.ts and chatpage-fresh-waits.test.ts: a Chat page whose chat is started afresh
// (/clear). Imports nothing from src/ (see daemon.ts).
import { expect } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId } from "./huddle-bots";
import { type Kit, start } from "./others-chat";
import { asUser } from "./user-browser";

export const chat = `/api/chat-page/chats/${defaultId}`;
export type Plan = { match: string; text?: string; calls?: { method: string; path: string; body?: unknown; waitFile?: string }[] };

export async function freshKit(name: string, before?: Parameters<typeof start>[1], env: Record<string, string> = {}) {
  const k: Kit = await start(name, before, { FAKE_ENV_KEYS: "CKANBAN_TEAM_TOKEN,CKANBAN_QUICK_CHAT", ...env });
  const user = (m: string, p: string, b?: unknown) => asUser(k.d.url, m, p, b);
  const view = async () => (await user("GET", chat)).data;
  const f = join(k.d.home, `profiles/one/chats/home${defaultId}.json`);
  let gates = 0;
  return {
    k, user, view, file: () => JSON.parse(readFileSync(f, "utf8")), save: (more: object) => writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), ...more })),
    /** The runs of this chat, each with what it was given (`prompt`) and its session (`args`). */
    runs: (): any[] => (existsSync(k.d.env.FAKE_ARGS_FILE!) ? readJsonl(k.d.env.FAKE_ARGS_FILE!) : []).filter((x: any) => !x.side && x.env?.CKANBAN_QUICK_CHAT),
    plans: (...l: Plan[]) => { writeFileSync(`${k.plan}.new`, JSON.stringify(l)); renameSync(`${k.plan}.new`, k.plan); },
    gate: () => { const file = join(k.d.home, `gate${++gates}`); return { calls: [{ method: "GET", path: "/api/profiles", waitFile: file }], open: () => writeFileSync(file, "") }; },
    async send(text: string) { const r = await user("POST", `${chat}/messages`, { text, typed: true }); expect(r.status, r.text).toBe(202); return r.data; },
    async fresh() { const r = await user("POST", `${chat}/fresh`, {}); expect(r.status, r.text).toBe(200); return r.data; },
    undo: (id: string) => user("POST", `${chat}/fresh/undo`, { id }),
    /** The chat from top to bottom, in short. */
    async says(): Promise<string[]> {
      return (await view()).entries.filter((e: any) => e.kind !== "news").map((e: any) => {
        const text = e.kind === "fresh" ? "" : `: ${(e.text ?? "").replace(/^Work complete\.\n/, "").replace(/\nCKANBAN_RESULT[^]*$/, "")}`;
        return `${e.kind}${e.queued ? " waits" : ""}${e.incomplete ? " cut" : text}`;
      });
    },
    idle: (what = "a quiet chat") => until(async () => { const v = await view(); return !v.chat.running && !v.trips.length && !v.entries.some((e: any) => e.queued) && !JSON.parse(readFileSync(f, "utf8")).homePending && v; }, 40_000, what),
  };
}
export type Fresh = Awaited<ReturnType<typeof freshKit>>;
