/**
 * Comments on web pages (no React or DOM, so it can be unit tested): what one is, and the one chat message that hands
 * them all over. The pages' own words stand only in code marks, so they can't pass as the user's.
 */
import { code, count, mockKey, partLine, rectOf, savedComments, type MockComment, type PartRect } from "../files/mockParts";
import { cleanUrl } from "./webTalk";

export interface WebComment extends MockComment {
  /** The page it is on. */
  url: string;
  /** The held picture it was written on: one per page view (`viewId`). */
  view: string;
  /** Where the part stood in that picture, in shares of it. */
  rect: PartRect;
}
export type NumberedWeb = WebComment & { n: number };

/** Unsent comments of a ticket's browser: beside those on its mockups, under a name no file has (those start with "/"). */
export const webKey = (slug: string, ticketId: string) => mockKey(slug, ticketId, "web pages");

const VIEW = /^v_[a-z0-9]{1,24}$/;
/** What the browser saved, without anything that isn't a comment on a web page (its storage can be changed by hand). */
export const webComments = (list: MockComment[]): NumberedWeb[] => savedComments<WebComment>(list)
  .filter((x) => cleanUrl(x.url) === x.url && VIEW.test(x.view) && !!rectOf(x.rect))
  .map((c, i) => ({ ...c, n: i + 1 }));

/** The same picture of the same page is the same view, so holding a page twice makes one picture in the message. */
export function viewId(url: string, bytes: ArrayBuffer): string {
  // cyrb53: a quick 53-bit sum, only to tell a few pictures apart.
  let a = 0xdeadbeef, b = 0x41c6ce57;
  const add = (x: number) => {
    a = Math.imul(a ^ x, 2654435761);
    b = Math.imul(b ^ x, 1597334677);
  };
  for (let i = 0; i < url.length; i++) add(url.charCodeAt(i));
  const all = new Uint8Array(bytes);
  for (let i = 0; i < all.length; i++) add(all[i]);
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `v_${(4294967296 * (2097151 & b) + (a >>> 0)).toString(36)}`;
}

/** One page view with its comments, in the order they were written. */
export interface View { id: string; url: string; comments: NumberedWeb[] }

/** Page by page, and on a page view by view. */
export function viewsOf(list: NumberedWeb[]): View[] {
  const views: View[] = [];
  for (const c of list) {
    const v = views.find((x) => x.id === c.view && x.url === c.url);
    if (v) v.comments.push(c);
    else views.push({ id: c.view, url: c.url, comments: [c] });
  }
  const pages = [...new Set(views.map((v) => v.url))];
  return pages.flatMap((url) => views.filter((v) => v.url === url));
}

/**
 * The message. `picture`: a view's picture on the board, null when there is none. The numbers are written as text, not as
 * a list: a list would count them anew when a page's numbers aren't in a row.
 */
export function webMessage(list: NumberedWeb[], picture: (v: View) => string | null): string {
  const views = viewsOf(list);
  const pages = new Set(views.map((v) => v.url)).size;
  const one = pages === 1;
  let page = "";
  const parts = views.map((v) => {
    const head = !one && v.url !== page ? `Page ${code(v.url)}\n\n` : "";
    page = v.url;
    const said = v.comments.map((c) => `**${c.n}.** ${partLine(c)}\n${c.note.trim()}`).join("\n\n");
    const pic = picture(v);
    return `${head}${said}\n\n${pic ? `![image](${pic})` : "(There is no picture of this page.)"}`;
  });
  return `My comments on ${one ? code(views[0].url) : `${pages} web pages`} (${count(list.length)}). Please handle each one and leave the rest of the page${one ? "" : "s"} as ${one ? "it is" : "they are"}. The addresses, the parts' words and their selectors are copied from the page${one ? "" : "s"}; each picture shows the numbers on the page.\n\n${parts.join("\n\n")}`;
}
