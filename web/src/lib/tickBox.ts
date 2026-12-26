import type { MarkedExtension, Tokens } from "marked";

/** A Markdown tick box as a sign to look at: an <input> would be a field, which the cleaning of messages takes out. */
const tickBox = (done: boolean) =>
  `<span class="tick-box" role="img" aria-label="${done ? "done" : "not done"}">${done ? "\u2611" : "\u2610"}\ufe0e&nbsp;</span>`;

/**
 * "- [x] Paint": the sign in front of the line, inside its first paragraph when the list has empty lines between its
 * items. (marked's own way loses the box there when the line starts with bold words, code or a link.)
 */
export const tickBoxes: MarkedExtension["renderer"] = {
  listitem(item: Tokens.ListItem) {
    const body = this.parser.parse(item.tokens, !!item.loose);
    if (!item.task) return `<li>${body}</li>\n`;
    const box = tickBox(!!item.checked);
    return `<li class="task-item">${body.startsWith("<p>") ? `<p>${box}${body.slice(3)}` : box + body}</li>\n`;
  },
};
