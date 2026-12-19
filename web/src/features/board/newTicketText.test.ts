import { expect, test } from "bun:test";
import { ticketBody } from "./newTicketText";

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
