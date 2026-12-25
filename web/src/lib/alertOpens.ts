/** Fired on window as a tapped notification is about to open its page (`openAlert` in features/helper/push.ts). Its
 *  `detail` is the page's hash. A window without unsaved words closes (`Modal.tsx`), and so does what was opened to pick
 *  something (`useAlertShuts` in `layers.ts`): the search over all boards, the Menu and other sheets, and on the phone every
 *  menu and list, Terminal, Files, the board's search and a file opened from the chat. New ticket closes and keeps its words,
 *  "Since you left" waits. Pages, the Outputs reader, questions ("Rename chat") and windows with words stay. */
export const ALERT_OPENS = "ckanban-alert-opens";
