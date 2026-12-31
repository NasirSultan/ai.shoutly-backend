/**
 * Text sent to an AI or saved in Postgres must be valid Unicode. Cutting a string with .slice()
 * can split an emoji (a surrogate pair) and leave half of it; the AI API
 * then rejects the whole request ("unexpected end of hex escape") and every
 * post in that batch is lost; Postgres refuses to save it the same way. Scraped posts can also carry broken halves.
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

/** The same object with half emoji removed from every text field (for scraped posts before they are saved). */
export function cleanTextFields<T extends object>(item: T): T {
  const out = { ...item } as Record<string, unknown>
  for (const [key, value] of Object.entries(out)) if (typeof value === 'string') out[key] = dropBrokenChars(value)
  return out as T
}
