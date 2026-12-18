/** A newline typed by the user separates the title from the details. Soft wraps do not. */
export function splitNote(note: string, attachments: string) {
  const text = note.trimStart();
  const end = text.indexOf("\n");
  const title = (end < 0 ? text : text.slice(0, end)).trimEnd();
  const details = end < 0 ? "" : text.slice(end + 1);
  const separator = details && attachments && !details.endsWith("\n") ? "\n" : "";
  return { title, body: details + separator + attachments };
}
