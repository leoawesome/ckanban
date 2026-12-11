import { describe, expect, test } from "bun:test";
import { addressText, agentMeta, dayText, logTime, revokedText, stoppedText, toolText, usedText } from "./remoteAgentsText";

const now = new Date(2026, 11, 11, 15, 0, 0);
const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m, d, h, min).toISOString();

describe("remote agents text", () => {
  test("days", () => {
    expect(dayText(at(2026, 11, 11, 1), now)).toBe("today");
    expect(dayText(at(2026, 11, 10, 23), now)).toBe("yesterday");
    expect(dayText(at(2026, 11, 3), now)).toBe("3 Dec");
    expect(dayText(at(2025, 11, 3), now)).toBe("3 Dec 2025");
  });
  test("revoked", () => {
    expect(revokedText(at(2026, 11, 3), now)).toBe("Revoked 3 Dec");
    expect(revokedText(at(2026, 11, 11, 9), now)).toBe("Revoked today");
  });
  test("last use", () => {
    expect(usedText(new Date(now.getTime() - 20_000).toISOString(), now)).toBe("Used just now");
    expect(usedText(new Date(now.getTime() - 4 * 60_000).toISOString(), now)).toBe("Used 4 min ago");
    expect(usedText(new Date(now.getTime() - 3 * 3600_000).toISOString(), now)).toBe("Used 3 h ago");
    expect(usedText(at(2026, 11, 3), now)).toBe("Used 3 Dec");
  });
  test("meta line", () => {
    expect(agentMeta({ addedAt: at(2026, 11, 11), lastUsedAt: at(2026, 11, 11), actions: 12 }, now)).toBe("Added today · 12 actions");
    expect(agentMeta({ addedAt: at(2026, 11, 11), lastUsedAt: at(2026, 11, 11), actions: 1 }, now)).toBe("Added today · 1 action");
    expect(agentMeta({ addedAt: at(2026, 11, 3), lastUsedAt: null, actions: 0 }, now)).toBe("Added 3 Dec · never used");
  });
  test("tool and time", () => {
    expect(toolText("create_ticket")).toBe("Create ticket");
    expect(toolText("mcp__ckanban__list_tickets")).toBe("List tickets");
    expect(logTime(at(2026, 11, 11, 9, 5), now)).toBe("09:05");
    expect(logTime(at(2026, 11, 10, 9, 5), now)).toBe("Yesterday 09:05");
    expect(logTime(at(2026, 11, 3, 9, 5), now)).toBe("3 Dec 09:05");
  });
  test("runs a revoke stopped", () => {
    expect(stoppedText(0)).toBe("");
    expect(stoppedText(1)).toBe("Stopped 1 run it started.");
    expect(stoppedText(3)).toBe("Stopped 3 runs it started.");
    expect(stoppedText(2, 0)).toBe("Stopped 2 runs it started.");
    expect(stoppedText(2, 1)).toBe("Stopped 2 runs and moved 1 waiting ticket back to Backlog.");
    expect(stoppedText(1, 3)).toBe("Stopped 1 run and moved 3 waiting tickets back to Backlog.");
    expect(stoppedText(0, 2)).toBe("Moved 2 waiting tickets back to Backlog.");
  });
});

describe("addressText", () => {
  test("one plain line only while an active agent waits for Cloudflare", () => {
    expect(addressText({ enabled: true, addressError: "Cloudflare failed while making the /mcp rule for agents: busy." })).toBe(
      "Cloudflare hasn't opened the agent address yet: Cloudflare failed while making the /mcp rule for agents: busy. It will try again.",
    );
    expect(addressText({ enabled: true, addressError: "Cloudflare failed while making the /mcp rule for agents: busy; agents can't reach /mcp until it works" })).toBe(
      "Cloudflare hasn't opened the agent address yet: Cloudflare failed while making the /mcp rule for agents: busy. It will try again.",
    );
    expect(addressText({ enabled: true, addressError: null })).toBeNull();
    expect(addressText({ enabled: false, addressError: "x" })).toBeNull();
  });
});
