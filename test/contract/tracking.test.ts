// Outside-in contract: Tracking only (`tracking` on a ticket, contracts/api.md "PATCH body"). A tracked ticket keeps
// the setting through every edit and move (Done and back included, and the move by hand that clears a snooze), has
// no Need me reason meanwhile, and gets its request back once tracking is turned off.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Daemon } from "./daemon";
import { startRoomDaemon as startDaemon } from "./huddle-bots";

const SLUG = "track";
const P = `/api/profiles/${SLUG}`;
let d: Daemon;

beforeAll(async () => {
  d = await startDaemon();
  expect((await d.api("POST", "/api/profiles", { name: "Track", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const patch = (id: string, body: Record<string, unknown>) => d.api("PATCH", `${P}/tickets/${id}`, body);
const ticket = async (id: string) => (await d.api("GET", `${P}/tickets/${id}`)).data;

test("tracking stays on through edits and moves, keeps the ticket out of Need me, and off brings the request back", async () => {
  const made = await d.api("POST", `${P}/tickets`, { title: "Kitchen quote", status: "backlog" });
  const id: string = made.data.id;
  expect(made.status).toBe(201);
  const toReview = await patch(id, { status: "review" });
  expect(toReview.data).toMatchObject({ status: "review" });
  expect((await ticket(id)).attention).toMatchObject({ kind: "review", label: "Ready for review" });

  const on = await patch(id, { tracking: true });
  expect(on.status).toBe(200);
  expect(on.data.tracking).toMatchObject({ on: true });
  const since = on.data.tracking.since;
  expect(on.data.attention ?? null).toBeNull();

  // Turning it on again keeps it as it was.
  expect((await patch(id, { tracking: true })).data.tracking.since).toBe(since);
  for (const edit of [{ title: "Kitchen quote (confirmed)" }, { body: "Installation on the 20th" }, { status: "done" }, { status: "review" }, { status: "ready" }, { status: "review" }]) {
    const r = await patch(id, edit);
    expect(r.status).toBe(200);
    expect(r.data.tracking).toMatchObject({ on: true, since });
    expect(r.data.attention ?? null).toBeNull();
  }
  expect((await patch(id, { tracking: "yes" })).status).toBe(400);

  const off = await patch(id, { tracking: false });
  expect(off.status).toBe(200);
  expect(off.data.tracking ?? null).toBeNull();
  // Its last move, out of Ready, stopped the run it had started.
  expect(off.data.attention).toMatchObject({ kind: "review", label: "Stopped" });
});
