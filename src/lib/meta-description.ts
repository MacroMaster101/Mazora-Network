/**
 * News excerpts and product descriptions are written in Discord-style Markdown
 * with line breaks. Search results and link previews show that raw, so these
 * turn it into one line of plain text.
 */
export function plainDescription(text: string): string {
  return text
    .replace(/<a?(:\w+:)\d+>/g, "") // custom Discord emoji
    .replace(/<(?:@[!&]?|#|t:)[\d:a-zA-Z]+>/g, "") // mentions and timestamps
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, "$1") // links and images keep their text
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>+[ \t]?|-#[ \t]+|[-*+][ \t]+)+/gm, "") // headings, quotes, bullets
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, "") // divider lines
    .replace(/`+|\*\*+|~~|\|\|/g, "") // also when the closing half was cut off
    .replace(/\*(?=\S)([^*\n]*\S)\*/g, "$1")
    // Only around whole words, so a username such as Steve_42 keeps its underscore.
    .replace(/(?<![\w])(_{1,2})(?=\S)([^\n]*?\S)\1(?![\w])/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** About what search results show before cutting the text themselves. */
const MAX_LENGTH = 155;

/** plainDescription, shortened at a word boundary for description and social tags. */
export function metaDescription(text: string): string {
  const plain = plainDescription(text);
  if (plain.length <= MAX_LENGTH) return plain;
  const cut = plain.slice(0, MAX_LENGTH);
  const lastSpace = cut.lastIndexOf(" ");
  const kept = lastSpace > 0 ? cut.slice(0, lastSpace) : cut.replace(/[\uD800-\uDBFF]$/, "");
  return `${kept.replace(/[\s.,;:!?–—-]+$/, "")}…`;
}
