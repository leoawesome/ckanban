/** `GET /api/disk-access`: Full Disk Access for the board on the Mac it runs on. */
export interface DiskAccess {
  /** The board runs on a Mac. */
  supported: boolean;
  /** null: it can't be told. */
  granted: boolean | null;
  /** macOS asked for other apps' data, the access isn't on, and the user didn't turn the notice down. */
  notice: boolean;
  /** This page is open on that Mac, so its windows can be opened from here. Not in the event: it differs per page. */
  here: boolean;
}
