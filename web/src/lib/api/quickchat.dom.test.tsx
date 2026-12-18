import { expect, test } from "bun:test";
import { api } from "./client";

test("search keeps the face and cursor, cancel never confirms, and edits go to the ticket route", async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  const ctl = new AbortController();
  const draft = { title: "Login", description: "Repair login", revision: "abc" };
  try {
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push(url);
      if (init.signal) {
        expect(init.signal).toBe(ctl.signal);
        return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(ctl.signal.reason)));
      }
      if (url.endsWith("/ticket")) expect(JSON.parse(String(init.body))).toEqual({ ...draft, title: "Edited", partOf: "feature" });
      return Response.json(init.method === "GET" ? { chats: [], next: null } : draft);
    }) as unknown as typeof fetch;
    await api.chats("ask", "a|b", "claude", "x & y");
    expect(calls[0]).toEndWith("?limit=50&before=a%7Cb&ai=claude&q=x+%26+y");
    const pending = api.chatTicketDraft("ask", "abc", ctl.signal);
    ctl.abort();
    await expect(pending).rejects.toThrow();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEndWith("/abc/ticket-draft");
    const reviewed = await api.chatTicketDraft("ask", "abc");
    await api.chatTicket("ask", "abc", "feature", { ...reviewed, title: "Edited" });
    expect(calls[3]).toEndWith("/abc/ticket");
  } finally {
    globalThis.fetch = original;
  }
});

test("a sparse search continues past an empty window before saying no chats were found", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: string) => Response.json(url.includes("before=older")
      ? { chats: [{ id: "old" }], next: null }
      : { chats: [], next: "older" })) as unknown as typeof fetch;
    const page = await api.chats("ask", null, "claude", "ending");
    expect(page.chats[0]?.id).toBe("old");
  } finally {
    globalThis.fetch = original;
  }
});
