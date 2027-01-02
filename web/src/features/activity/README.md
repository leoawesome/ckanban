# Activity

One history across boards. The phone bar and the desktop rail put Activity after Inbox. The command bar opens All or Sent. App holds the current HistoryList so Back from a ticket, Dreaming or a teammate can restore it. The hash names the filter, e.g. `#/~activity/sent`.

- `Activity.tsx` reads current work and the newest page on opening, every 15 seconds while visible, on reconnect and when Sent changes. Only asked or blocked ticket rows matching a current `needs_you` board and id show “Needs you”. This updates even while reading older rows and survives a failed refresh. New work waits behind New activity while the reader is down the list. The end-of-scroll check, bottom observer and Show more share one older-page request at a time. It can run during a refresh. A filter change discards both replies.
- `history.ts` indexes by key and by local day plus fold. Sorted blocks keep inserts local. `Rows.tsx` replaces distant blocks with their measured space and renders headings at local day boundaries, including between blocks.
- `Sent.tsx` shows approval rules and Remove on Sent, and message details wherever a message opens. It renders Slack codes as plain text in previews, details and warnings. History and rules have separate loading and failure states.

The wire types are in `lib/api/types/activity.ts`. See “Activity page” in `contracts/api.md`.
