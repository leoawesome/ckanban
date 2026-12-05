# lib

Plain helpers with no React components that several features use: the API client (`api.ts`, code in `api/`), time, fuzzy search, models, drafts, links, layers, motion and the like. Some (`fuzzy.ts`, `models.ts`) are also imported by the server in `src/`, so they stay free of DOM and React.
`api/`: `types/` holds the shapes the daemon sends, one file per feature (re-exported by `types/index.ts`); `request.ts` the fetch wrapper and the live event connection; `client.ts` the `api` object. Import from `lib/api`.
`boardDown.ts`: whether the board answers this page (a failed request or a dropped live connection starts the checks); the strip in `features/offline` and the error toasts read it.
A helper only one feature uses lives in that feature's folder.
