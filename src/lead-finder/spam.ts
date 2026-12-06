/**
 * Spam and repeat posts. Some accounts post the same short request many times
 * ("I'm looking for a web developer... WhatsApp 0307...") with a different
 * phone number each time: a known scam pattern. Two things follow:
 *
 * 1. The dedupe key ignores contact details, so the copies become one lead.
 * 2. Copies with different contact details mark the whole group as possible
 *    spam (`spamReason`). The AI can also flag a single post (`aiSpam`).
 *
 * Possible spam is hidden from the lead list by default, never deleted.
 */
export const SPAM_REASONS = ['REPOSTED_DIFFERENT_CONTACTS', 'AI_FLAGGED'] as const
export type SpamReason = (typeof SPAM_REASONS)[number]

const URL_RE = /\b(?:https?:\/\/|www\.)\S+|\b(?:wa\.me|t\.me|telegram\.me|chat\.whatsapp\.com)\/\S*/gi
const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g
// Digits with spaces, dots, dashes or brackets in between; counted as a phone
// number only with at least 7 digits, so years, prices and "85000 km" stay.
const PHONE_RE = /\+?\d[\d\s().-]{5,}\d/g
const HANDLE_RE = /(?<![\w@])@[A-Za-z0-9_]{4,32}\b/g
const MIN_PHONE_DIGITS = 7

function phoneDigits(match: string): string | null {
  // "2023-2024", "2018 2019 2020": years, not a number to call.
  if (match.split(/\D+/).filter(Boolean).every((g) => /^(19|20)\d\d$/.test(g))) return null
  const digits = match.replace(/\D/g, '')
  // Last 10 digits, so "+92 307 4059385" and "0307-4059385" are the same number.
  return digits.length >= MIN_PHONE_DIGITS ? digits.slice(-10) : null
}

/** Contact details in a post: phone numbers, links, emails and @handles, normalized. */
export function contactsIn(text: string): string[] {
  const found = new Set<string>()
  const rest = text
    .replace(URL_RE, (m) => (found.add(m.toLowerCase().replace(/[).,!?]+$/, '')), ' '))
    .replace(EMAIL_RE, (m) => (found.add(m.toLowerCase()), ' '))
  for (const m of rest.match(PHONE_RE) ?? []) {
    const phone = phoneDigits(m)
    if (phone) found.add(phone)
  }
  for (const m of rest.match(HANDLE_RE) ?? []) found.add(m.toLowerCase())
  return [...found].sort()
}

/** The post text without its contact details: what stays the same between copies. */
export function stripContacts(text: string): string {
  return text
    .replace(URL_RE, ' ')
    .replace(EMAIL_RE, ' ')
    .replace(PHONE_RE, (m) => (phoneDigits(m) ? ' ' : m))
    .replace(HANDLE_RE, ' ')
}

export interface GroupPost {
  title: string | null
  body: string
  aiSpam: boolean
}

/**
 * Why a group of copies (same author, same text) is possible spam, or null.
 * The same request posted in several groups with one number is normal; the
 * same text with a different number on each copy is not.
 */
export function spamReasonFor(posts: GroupPost[]): SpamReason | null {
  const contactSets = new Set(
    posts.map((p) => contactsIn(`${p.title ?? ''}\n${p.body}`).join('|')).filter((s) => s !== ''),
  )
  if (posts.length >= 2 && contactSets.size >= 2) return 'REPOSTED_DIFFERENT_CONTACTS'
  if (posts.some((p) => p.aiSpam)) return 'AI_FLAGGED'
  return null
}
