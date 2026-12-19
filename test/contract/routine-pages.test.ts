import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startLegacyDaemon } from "./legacy-team";

test("routine pages bound each board read and locate later details", async () => {
  const d = await startLegacyDaemon();
  try {
    await d.api("POST", "/api/profiles", { name: "Studio", path: d.project });
    const get = async (part: string) => (await d.api("GET", "/api/profiles/studio/" + part)).data as any;
    for (const kind of ["schedules", "loops", "jobs"]) {
      const dir = join(d.home, "profiles", "studio", kind);
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 41; i++) {
        const id = "a" + i;
        const createdAt = new Date(Date.now() + i * 60000).toISOString();
        writeFileSync(join(dir, id + ".json"), JSON.stringify({
          id, createdAt, name: "Task " + i, enabled: false, cron: "0 9 * * *", body: "detail",
          at: new Date(Date.now() + (100 + i) * 60000).toISOString(), sourceTicketId: i ? "east" : "west",
          state: "scheduled", action: { kind: "command", command: "true" },
        }));
      }
    }
    const sizes = await Promise.all(["schedules", "loops", "jobs"].map(async kind => {
      const page = await get(kind + "?offset=0&finishedDays=7");
      return page.rows?.length ?? page.length;
    }));
    expect(sizes).toEqual([20, 20, 20]);
    for (const kind of ["schedules", "loops", "jobs"]) {
      const first = await get(kind + "?offset=0&finishedDays=7");
      expect(first.rows?.length ?? first.length).toBe(20);
      expect(first.total).toBe(41);
      const last = await get(kind + "?offset=40");
      expect(last.rows.map((r: any) => r.id)).toEqual(["a40"]);
      if (kind !== "jobs") {
        expect(first.rows[1].body).toBeUndefined();
        const linked = await get(kind + "?offset=0&selected=a33");
        expect(linked.offset).toBe(20);
        expect(linked.detail.body).toBe("detail");
      }
    }
    expect((await get("jobs?offset=0&ticketId=west")).total).toBe(1);
    expect((await get("jobs?badges=east")).east.count).toBe(40);
    expect((await get("schedules?summary=1")).total).toBe(41);
    expect((await get("schedules?offset=20&listOnly=1")).detail).toBeNull();
    expect((await get("schedules?detail=a35")).name).toBe("Task 35");
    expect((await get("loops?detail=a35")).body).toBeUndefined();
    expect((await d.api("DELETE", "/api/profiles/studio/schedules/a40")).status).toBe(204);
    expect((await get("schedules?offset=40")).offset).toBe(20);

    // Separate finished totals span pages and omit jobs beyond seven days.
    for (let i = 0; i < 22; i++) {
      const id = "f" + i;
      const updatedAt = new Date(Date.now() - (i === 21 ? 8 * 86400000 : i * 60000)).toISOString();
      const write = (kind: string, row: object) => writeFileSync(join(d.home, "profiles", "studio", kind, id + ".json"),
        JSON.stringify({ id, name: id, createdAt: updatedAt, updatedAt, ...row }));
      write("jobs", { state: "done", at: updatedAt, sourceTicketId: "east" });
      write("schedules", { cron: "0 9 1 1 *", enabled: false, lastFiredAt: updatedAt });
    }
    expect((await get("jobs?offset=0&ticketId=east")).finished).toBe(21);
    const done = await get("jobs?offset=20&finished=1");
    expect(done.rows.map((r: any) => r.id)).toEqual(["f20"]);
    const batch = await get("schedules?offset=0&finished=1");
    expect(batch.total).toBe(22);
    expect(batch.batch).toBe((await get("schedules?offset=40")).batch);
    expect(batch.rows.length).toBe(20);
    for (const row of batch.rows) {
      expect((await d.api("DELETE", "/api/profiles/studio/schedules/" + row.id)).status).toBe(204);
    }
    const remaining = await get("schedules?offset=0&finished=1");
    expect(remaining.batch).toBe(batch.next);
    expect(remaining.rows.map((r: any) => r.id)).toEqual(["f20", "f21"]);
    expect((await get("schedules")).length).toBe(42);
  } finally {
    await d.stop();
  }
}, 60000);
