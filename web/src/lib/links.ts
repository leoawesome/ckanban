/** Links leave the board in a new tab; only same-page hash links (e.g. `#/board/ticket`) stay in this one. */
export const opensNewTab = (href: string | null): boolean => !!href && !href.startsWith("#");

const LOCAL = /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\])$/;

/** This page was opened on the Mac the board runs on, not on a phone or another computer. */
export const onThisMac = (): boolean => LOCAL.test(location.hostname);

/** A web address that only works on the Mac itself ("http://localhost:3000"). */
export function macOnly(url: string): boolean {
  try { return LOCAL.test(new URL(url).hostname); } catch { return false; }
}
