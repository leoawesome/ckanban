// The Activity page can show private work from any board. A shared ticket never gives access.
import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { comesIn, share, shareBoard, ticket } from "./share";

test("history has the same readers as sent messages and a stable page edge", async () => {
  const b = await shareBoard("Bakery");
  try {
    const id = await ticket(b, "Order forms");
    const guest = await comesIn(b, id, await share(b, id), "Maya");
    const history = "/api/activity/history";
    const sent = "/api/sent-messages";
    const at = "2026-05-08T10:30:00.000Z";
    const messages = ["Tea", "Coffee"].map((text, i) => ({
      id: "order" + i, at, board: b.slug, ticketId: id, title: "Orders", to: "Pat", where: "Chat",
      place: null, text, via: "ticket", files: [], link: null,
    }));
    appendFileSync(join(b.d.home, "sent-messages.jsonl"), messages.map(m => JSON.stringify(m) + "\n").join(""));
    for (const path of [sent, history]) {
      expect((await b.d.api("GET", path)).status).toBe(200);
      expect((await guest.get(path)).text).toBe('{"error":"not found"}');
    }
    const callers: Record<string, string>[] = [{ "x-ckanban-source": "mcp" }, { "x-ckanban-run": "unknown" }];
    for (const headers of callers) {
      const expected = await b.d.api("GET", sent, undefined, headers);
      expect((await b.d.api("GET", history, undefined, headers)).status).toBe(expected.status);
    }
    const url = history + "?kind=sent&limit=1";
    const first = (await b.d.api("GET", url)).data;
    expect(first.rows).toHaveLength(1);
    expect(first.rows[0]).toMatchObject({ kinds: ["sent"], outcome: "sent", at, message: messages[1] });
    expect(first.before).toBe(at + "~" + first.rows[0].key);
    const next = (await b.d.api("GET", url + "&before=" + encodeURIComponent(first.before))).data;
    expect(next).toMatchObject({ rows: [{ key: "sent:0", message: messages[0] }], before: null, missing: [] });
    for (const q of ["kind=other", "limit=0", "before=no"]) {
      expect((await b.d.api("GET", history + "?" + q)).status).toBe(400);
    }
  } finally {
    await b.stop();
  }
}, 90_000);
