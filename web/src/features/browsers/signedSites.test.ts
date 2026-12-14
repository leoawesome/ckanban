import { describe, expect, test } from "bun:test";
import { endsIn, handUrl, signedRows } from "./signedSites";

const now = Date.parse("2026-12-13T12:00:00Z");
const day = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

describe("signed-in sites on a browser's page", () => {
  test("copied and hand sites get a label and a fix", () => {
    const rows = signedRows(
      [
        { site: "github.com", from: "Leo", at: iso(now - day), profile: "Default" },
        { site: "notion.so", from: "Leo", at: iso(now - 3 * day), profile: "Default" },
        { site: "linear.app", from: "Gone", at: iso(now - day), profile: null },
      ],
      [{ site: "google.com", at: iso(now - day), loggedOut: false }],
      {
        "github.com": { state: "in", endsAt: iso(now + 60 * day), reason: null, markedAt: null },
        "notion.so": { state: "out", endsAt: null, reason: "task", markedAt: iso(now) },
        "linear.app": { state: "endsSoon", endsAt: iso(now + 2 * day), reason: null, markedAt: null },
        "google.com": { state: "endsSoon", endsAt: iso(now + 6 * day), reason: null, markedAt: null },
      },
      null,
      now,
    );
    expect(rows.map((r) => [r.site, r.label, r.fix?.kind ?? null])).toEqual([
      ["github.com", "Signed in", null],
      ["notion.so", "Signed out", "copy"],
      ["linear.app", "Ends soon", "hand"],
      ["google.com", "Ends soon", "hand"],
    ]);
    expect(rows[1].sub).toBe("copied 3 days ago · a task hit its sign-in page");
    expect(rows[3].sub).toBe("signed in by hand · ends in 6 days");
  });

  test("the window's logged-out site counts even with no health", () => {
    const rows = signedRows([{ site: "x.com", from: "Leo", at: iso(now), profile: "Default" }], [], {}, "x.com", now);
    expect(rows[0]).toMatchObject({ tone: "out", fix: { kind: "copy", profile: "Default" } });
    const extra = signedRows([], [], {}, "web.whatsapp.com", now);
    expect(extra[0]).toMatchObject({ site: "web.whatsapp.com", tone: "out", fix: { kind: "hand" }, removable: true });
    // Only a site seen on screen can be removed: a copied one isn't.
    expect(rows[0].removable).toBeUndefined();
  });

  test("end and hand-sign-in wording", () => {
    expect(endsIn(iso(now + 20 * 3_600_000), now)).toBe("ends tomorrow");
    expect(endsIn(iso(now + 6 * day), now)).toBe("ends in 6 days");
    expect(handUrl("google.com")).toBe("https://accounts.google.com/");
    expect(handUrl("notion.so")).toBe("https://notion.so/");
  });
});
