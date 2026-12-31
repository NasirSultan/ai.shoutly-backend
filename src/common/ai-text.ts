/**
 * Text sent to an AI must be valid Unicode. Cutting a string with .slice()
 * can split an emoji (a surrogate pair) and leave half of it; the AI API
 * then rejects the whole request ("unexpected end of hex escape") and every
 * post in that batch is lost. Scraped posts can also carry broken halves.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** Removes half emoji (lone surrogates); everything else is kept. */
export function dropBrokenChars(text: string): string {
  return text.replace(LONE_SURROGATE, '')
}

/** Up to `max` characters, never ending in half an emoji. */
export function cutText(text: string, max: number): string {
  return dropBrokenChars(text.slice(0, max))
}
