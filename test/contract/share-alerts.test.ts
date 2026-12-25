// Outside-in contract: the user's alerts about a shared ticket (contracts/api.md "Sharing a ticket"). Somebody wants in:
// once. A message waits: at once, after 5 and 15 minutes, then every hour, not in the night hours, until Send or Skip.
// Time passes by moving the saved moments back while the board is off.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { Colleague, comesIn, logFile, restart, share, type ShareBoard, shareBoard, T, ticket, user } from "./share";

let b: ShareBoard;
const clock = (hours: number) => {
  const t = new Date(Date.now() + hours * 3_600_000);
  return `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
};
const night = (home: string, start: string, end: string) => writeFileSync(join(home, "helper.json"), JSON.stringify({ night: { start, end } }));

beforeAll(async () => {
  b = await shareBoard("Alerts", { before: ({ home }) => night(home, "00:00", "00:00") });
}, 90_000);
afterAll(() => b?.stop(), 30_000);

const told = (id: string): string[] => {
  try {
    return JSON.parse(readFileSync(join(b.d.home, "messages.json"), "utf8")).messages.filter((m: any) => JSON.stringify(m.items ?? []).includes(id)).map((m: any) => m.text ?? m.oneLine ?? JSON.stringify(m));
  } catch {
    return [];
  }
};
/** The board was off while `minutes` went by. */
const later = (id: string, minutes: number, change = () => {}) => restart(b, () => {
  const f = logFile(b, id);
  const back = (t?: string) => (t ? new Date(Date.parse(t) - minutes * 60_000).toISOString() : t);
  const lines = readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  writeFileSync(f, lines.map((m) => `${JSON.stringify({ ...m, at: back(m.at), ...(m.alertedAt ? { alertedAt: back(m.alertedAt) } : {}) })}\n`).join(""));
  change();
});
const count = (id: string, n: number) => until(() => told(id).length >= n, 10_000, `${n} alerts, not ${told(id).length}`);

test("somebody wants in: told once, not again after a restart", async () => {
  const id = await ticket(b, "Alert doors");
  const link = await share(b, id, true);
  expect((await new Colleague(b, link).join("Maya")).data.state).toBe("waiting");
  await count(id, 1);
  expect(told(id)[0]).toContain("Maya wants to come in");
  await restart(b);
  await Bun.sleep(1500);
  expect(told(id)).toHaveLength(1);
}, 60_000);

test("a message: at once, after 5 and 15 minutes, then hourly, until Skip", async () => {
  const id = await ticket(b, "Alert times");
  const maya = await comesIn(b, id, await share(b, id), "Maya");
  const m = (await maya.says("Please look at the total")).data.message;
  await count(id, 1);
  expect(told(id)[0]).toContain("Maya wrote");
  expect(told(id)[0]).toContain("Please look at the total");
  let n = 1;
  for (const [minutes, more] of [[3, 0], [3, 1], [5, 0], [6, 1], [50, 0], [12, 1], [61, 1]] as const) {
    await later(id, minutes);
    n += more;
    if (more) await count(id, n);
    else await Bun.sleep(1200);
    expect([minutes, told(id).length]).toEqual([minutes, n]);
  }
  expect((await user(b, "POST", `${T(b, id)}/share/messages/${m.id}/skip`, {})).status).toBe(200);
  await later(id, 120);
  await Bun.sleep(1200);
  expect(told(id)).toHaveLength(n);
}, 90_000);

test("at night nothing rings: the message says when, and the morning tells it", async () => {
  const id = await ticket(b, "Alert night");
  const link = await share(b, id, true);
  const maya = await comesIn(b, id, link, "Maya");
  await until(() => told(id).length <= 1, 1_000);
  const before = told(id).length;
  await restart(b, () => night(b.d.home, clock(-1), clock(3)));
  await maya.says("No hurry");
  await new Colleague(b, link).join("Ben");
  const w = await until(async () => {
    const m = (await maya.get(`${maya.base}/messages`)).data.messages[0];
    return m.alertsAt ? m : null;
  }, 5_000, "when it will ring");
  expect(Date.parse(w.alertsAt) - Date.now()).toBeGreaterThan(2.9 * 3_600_000 - 60_000);
  expect(Date.parse(w.alertsAt) - Date.now()).toBeLessThan(3.1 * 3_600_000);
  expect(w.alertedAt).toBeUndefined();
  await maya.call("POST", `${maya.base}/messages/${w.id}/remind`);
  await Bun.sleep(1200);
  expect(told(id)).toHaveLength(before);
  await restart(b, () => night(b.d.home, "00:00", "00:00"));
  await count(id, before + 2);
  expect(told(id).slice(before).join("\n")).toMatch(/Ben wants to come in|Maya wrote/);
  expect((await maya.get(`${maya.base}/messages`)).data.messages[0].alertsAt).toBeUndefined();
}, 60_000);
