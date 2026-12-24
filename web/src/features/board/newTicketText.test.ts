import { expect, test } from "bun:test";
import { firstWords, linkBody, linkOnly, linkTicket, picturesOnly, ticketBody, ownWords } from "./newTicketText";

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

test("the first line with words becomes the title, without Markdown signs", () => {
  for (const [body, title] of [
    ["Bake three loaves", "Bake three loaves"],
    ["\n---\n\n## Bake bread\nThree loaves", "Bake bread"],
    ["- [ ] **Bake** `bread` *today*:", "Bake bread today"],
    ["> 1. Bake bread", "Bake bread"],
    ["```ts\nconst loaves = 3;\n```", "const loaves = 3"],
    ["See [the recipe](https://a.b/c)", "See the recipe"],
    ["-5 degrees in snake_case, 2 * 3 * 4", "-5 degrees in snake_case, 2 * 3 * 4"],
    ["2026 bread plan", "2026 bread plan"],
  ]) expect(firstWords(body)).toBe(title);
});

test("a long first line is cut at a word at about 60 letters", () => {
  const long = "Bake three loaves of bread for the market on Saturday morning, and a cake";
  expect(firstWords(long)).toBe("Bake three loaves of bread for the market on Saturday");
  expect(firstWords("a".repeat(60))).toBe("a".repeat(60));
  expect(firstWords("a".repeat(90))).toBe("a".repeat(60));
  // No spaces to cut at: whole words, and no letter or emoji cut in two.
  const chinese = firstWords("请把星期六早上市场要用的三条面包都烤好".repeat(6));
  expect([...chinese].length).toBeGreaterThan(50);
  expect([...chinese].length).toBeLessThanOrEqual(60);
  expect("请把星期六早上市场要用的三条面包都烤好".repeat(6)).toStartWith(chinese);
  // One space early on doesn't cut nearly everything off.
  expect([...firstWords("修复 " + "请把星期六早上市场要用的三条面包都烤好".repeat(6))].length).toBeGreaterThan(50);
  expect(firstWords("a" + "👩‍🍳".repeat(80))).not.toMatch(/\u200d$/);
});

test("a link in the first line is named, not cut; a line of only links waits for words", () => {
  const slack = "https://x.slack.com/archives/D01/p1797843187834489?thread_ts=1.2";
  expect(firstWords(`Reply to ${slack}, politely`)).toBe("Reply to Slack link, politely");
  expect(firstWords(`看${slack}，然后回复`)).toBe("看Slack link，然后回复");
  expect(firstWords(`${slack}\nReply politely`)).toBe("Reply politely");
  expect(firstWords(`${slack}\nhttps://a.b/c`)).toBe("Slack link");
});

test("shared words and files give no title, the user's own beside them do", () => {
  const pdf = `[a.pdf](/api/attachments/${"a".repeat(32)}.pdf)`, shared = "Shared from another app:\n> Pay now\n\n";
  for (const none of ["", " \n", "---", pdf, shared, shared + pdf]) expect(firstWords(none)).toBe("");
  expect(firstWords(`${shared}Is this real?\n${pdf}`)).toBe("Is this real?");
});

test("a description that is only one link makes a link ticket, the link isn't repeated", () => {
  const url = "https://a.b/c", pdf = `[a.pdf](/api/attachments/${"a".repeat(32)}.pdf)`;
  expect(linkTicket("", ` ${url}\n`)).toEqual({ url, name: "a.b link", body: ` ${url}\n` });
  expect(linkTicket("", `${url}\n${pdf}`)?.body).toBe(`${url}\n${pdf}`);
  expect(linkTicket(url, "Say no")).toEqual({ url, name: "a.b link", body: `${url}\n\nSay no` });
  for (const [subject, body] of [["Mine", url], ["", `${url}\nSay no`], ["", `${url} ${url}`], ["", `Shared from another app:\n> ${url}\n\n`],
    ["", `${url}\n![image](/api/attachments/${"a".repeat(32)}.png)`]]) expect(linkTicket(subject, body)).toBeNull();
});
