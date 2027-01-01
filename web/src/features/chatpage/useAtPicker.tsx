// Typing "@" in the Chat page's message box: the other teammates, then the saved texts, as in a ticket's box. A teammate
// named here is asked by the one the chat is with.
import { useContext, type RefObject } from "react";
import type { MenuItem } from "../../app/HeaderMenu";
import { editNote, imageNote, markdownOf } from "../../lib/imageLabels";
import { useTypeTrigger } from "../../lib/typeTrigger";
import { useSnippetPicker, type Lead } from "../board/SnippetPicker";
import { MateFace } from "./TicketRows";
import { MatesContext } from "./ticketWords";

export function useAtPicker({ home, bot, box, draft, setDraft }: { home: string; bot: string; box: RefObject<HTMLTextAreaElement>; draft: string; setDraft: (text: string) => void }) {
  const mates = useContext(MatesContext);
  const lead: Lead = {
    rows: (q) => mates.filter((m) => m.bot !== bot && `${m.handle} ${m.label}`.toLowerCase().includes(q.toLowerCase())).map((m) => ({
      key: m.bot, group: "Teammates", title: `@${m.handle}`, sub: m.label, insert: `@${m.handle} `,
      face: <span className="guest-item-face"><MateFace who={m.bot} size={32} /></span>,
    })),
  };
  // The box shows a picture's or a file's text in its own way: what is typed goes back into the words behind it.
  const put = (text: string) => setDraft(markdownOf(editNote(imageNote(draft), text)));
  const picker = useSnippetPicker({ slug: home, ref: box, setValue: put, lead });
  const type = useTypeTrigger(box, put, picker.handlers.onSelect);
  const extra: MenuItem[] = [{ label: "Mention or snippet", icon: <kbd className="sheet-kbd">@</kbd>, title: "Name a teammate or insert a saved snippet", onSelect: () => type("@") }];
  return { ...picker, extra };
}
