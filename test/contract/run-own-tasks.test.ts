// Outside-in contract: a card a plain ticket's own run makes as part of itself (create_ticket partOfThisTicket, i.e.
// partOf its own ticket from its run) is always that ticket's task: the ticket becomes a main ticket and the card a
// tool ticket under it, off the board. Cards made that way before this rule are turned into tasks once at start-up;
// cards filed by hand, done cards and cards with no "Created by the run of" note stay as they are. See contracts/api.md
// ("Ticket cards, family, plans and work").
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { defaultId, startRoomDaemon } from "./huddle-bots";
import { parseTicketFile, readJsonl } from "./files";
import { Scripts, scriptDir, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "own";
const P = `/api/profiles/${SLUG}`;
const at = new Date(Date.now() - 3_600_000).toISOString();

/** Old cards written before the start, as boards hold them from before the rule. */
const OLD = {
  parent: "t_20261201_par1",
  made: "t_20261201_mad1",
  hand: "t_20261201_han1",
  finished: "t_20261201_fin1",
  noNote: "t_20261201_non1",
  parked: "t_20261201_prk1",
  mainParent: "t_20261201_mpa1",
  underMain: "t_20261201_umn1",
};

function ticketMd(id: string, title: string, fields: Record<string, string>) {
  const lines = [`id: ${id}`, `title: ${title}`, `mode: auto`, `order: 1`, `createdAt: ${at}`, `updatedAt: ${at}`];
  for (const [k, v] of Object.entries(fields)) lines.push(`${k}: ${v}`);
  return `---\n${lines.join("\n")}\n---\n${title} body.\n`;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-own-"));
  s = new Scripts(scriptDir(root));
  d = await startRoomDaemon({
    env: { FAKE_SCRIPT_DIR: s.dir },
    before: ({ home, project }) => {
      const dir = join(home, "profiles", SLUG);
      mkdirSync(join(dir, "tickets"), { recursive: true });
      writeFileSync(join(dir, "profile.json"), `${JSON.stringify({ name: "Own", slug: SLUG, path: project, baseBranch: "", model: null, createdAt: at }, null, 2)}\n`);
      const write = (id: string, title: string, fields: Record<string, string>, notes: string[] = []) => {
        mkdirSync(join(dir, "tickets", id), { recursive: true });
        writeFileSync(join(dir, "tickets", id, "ticket.md"), ticketMd(id, title, fields));
        const c = notes.map((text, i) => JSON.stringify({ id: `c${i}${id.slice(-4)}`, author: "ai", text, at }) + "\n").join("");
        if (c) writeFileSync(join(dir, "tickets", id, "comments.jsonl"), c);
      };
      const byRun = `Created by the run of ${OLD.parent} ("Weekly posts").`;
      write(OLD.parent, "Weekly posts", { status: "review", scheduleId: "sch00one" });
      write(OLD.made, "Post one", { status: "review", partOf: OLD.parent, partOfVia: "chat", showOnBoard: "false" }, [byRun]);
      write(OLD.hand, "Filed by hand", { status: "review", partOf: OLD.parent, showOnBoard: "false" });
      write(OLD.finished, "Post done", { status: "done", partOf: OLD.parent, partOfVia: "chat" }, [byRun]);
      write(OLD.noNote, "Planning chat card", { status: "review", partOf: OLD.parent, partOfVia: "chat" });
      write(OLD.parked, "Parked idea", { status: "backlog", partOf: OLD.parent, partOfVia: "chat" }, [byRun]);
      // A card under a ticket that is a main ticket already: its own business, left alone.
      write(OLD.mainParent, "A feature", { status: "review", main: "true" });
      write(OLD.underMain, "Card under a feature", { status: "review", partOf: OLD.mainParent, partOfVia: "chat" }, [`Created by the run of ${OLD.mainParent} ("A feature").`]);
    },
  });
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const dir = (id: string) => join(d.home, "profiles", SLUG, "tickets", id);
const meta = (id: string) => parseTicketFile(readFileSync(join(dir(id), "ticket.md"), "utf8")).meta;
const notes = (id: string) => readJsonl(join(dir(id), "comments.jsonl")).map((c) => c.text as string);

describe("a plain ticket's run makes a card part of itself", () => {
  test("the card is its task (off the board, in the Tasks list) and the ticket becomes a main ticket", async () => {
    const gate = s.gate("weekly");
    const sched = (await d.api("POST", `${P}/schedules`, {
      teammate: defaultId, name: "Weekly", title: "Weekly run", cron: "0 3 1 1 *", mode: "auto",
      body: `Make the week's posts. ${s.set("weekly", [{
        calls: [{ method: "POST", path: `${P}/tickets`, body: { title: "Post A", body: "Write post A.", partOf: "{ticket}" } }],
        waitFile: gate.file,
        summary: "Made the posts.",
      }])}`,
    })).data;
    const fired = await d.api("POST", `${P}/schedules/${sched.id}/run`, {});
    expect(fired.data.entry.kind).toBe("fired");
    const id = fired.data.entry.ticketId as string;
    // Made the way a schedule makes it: a plain ticket.
    expect(meta(id).main).toBeFalsy();
    const out = await until(() => (s.out("weekly").length ? s.out("weekly") : null), 30_000, "the run's create call");
    expect(out[0].status).toBe(201);
    const task = out[0].data;
    expect(task).toMatchObject({ tool: true, parentId: id });
    expect(task.partOf ?? null).toBeNull();
    expect(task.showOnBoard ?? null).toBeNull();
    expect(meta(id).main).toBe(true);
    expect(notes(id).some((n) => n.startsWith("Became a main ticket"))).toBe(true);
    expect(meta(task.id)).toMatchObject({ tool: true, parentId: id });
    // Its Tasks list holds it.
    const fam = await d.api("GET", `${P}/tickets/${id}/family`);
    expect(fam.status).toBe(200);
    expect(fam.text).toContain(task.id);
    // A tool ticket never gets a card while it waits, runs or ends (the board's onBoard: tool and no showOnBoard).
    await until(async () => {
      const v = await view(d, SLUG, task.id);
      expect(v.tool).toBe(true);
      expect(v.showOnBoard ?? null).toBeNull();
      return v.status === "review" || v.status === "done" ? v : null;
    }, 30_000, "the task to run and end");
    gate.release();
  }, 60_000);

  test("a card the run files under another feature stays a plain card of that feature", async () => {
    const other = (await d.api("POST", `${P}/tickets`, { title: "Some feature" })).data;
    // An open feature: its top and two members.
    for (const t of ["Member one", "Member two"]) await d.api("POST", `${P}/tickets`, { title: t, partOf: other.id });
    const gate = s.gate("elsewhere");
    const sched = (await d.api("POST", `${P}/schedules`, {
      teammate: defaultId, name: "Elsewhere", title: "Elsewhere run", cron: "0 3 1 1 *", mode: "auto",
      body: `Go. ${s.set("elsewhere", [{
        calls: [{ method: "POST", path: `${P}/tickets`, body: { title: "Filed under a feature", partOf: other.id } }],
        waitFile: gate.file,
      }])}`,
    })).data;
    const id = (await d.api("POST", `${P}/schedules/${sched.id}/run`, {})).data.entry.ticketId as string;
    const out = await until(() => (s.out("elsewhere").length ? s.out("elsewhere") : null), 30_000, "the run's create call");
    expect(out[0].status).toBe(201);
    expect(out[0].data.tool ?? false).toBe(false);
    expect(out[0].data.partOf).toBe(other.id);
    expect(meta(id).main).toBeFalsy();
    gate.release();
  }, 60_000);
});

describe("cards made that way before the rule", () => {
  test("an unfinished one becomes a task at start-up; hand-filed, done, parked and unproven cards stay", async () => {
    const m = await until(() => (meta(OLD.made).tool ? meta(OLD.made) : null), 30_000, "the old card to become a task");
    expect(m).toMatchObject({ tool: true, parentId: OLD.parent, status: "review" });
    expect(m.partOf ?? null).toBeNull();
    expect(m.partOfVia ?? null).toBeNull();
    expect(m.showOnBoard ?? null).toBeNull();
    expect(notes(OLD.made).some((n) => n.startsWith(`Now a task of ${OLD.parent}`))).toBe(true);
    expect(meta(OLD.parent).main).toBe(true);
    expect(meta(OLD.underMain)).toMatchObject({ partOf: OLD.mainParent, partOfVia: "chat" });
    expect(meta(OLD.underMain).tool ?? false).toBe(false);
    for (const id of [OLD.hand, OLD.finished, OLD.noNote, OLD.parked]) {
      const t = meta(id);
      expect(t.tool ?? false).toBe(false);
      expect(t.partOf).toBe(OLD.parent);
      expect(t.parentId ?? null).toBeNull();
    }
    expect(meta(OLD.hand).showOnBoard).toBe(false);
    expect(meta(OLD.finished).status).toBe("done");
  }, 40_000);
});
