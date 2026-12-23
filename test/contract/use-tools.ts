// Run by a fake AI's shell in ai-rights.test.ts: starts the board's MCP server the way the run's own AI does (same
// environment, so the same identity and live pass) and calls its tools in turn.
// `bun use-tools.ts <calls.json> <out.jsonl>`: calls is [{tool, args}]; `{ticket}` stands for the run's own ticket id.
// Each answer is one line {tool, isError, text}. Imports nothing from src/.
import { appendFileSync, readFileSync } from "node:fs";
import type { Daemon } from "./daemon";
import { startMcp } from "./mcp";

const [callsFile, out] = process.argv.slice(2);
const own = (process.env.CKANBAN_TICKET ?? "").split("/")[1] ?? "";
const calls: { tool: string; args?: Record<string, unknown> }[] = JSON.parse(readFileSync(callsFile, "utf8").replaceAll("{ticket}", own));
const m = await startMcp({ env: process.env, project: process.cwd() } as unknown as Daemon);
for (const c of calls) {
  const r = await m.call(c.tool, c.args).catch((e) => ({ text: String(e), isError: true }));
  appendFileSync(out, JSON.stringify({ tool: c.tool, isError: r.isError, text: r.text }) + "\n");
}
await m.close();
