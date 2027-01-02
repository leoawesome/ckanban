// Outside-in contract for "What used the 5 hours" (GET /api/plan/sessions): the board reads sample transcripts and
// `plan-windows.json` in the background and answers which tickets and chats used each 5-hour session.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sampleChat, sampleUse, sessionId as s, usageAnswer } from "../../scripts/practice-usage";
import { ticketText } from "../../scripts/speedcheck/sample-files";
import { type Daemon, until } from "./daemon";
import { startRoomDaemon } from "./huddle-bots";

const id = (key: string) => `t_20260901_${key}`;
let resetsAt = "";
const usage = usageAnswer(() => ({ percent: 40, resetsAt }));
let d: Daemon;

beforeAll(async () => {
  d = await startRoomDaemon({
    env: { CKANBAN_USAGE_URL: usage.url },
    before({ home, claudeDir, project }) {
      const board = (slug: string, name: string) => {
        const file = join(home, "profiles", slug, "profile.json");
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({ name, slug, path: project, baseBranch: "main", model: null, createdAt: "2026-09-01T08:00:00.000Z" }));
      };
      const ticket = (slug: string, key: string, title: string, fields: object) => {
        const dir = join(home, "profiles", slug, "tickets", id(key));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "ticket.md"), ticketText(id(key), title, "done", 0, "2026-12-01T08:00:00.000Z", { sessionId: s(key), ...fields }));
      };
      board("bakery", "Corner bakery");
      board("flowers", "Flower shop");
      ticket("bakery", "shop", "Online shop", { main: true });
      ticket("bakery", "list", "List the cakes", { tool: true, partOf: id("shop"), parentId: id("shop"), earlierSessions: [{ sessionId: s("early") }] });
      ticket("flowers", "rose", "Rose boxes", {});
      sampleChat(home, "bakery", "ovenchat", "Which oven setting?", s("oven"));
      resetsAt = sampleUse(home, claudeDir, [
        { ended: 170, percent: 90, used: { [s("rose")]: 9 } },
        { ended: 20, percent: 50, used: { [s("rose")]: 6, [s("term")]: 4 } },
        { ended: -2, percent: 40, used: { [s("shop")]: 1, [s("list")]: 5, [s("early")]: 4, [s("rose")]: 6, [s("oven")]: 2, [s("term")]: 2 } },
      ]);
      usage.signIn(claudeDir);
    },
  });
}, 60_000);
afterAll(async () => {
  await d?.stop();
  usage.stop();
});

const get = async (query = "") => (await d.api("GET", `/api/plan/sessions${query}`)).data;
const brief = (rows: any[]) => rows.map((r) => [r.kind, r.board, r.id, Math.round(r.percent)]);

test("the session now, the one before, pages, and what isn't kept", async () => {
  // The live view can show shares from saved windows before the first transcript scan.
  const now = await until(async () => {
    const current = await get();
    return current.ready === true && current.rest?.kinds.length ? current : null;
  }, 30_000, "the session sources to be read");
  expect(now).toMatchObject({ session: { current: true, percent: 40 }, later: null, known: true, total: 3, rest: { kinds: ["terminal"] } });
  expect(brief(now.rows)).toEqual([["ticket", "bakery", id("shop"), 20], ["ticket", "flowers", id("rose"), 12], ["chat", "bakery", "ovenchat", 4]]);
  expect(now.rows[0]).toMatchObject({ title: "Online shop", boardName: "Corner bakery", working: false });
  expect(now.rows[0].parts.map((p: any) => [p.id, Math.round(p.percent), p.own])).toEqual([[id("shop"), 2, true], [id("list"), 18, false]]);

  const page = await get("?offset=1&limit=1");
  expect([brief(page.rows), page.total]).toEqual([[["ticket", "flowers", id("rose"), 12]], 3]);

  // One step back; the one that ended over 7 days ago isn't there.
  const before = await get(`?session=${encodeURIComponent(now.earlier)}`);
  expect(before).toMatchObject({ session: { current: false, percent: 50 }, earlier: null, later: "now", rest: { percent: 20, kinds: ["terminal"] } });
  expect(brief(before.rows)).toEqual([["ticket", "flowers", id("rose"), 30]]);
  expect((await d.api("GET", "/api/plan/sessions?session=2026-01-01T00:00:00.000Z")).status).toBe(404);
  expect((await d.api("GET", "/api/plan/x")).status).toBe(404);

  // The ticket's Usage tab says the same for the session going on now.
  const own = await d.api("GET", `/api/profiles/flowers/tickets/${id("rose")}/usage`);
  expect(own.data.plans.claude.fiveHour.now).toBeCloseTo(now.rows[1].percent, 1);
}, 40_000);
