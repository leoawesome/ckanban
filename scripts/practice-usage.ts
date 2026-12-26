/**
 * Sample use of Claude's 5-hour limit ("What used the 5 hours"): the transcripts of some sessions, `plan-windows.json`
 * with the 5-hour windows they fall in, and a stand-in for Anthropic's usage answer. The board works out each session's
 * cost from the transcripts itself. For the practice board's scene `usage` and test/contract/plan-sessions.test.ts.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** `ended`: hours since it ended (negative: it goes on that much longer). `used`: dollars by session id. */
export interface SampleWindow { ended: number; percent: number; used: Record<string, number> }

/** A session id from a short name (its first 6 letters). */
export const sessionId = (key: string): string => `00000000-0000-4000-9000-${Buffer.from(key.slice(0, 6).padEnd(6, "0")).toString("hex")}`;

/** Oldest window first. Returns when the last one resets. */
export function sampleUse(home: string, claudeDir: string, windows: SampleWindow[], now = Date.now()): string {
  const dir = join(claudeDir, "projects", "-sample-use");
  mkdirSync(dir, { recursive: true });
  const lines = new Map<string, string[]>();
  let n = 0;
  const fiveHour = windows.map((w) => {
    const end = Math.round((now - w.ended * HOUR) / 60_000) * 60_000;
    const start = end - 5 * HOUR;
    const until = Math.min(end, now);
    for (const [session, usd] of Object.entries(w.used)) {
      const id = `sample-${++n}`;
      // 50,000 output tokens of Opus 5.5 cost a dollar.
      const line = {
        type: "assistant", sessionId: session, uuid: id, requestId: id, timestamp: iso(start + (until - start) / 2),
        message: { id, role: "assistant", model: "claude-opus-5-5", content: [], usage: { input_tokens: 0, output_tokens: Math.round(usd * 50_000) } },
      };
      lines.set(session, [...(lines.get(session) ?? []), JSON.stringify(line)]);
    }
    const all = Object.values(w.used).reduce((a, b) => a + b, 0);
    return { start: iso(start), end: iso(end), resetsAt: iso(end), utilization: w.percent, seenAt: iso(until - 60_000), machineUsd: all, seenMachineUsd: all, sessions: w.used };
  });
  for (const [session, l] of lines) writeFileSync(join(dir, `${session}.jsonl`), l.join("\n") + "\n");
  writeFileSync(join(home, "plan-windows.json"), JSON.stringify({ version: 1, plans: { claude: { fiveHour, week: [] } } }));
  return fiveHour.at(-1)!.resetsAt;
}

/** A sign-in that is only good for the stand-in, and the stand-in itself. Its address goes into CKANBAN_USAGE_URL. */
export function usageAnswer(answer: () => { percent: number; resetsAt: string }) {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => {
      const { percent, resetsAt } = answer();
      return Response.json({ five_hour: { utilization: percent, resets_at: resetsAt }, seven_day: { utilization: 38, resets_at: iso(Date.now() + 70 * HOUR) } });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/api/oauth/usage`,
    stop: () => server.stop(true),
    signIn: (claudeDir: string) => writeFileSync(join(claudeDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "sample", expiresAt: Date.now() + 24 * HOUR } })),
  };
}

/** A quick chat's saved file. */
export function sampleChat(home: string, board: string, id: string, title: string, session: string): void {
  const dir = join(home, "profiles", board, "chats");
  mkdirSync(dir, { recursive: true });
  const at = iso(Date.now() - HOUR);
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({
    id, sessionId: session, title, titleState: "done", firstMessage: title, createdAt: at, updatedAt: at, started: true, ticketId: null, error: null, ai: "claude", provider: "claude",
  }, null, 2) + "\n");
}
