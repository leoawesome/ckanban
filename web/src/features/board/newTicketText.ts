import { draftPhotos } from "../../lib/attachText";

export function ticketBody(details: string, attachments: string) {
  const separator = details && attachments && !details.endsWith("\n") ? "\n" : "";
  return details + separator + attachments;
}

const SITES: [string, string][] = [
  ["slack.com", "Slack"], ["github.com", "GitHub"], ["linear.app", "Linear"], ["notion.so", "Notion"], ["figma.com", "Figma"],
  ["docs.google.com", "Google Docs"], ["mail.google.com", "Gmail"],
];

/** The title field holds only a web link: the link, and the ticket's name until the teammate has read it. */
export function linkOnly(text: string): { url: string; name: string } | null {
  const url = text.trim();
  if (!/^https?:\/\/\S+$/i.test(url) || !URL.canParse(url)) return null;
  const host = new URL(url).hostname.replace(/^www\./, "");
  if (!host) return null;
  const site = SITES.find(([domain]) => host === domain || host.endsWith("." + domain));
  return { url, name: `${site?.[1] ?? host} link` };
}

/** A link ticket's description: the link, then what the user typed. */
export const linkBody = (url: string, body: string) => (body.trim() ? `${url}\n\n${body}` : url);

const ATTACHED = /!?\[[^\]\n]*\]\((?:[^()\n]*\/attachments\/[0-9a-f]{32}\.[a-z0-9]+[^()\n]*|#upload-\d+)?\)/g;

/** The user's own words beside the link and what is attached: the teammate then does what they say instead of waiting for a
 *  pick. The server decides it the same way (`says_more` in tickets/from_link.rs). */
export const ownWords = (body: string, url = "") => !!body.replace(ATTACHED, "").replaceAll(url || "\0", "").trim();

/** No title, but a picture in the description (also while it uploads): how many, 0 for any other ticket. */
export const picturesOnly = (title: string, body: string) => (title.trim() ? 0 : draftPhotos(body).length);
