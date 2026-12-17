import { expect, test } from "bun:test";
import { handleName } from "./handleName";

test("short forms are capitals, only as whole words", () => {
  const names = {
    qa: "QA", "qa-lead": "QA lead", "ux-critic": "UX critic", "senior-qa": "Senior QA", "ui-ai-api-seo-pr": "UI AI API SEO PR",
    quality: "Quality", aide: "Aide", "hiring-manager": "Hiring manager", "auto-review-important": "Auto review important", "": "",
  };
  for (const [handle, want] of Object.entries(names)) expect(handleName(handle)).toBe(want);
});
