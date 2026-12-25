/** Fired on window as a tapped notification is about to open its page (`openAlert` in features/helper/push.ts). Its
 *  `detail` is the page's hash. On a computer a window without unsaved words closes (`Modal.tsx`); New ticket closes and
 *  keeps its words, "Since you left" waits, the phone's search closes. */
export const ALERT_OPENS = "ckanban-alert-opens";
