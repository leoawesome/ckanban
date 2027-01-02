/**
 * The practice board's sample of the Chat page (`<data>/chat-page/` and the teammates' home chats on the bakery's board,
 * contracts/data-files.md): the page switched on, a long chat with the main teammate over three days, with tickets it handed
 * out on three boards, their news and a reminder, two questions saved for the user, and a second, shorter chat. The server reads them like real ones.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SampleTicket { key: string; board: string; title: string }
type Said = { ago: number; user: string | null; reply: string | null; took?: number; handed?: SampleTicket[]; saved?: string };
type News = { ago: number; what: "asks" | "ready" | "stuck" | "done" | "reminder"; ticket?: SampleTicket; text?: string; legacy?: boolean };

const MIN = 60_000;

/** A question the teammate saved in its `row`th reply. */
type Asked = { ago: number; row: number; title: string; question: string; choices: string[]; background?: string };

export function sampleChats(home: string, board: string, id: (key: string) => string, chats: { bot: string; said: Said[]; news: News[]; seenAgo: number; asked?: Asked[] }[]): void {
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const root = join(home, "chat-page");
  mkdirSync(root, { recursive: true });
  const write = (file: string, v: unknown) => writeFileSync(file, JSON.stringify(v, null, 2) + "\n");
  const handed: Record<string, { bot: string; at: string }> = {};
  const seen: Record<string, number> = {};
  for (const { bot, said, news, seenAgo } of chats) {
    const cid = `home${bot}`;
    const turns = join(home, "profiles", board, "chats", `${cid}.turns`);
    mkdirSync(turns, { recursive: true });
    const lines: { ms: number; [k: string]: unknown }[] = [];
    let n = 0;
    const line = (ms: number, what: string, t?: SampleTicket, text = "") =>
      lines.push({ uuid: `line-${bot.slice(0, 4)}-${++n}`, ms, at: iso(ms), what, board: t?.board ?? null, ticketId: t ? id(t.key) : null, title: t?.title ?? "", text, key: null });
    said.forEach((s, i) => {
      const asked = now - s.ago * MIN, done = asked + (s.took ?? 12) * 1000;
      write(join(turns, `${i + 1}.json`), { at: iso(done), user: s.user, assistant: s.reply, provider: "claude", sourceMs: asked });
      for (const t of s.handed ?? []) {
        line(done - 2000, "handed", t);
        handed[`${t.board}/${id(t.key)}`] = { bot, at: iso(done - 2000) };
      }
      if (s.saved) line(done - 1000, "saved", undefined, s.saved);
    });
    for (const x of news) {
      line(now - x.ago * MIN, x.what, x.ticket, x.text);
      if (x.what === "reminder" && !x.legacy) {
        const reminder = lines.at(-1)!;
        reminder.actionable = true;
        const path = join(root, board, bot, "reminders");
        mkdirSync(path, { recursive: true });
        write(join(path, `${reminder.uuid}.json`), { text: x.text, rev: 0 });
      }
    }
    lines.sort((a, b) => a.ms - b.ms);
    const dir = join(root, board, bot);
    mkdirSync(dir, { recursive: true });
    for (const month of new Set(lines.map((l) => String(l.at).slice(0, 7)))) {
      writeFileSync(join(dir, `${month}.jsonl`), lines.filter((l) => String(l.at).startsWith(month)).map((l) => JSON.stringify(l)).join("\n") + "\n");
    }
    const first = now - said[0].ago * MIN;
    write(join(home, "profiles", board, "chats", `${cid}.json`), {
      id: cid, botId: bot, ai: "claude", provider: "claude", title: "Home", titleState: "home", createdAt: iso(first), updatedAt: iso(now - said.at(-1)!.ago * MIN),
      firstMessage: said[0].user, started: false, homeTurns: said.length,
    });
    seen[bot] = now - seenAgo * MIN;
  }
  const open = chats.flatMap(({ bot, asked = [] }) => asked.map((q, i) => ({
    id: `q_${bot.slice(0, 8)}${String(i).padStart(2, "0")}`, home: board, bot, at: iso(now - q.ago * MIN), rev: 1, row: q.row, title: q.title, question: q.question, choices: q.choices, background: q.background ?? "",
  })));
  write(join(root, "questions.json"), { open: open.sort((a, b) => a.at.localeCompare(b.at)), closed: [] });
  write(join(root, "settings.json"), { on: true, home: board });
  writeFileSync(join(root, "handed.json"), JSON.stringify({ [board]: handed }) + "\n");
  write(join(root, "seen.json"), { [board]: seen });
}
