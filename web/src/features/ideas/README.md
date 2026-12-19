# ideas

"Ideas Claude didn't act on": changes a run wanted to make but left alone because its ticket didn't ask for them. The
run lists them in its result line's `ideas` (at most 5); the board keeps them on the ticket (`ideas`, `ideaCards`).

- `ideasText.ts`: which ideas are still open, the chip text, grouping by run, the check message (no imports from `lib/api`).
- `IdeaRow.tsx`: one idea with Check and do it here, Make a ticket (a new Backlog ticket at once) and Dismiss, or its answer.
- `CheckAll.tsx`: "Check all N and do the good ones" above a box (or the chip's list) with 2 or more open ideas.
- `checkIdeas.ts`: marks ideas `doing` (`idea-cards`, once each under the board's lock), then sends one chat message
  from the user through the normal chat send, so a finished ticket starts follow-up work and a running one reads it at
  its next step. A doing mark alone never confirms delivery. Without conditional undo, a failed send leaves the marks
  for verification in chat. Retry only claims still-open ideas and sends only after a successful claim.
- `IdeasChip.tsx`: the card's "N ideas" chip and its popover (bottom sheet on phone).
- `IdeasCard.tsx`: one run's ideas in the ticket's chat, after that run's reply.

Server side: `rust/board/crates/data/src/runloop/ideas.rs` (writes them as a run ends) and the `idea-cards` route in
`rust/board/crates/data/src/tickets/routes.rs`.
