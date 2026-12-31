// The calls that are the shared page's own (contracts/api.md "The colleague's page"). What it reads of the ticket goes
// through the board's own client (lib/api), whose paths the shared address answers for tickets of the share.
import { req, type ShareMe, type ShareMessage, type ShareMessagePage, type Ticket } from "../../lib/api";
import { shareApi } from "../../lib/shareMode";

/** TicketView cut to what the owner shares. names: the teammates' handles by id. Any missing field is empty. */
export type SharedTicket = Ticket & { names?: Record<string, string>; /** The deleted ones, with their plain name. */ gone?: Record<string, string> };

export function shareClient(sid: string) {
  const at = shareApi(sid);
  return {
    open: (secret: string) => req<{ owner: string }>("POST", `${at}/open`, { secret }),
    join: (secret: string, name: string) => req<ShareMe>("POST", `${at}/join`, { secret, name }),
    me: () => req<ShareMe>("GET", `${at}/me`),
    rename: (name: string) => req<ShareMe>("PATCH", `${at}/me`, { name }),
    leave: () => req<ShareMe>("POST", `${at}/leave`),
    here: () => req<void>("POST", `${at}/here`),
    tickets: (after?: string | null) => req<{ tickets: SharedTicket[]; after: string | null }>("GET", `${at}/tickets${after ? `?after=${encodeURIComponent(after)}` : ""}`),
    messages: (before?: string | null) => req<ShareMessagePage>("GET", `${at}/messages${before ? `?before=${encodeURIComponent(before)}` : ""}`),
    say: (body: { text: string; files?: string[]; form?: string; requestId: string }) => req<{ message: ShareMessage }>("POST", `${at}/messages`, body),
    /** The values go nowhere but this one call. */
    keys: (uuid: string, keys: Record<string, string>) => req<{ saved: string[] }>("POST", `${at}/keys/${encodeURIComponent(uuid)}`, { keys }),
    remind: (id: string) => req<{ message: ShareMessage }>("POST", `${at}/messages/${encodeURIComponent(id)}/remind`),
  };
}
export type ShareClient = ReturnType<typeof shareClient>;
