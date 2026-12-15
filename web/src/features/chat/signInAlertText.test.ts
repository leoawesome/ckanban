import { expect, test } from "bun:test";
import { carryOnFailure, plainError } from "./signInAlertText";

const fail = (message: string, status?: number) => Object.assign(new Error(message), { status });

test("carry on: only 'this task isn't waiting any more' (404) swaps the buttons for Open task", () => {
  expect(carryOnFailure(fail("This task isn't waiting for a sign-in any more.", 404))).toEqual({ text: "This task isn't waiting for a sign-in any more.", gone: true });
  expect(carryOnFailure(fail("404 Not Found", 404))).toEqual({ text: "This task isn't waiting for a sign-in any more.", gone: true });
});

test("carry on: any other error shows its words and keeps Signed in, carry on and Open window", () => {
  // No answer at all (the board restarting): req throws without a status.
  expect(carryOnFailure(fail("The board isn't answering."))).toEqual({ text: "The board isn't answering.", gone: false });
  expect(carryOnFailure(fail("Only the board page can do this.", 403))).toEqual({ text: "Only the board page can do this.", gone: false });
  expect(carryOnFailure(fail("500 Internal Server Error", 500))).toEqual({ text: "The board couldn't do that (500). Try again.", gone: false });
});

test("open window: 'this task isn't waiting any more' only for a 404; other bare errors get plain general words", () => {
  expect(plainError(fail("404 Not Found", 404))).toBe("This task isn't waiting for a sign-in any more.");
  expect(plainError(fail("", 404))).toBe("This task isn't waiting for a sign-in any more.");
  expect(plainError(fail("500 Internal Server Error", 500))).toBe("The board couldn't do that (500). Try again.");
  expect(plainError(fail("409 Conflict", 409))).toBe("The board couldn't do that (409). Try again.");
  expect(plainError(fail(""))).toBe("The board couldn't do that. Try again.");
  // Real words from the server are shown as they are.
  expect(plainError(fail("The board isn't answering."))).toBe("The board isn't answering.");
  expect(plainError(fail("Error: The browser isn't open.", 409))).toBe("The browser isn't open.");
});
