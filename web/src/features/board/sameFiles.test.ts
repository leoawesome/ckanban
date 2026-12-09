import { describe, expect, test } from "bun:test";
import { columnName, moreFilesText, SAME_FILES_WHY, SAME_FOLDER_WHY, sameFilesChipText, sameFilesOthers, sameFilesTitle, sameFilesWhy } from "./sameFiles";

const other = { id: "t_1", title: "Other", status: "review", files: ["a.ts"], moreFiles: 0 };

describe("same files warning", () => {
  test("only active cards with others show it", () => {
    expect(sameFilesOthers({ status: "in_progress", sameFiles: { others: [other] } })).toEqual([other]);
    expect(sameFilesOthers({ status: "review", sameFiles: null })).toEqual([]);
    expect(sameFilesOthers({ status: "done", sameFiles: { others: [other] } })).toEqual([]);
    expect(sameFilesOthers({ status: "backlog" })).toEqual([]);
  });
  test("plain words", () => {
    expect(sameFilesChipText(1)).toBe("Same files as 1 ticket");
    expect(sameFilesChipText(3)).toBe("Same files as 3 tickets");
    expect(sameFilesTitle(1)).toBe("Also being changed by another ticket");
    expect(sameFilesTitle(2)).toBe("Also being changed by 2 other tickets");
    expect(columnName("in_progress")).toBe("In Progress");
    expect(columnName("review")).toBe("Review");
    expect(moreFilesText(0)).toBeNull();
    expect(moreFilesText(4)).toBe("and 4 more");
  });
  test("runs in one shared folder get their own reason", () => {
    expect(sameFilesWhy([other])).toBe(SAME_FILES_WHY);
    expect(sameFilesWhy([other, { ...other, id: "t_2", inFolder: true }])).toBe(SAME_FOLDER_WHY);
  });
});
