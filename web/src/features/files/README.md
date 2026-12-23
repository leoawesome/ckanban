# files

What a run made or changed: the Changes tab, the Outputs tab, file viewers (PDF, code), file cards under replies and the share menu.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

`fileCards.ts` says which files a reply lists (without the AI's own notes and pictures `send_file` already showed), their order and the fold's words; `ChatFiles` in `features/chat/ChatParts.tsx` draws them. Pictures the board's browser took by itself (`isAutoPicture`) sit in one closed group at the end of Outputs. `resultFiles` there also says which files count as results: Outputs puts those in "Reports and recent" and shows the first of them first; working files stay in the list below.
