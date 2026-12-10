# ideas

"Ideas Claude didn't act on": changes a run wanted to make but left alone because its ticket didn't ask for them. The
run lists them in its result line's `ideas` (at most 5); the board keeps them on the ticket (`ideas`, `ideaCards`).

- `ideasText.ts`: which ideas are still open, the chip text, grouping by run (no imports from `lib/api`).
- `IdeaRow.tsx`: one idea with Make a ticket (a new Backlog ticket at once) and Dismiss, or its answer.
- `IdeasChip.tsx`: the card's "N ideas" chip and its popover (bottom sheet on phone).
- `IdeasCard.tsx`: one run's ideas in the ticket's chat, after that run's reply.

Server side: `rust/board/src/runloop/ideas.rs` (writes them as a run ends) and the `idea-cards` route in
`rust/board/src/tickets/routes.rs`.
