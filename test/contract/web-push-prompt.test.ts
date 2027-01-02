import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChrome, Page } from "../../scripts/speedcheck/cdp";
import { CHROME, SLUG, startTrial } from "../fixtures/web-trial";

describe.skipIf(!CHROME)("Get alerts in Chrome", () => {
  for (const width of [1280, 390]) {
    test(`the board stays put at ${width}px`, async () => {
      const trial = await startTrial();
      const profile = mkdtempSync(join(tmpdir(), "ck-prompt-"));
      const chrome = await launchChrome(CHROME!, profile);
      try {
        const page = await Page.open(chrome);
        await page.size(width, width === 390 ? 844 : 800, width === 390);
        // Touch on MacIntel looks like iPad Safari, which needs an installed app for push.
        if (width === 390) await page.send("Emulation.setUserAgentOverride", {
          platform: "Linux armv8l", userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36",
        });
        await page.goto(new URL("/#/" + SLUG, trial.ticket).href);
        const board = 'document.querySelector("main.board")';
        const position = () => page.eval(`((r) => [r.x, r.y])(${board}.getBoundingClientRect())`);
        const later = '[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Not now" && b.closest("[role=dialog], [role=status]")?.innerText.includes("Get alerts") && b.checkVisibility({ visibilityProperty: true }))';
        expect(await page.waitFor(board)).not.toBeNull();
        expect(await page.eval<boolean>(`!!(${later})`)).toBe(false);
        const before = await position();
        expect(await page.waitFor(later)).not.toBeNull();
        const during = await position();
        // The phone card slides up by more than half a button. Tap its resting position.
        expect(await page.waitFor(`(${later})?.closest("[role=dialog], [role=status]").getAnimations().length === 0`)).not.toBeNull();
        const target = (await page.rect(later))!;
        if (width === 390) await page.tap(target);
        else await page.click(target);
        expect(await page.waitFor(`!(${later})`)).not.toBeNull();
        expect([during, await position()]).toEqual([before, before]);
        page.close();
      } finally {
        chrome.proc.kill();
        await chrome.proc.exited;
        await trial.stop();
        rmSync(profile, { recursive: true, force: true });
      }
    }, 90_000);
  }
});
