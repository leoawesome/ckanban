import { expect, test } from "bun:test";
import { splitNote } from "./newTicketText";

test("the first nonblank line is the title, with indentation and blank lines kept in the details", () => {
  expect(splitNote("  \n\n  Change this  \n  first\n\nlast", "")).toEqual({ title: "Change this", body: "  first\n\nlast" });
  expect(splitNote("One line", "")).toEqual({ title: "One line", body: "" });
});

test("attachments are always in the details, even if added before the first line", () => {
  const files = "![image](/api/attachments/screen.png)\n[log](/api/attachments/test.log)";
  expect(splitNote("  \n ", files)).toEqual({ title: "", body: files });
  expect(splitNote("Fix it", files)).toEqual({ title: "Fix it", body: files });
  for (const note of ["Fix it\nSee below", "Fix it\nSee below\n"]) {
    expect(splitNote(note, files)).toEqual({ title: "Fix it", body: "See below\n" + files });
  }
});
