import { expect, test } from "bun:test";
import { linkBody, linkOnly, ticketBody } from "./newTicketText";

test("the description keeps indentation and blank lines and can be empty", () => {
  expect(ticketBody("  first\n\nlast", "")).toBe("  first\n\nlast");
  expect(ticketBody("", "")).toBe("");
});

test("attachments start on their own line with or without a description", () => {
  const files = "![image](/api/attachments/screen.png)\n[log](/api/attachments/test.log)";
  expect(ticketBody("", files)).toBe(files);
  for (const details of ["See below", "See below\n"]) {
    expect(ticketBody(details, files)).toBe("See below\n" + files);
  }
});

test("only a web link by itself makes a link ticket, with a readable name", () => {
  const slack = "https://respondio.slack.com/archives/D01/p1797843187834489?thread_ts=1.2&cid=D01";
  expect(linkOnly(`  ${slack}\n`)).toEqual({ url: slack, name: "Slack link" });
  expect(linkOnly("https://www.example.com/a")?.name).toBe("example.com link");
  expect(linkOnly("http://localhost:3000")?.name).toBe("localhost link");
  // The site's own name, not one that only ends the same.
  expect(linkOnly("https://notslack.com/x")?.name).toBe("notslack.com link");
  for (const typed of ["", "Help me reply", `Help me reply ${slack}`, `${slack} ${slack}`, "example.com/a", "ftp://a.b/c", "https://", "mailto:a@b.c"]) {
    expect(linkOnly(typed)).toBeNull();
  }
});

test("a link ticket keeps the full link above what the user typed", () => {
  expect(linkBody("https://a.b/c", "")).toBe("https://a.b/c");
  expect(linkBody("https://a.b/c", "Say no politely")).toBe("https://a.b/c\n\nSay no politely");
});
