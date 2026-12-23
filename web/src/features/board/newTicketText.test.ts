import { expect, test } from "bun:test";
import { linkBody, linkOnly, picturesOnly, ticketBody, ownWords } from "./newTicketText";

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

test("a picture without a title is enough, other files and web pictures are not", () => {
  const img = (c: string) => `![image](/api/attachments/${c.repeat(32)}.png)`;
  expect(picturesOnly(" ", `Too wide\n${img("a")}\n${img("b")}`)).toBe(2);
  expect(picturesOnly("", "![uploading image 1…]()")).toBe(1);
  expect(picturesOnly("Fix it", img("a"))).toBe(0);
  for (const none of ["", "words", `[a.pdf](/api/attachments/${"a".repeat(32)}.pdf)`, "![x](https://a.b/c.png)"]) expect(picturesOnly("", none)).toBe(0);
});

test("only the user's own words count beside a link or a picture", () => {
  const img = `![image](/api/attachments/${"a".repeat(32)}.png)`, url = "https://a.b/c";
  for (const none of ["", " \n", img, `${img}\n[pay now.pdf](/api/attachments/${"b".repeat(32)}.pdf)`, "![uploading image 1…]()", "[Uploading a.pdf…](#upload-1)"]) expect(ownWords(none)).toBe(false);
  expect(ownWords(url, url)).toBe(false);
  expect(ownWords(`${img}\nFix this`)).toBe(true);
  expect(ownWords("Say no", url)).toBe(true);
});
