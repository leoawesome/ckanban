# ticket

The open ticket. `TicketDrawer.tsx` draws the panel; its layout and widths are in `drawerLayout.ts`, small parts in `DrawerParts.tsx`, and its logic in hooks beside it: `useDrawerTabs.ts`, `useDrawerSync.ts`, `useGoTo.ts`, `usePanelKeys.ts`. Also here: the ticket menu and sheet, the description editor, questions forms, the Delete confirm (`DeleteTicketDialog.tsx`, for the board card and the drawer), follow-ups, pull request boxes, rewind and the Tasks tab helpers. `ModelWarning.tsx` draws the "Older model" / "Model gone" chip and banner (with Switch to sonnet, opus...) for a ticket's or schedule's pinned model, and the "Last run used Sonnet 5.5" line with its "New version" tag (rules in `lib/models.ts` `modelWarning` and `usedVersion`). `followUp.ts` and `questionForms.ts` are pure and the server imports them.

`LimitBanner.tsx` is the drawer's usage-limit banner: with another AI set up, "Continue on Codex" per AI and "Wait for 16:40" (else the one-line `WaitBanner`). The feature's Paused row (`StatusBlock.tsx`) has the same buttons next to Resume; the AI picker in `RunSettings.tsx` hands off after a confirm once a chat exists.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).
