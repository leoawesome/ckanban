# diskaccess

Full Disk Access on the Mac the board runs on, which ends macOS's popup "ckanban-rs would like to access data from
other apps". The server (`rust/src/disk_access.rs`, `/api/disk-access`, event `disk-access.updated`) watches for the
popup and reads whether the access is on.

- `DiskAccessNotice.tsx`: the strip under the header after the popup showed, until the access is on or "Don't show again".
- `DiskAccessRow.tsx`: the row in Board settings, "This Mac".
- `useDiskAccess.ts`, `DiskAccessSteps.tsx`: the state, the button's action and the steps both share.

Only a page open on that Mac (`here`) gets the button that opens windows: Mac settings, and Finder with the program's
file only while the access isn't on. Nothing shows when the board isn't on a Mac.
