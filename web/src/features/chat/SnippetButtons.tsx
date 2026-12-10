import { openSnippets, useSnippets } from "../board/snippets";
import { buttonLabel, buttonSnippets } from "../board/snippetButtons";
import { useTapOrHold } from "./QuickReplies";

/**
 * Phone only: the snippets switched to "Show as button" as one sideways-scrolling row just above a ticket chat's reply
 * box. A tap sends the snippet's text, press and hold puts it in the box first (the same as Claude's suggested replies).
 * Edit at the end opens Snippets; with no buttons switched on it stays alone, so the feature can still be found.
 * Chat.tsx hides the row while Claude's suggested replies show, and styles.css while the reply box has the keyboard.
 */
export function SnippetButtons({ slug, onTap, onEdit }: { slug: string; onTap: (text: string) => void; onEdit: (text: string) => void }) {
  const list = useSnippets(slug);
  const handlers = useTapOrHold(onTap, onEdit);
  if (!list) return null;
  return (
    <div className="snippet-strip" role="group" aria-label="Saved prompts">
      {buttonSnippets(list).map((s) => (
        <button key={s.id} type="button" className="snippet-btn" aria-label={`Send “${buttonLabel(s)}”`} title={s.text} {...handlers(s.text)}>
          {buttonLabel(s)}
        </button>
      ))}
      <button type="button" className="snippet-btn edit" onClick={openSnippets}>Edit</button>
    </div>
  );
}
