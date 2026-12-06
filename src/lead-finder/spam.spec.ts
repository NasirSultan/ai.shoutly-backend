import { buildDedupeKey } from './query-key'
import { parseClassifierReply } from './lead-classifier.service'
import { contactsIn, spamReasonFor, stripContacts } from './spam'

// The real posts (Facebook, 4 Dec 2026): one author, three copies, a new
// WhatsApp number each time, two of them in the same group.
const areeba = ['03074059385', '03284511697', '03556415842'].map((n) => ({
  title: null,
  body: `I’m looking for a web developer who can create a professional website.\nWhatsApp number \n${n}`,
  aiSpam: false,
}))
const key = (author: string, body: string, title: string | null = null) =>
  buildDedupeKey('FACEBOOK', Math.random().toString(), author, title, body)

describe('repeat posts', () => {
  it('merges copies that differ only in the phone number', () => {
    const keys = areeba.map((p) => key('Areeba Noor', p.body))
    expect(new Set(keys).size).toBe(1)
  })

  it('also ignores links, emails and handles', () => {
    expect(key('A', 'Need a logo. Mail me at a@x.com')).toBe(key('A', 'Need a logo. Mail me at b@y.org'))
    expect(key('A', 'Need a logo https://wa.me/923001234567')).toBe(key('A', 'Need a logo https://wa.me/923007654321'))
    expect(key('A', 'Need a logo, telegram @fastlogo1')).toBe(key('A', 'Need a logo, telegram @quicklogo2'))
  })

  it('keeps different requests and different authors apart', () => {
    expect(key('A', 'Need a website for my bakery')).not.toBe(key('A', 'Need an app for my bakery'))
    expect(key('A', 'Need a website')).not.toBe(key('B', 'Need a website'))
    // Without an author the post is its own lead.
    expect(buildDedupeKey('FACEBOOK', '1', null, null, 'x')).not.toBe(buildDedupeKey('FACEBOOK', '2', null, null, 'x'))
  })
})

describe('contact details', () => {
  it('reads phone numbers in any format as the same number', () => {
    expect(contactsIn('Call +92 307 4059385')).toEqual(contactsIn('WhatsApp 0307-4059385'))
    expect(contactsIn('(555) 123-4567')).toEqual(['5551234567'])
  })

  it('leaves years, prices, mileage and counts alone', () => {
    const car = '2018 POLO GT, 85000 KM, budget $1,500,000, 7 seater, 200mm clearance, call before 5'
    expect(contactsIn(car)).toEqual([])
    expect(stripContacts(car)).toBe(car)
    expect(contactsIn('Tax help for 2023-2024 and 2018 2019 2020')).toEqual([])
    // So these stay two different requests.
    expect(key('A', 'Need accounts for 2023-2024')).not.toBe(key('A', 'Need accounts for 2024-2025'))
  })

  it('finds links, emails and handles', () => {
    expect(contactsIn('wa.me/923001234567 or mail Sales@Shop.com or @shop_owner')).toEqual(
      ['@shop_owner', 'sales@shop.com', 'wa.me/923001234567'],
    )
  })
})

describe('possible spam', () => {
  it('flags the same text with a different number on each copy (the real case)', () => {
    expect(spamReasonFor(areeba)).toBe('REPOSTED_DIFFERENT_CONTACTS')
    expect(spamReasonFor(areeba.slice(0, 2))).toBe('REPOSTED_DIFFERENT_CONTACTS')
  })

  it('does not flag one request posted in several groups with the same number', () => {
    const same = [1, 2, 3].map(() => ({ title: null, body: 'Need a plumber in Austin, call 512-555-0101', aiSpam: false }))
    expect(spamReasonFor(same)).toBeNull()
    // Same number written differently is still the same number.
    expect(
      spamReasonFor([
        { title: null, body: 'Need a plumber, call +1 512 555 0101', aiSpam: false },
        { title: null, body: 'Need a plumber, call 512-555-0101', aiSpam: false },
      ]),
    ).toBeNull()
  })

  it('does not flag a copy that only dropped or added the number', () => {
    expect(
      spamReasonFor([
        { title: null, body: 'Need a website', aiSpam: false },
        { title: null, body: 'Need a website 03074059385', aiSpam: false },
      ]),
    ).toBeNull()
  })

  it('does not flag one post that lists two numbers', () => {
    expect(spamReasonFor([{ title: null, body: 'Office 0213-4567890, mobile 0300-1234567', aiSpam: false }])).toBeNull()
  })

  it('uses the AI flag for a single post', () => {
    expect(spamReasonFor([{ title: null, body: 'Earn $500 a day, WhatsApp me', aiSpam: true }])).toBe('AI_FLAGGED')
    expect(spamReasonFor([{ title: null, body: 'Need a website for my clinic', aiSpam: false }])).toBeNull()
  })
})

describe('classifier spam field', () => {
  it('reads "spam" and defaults to false', () => {
    const base = { classification: 'genuine_lead', intentScore: 70, relevance: 70, sentiment: 'neutral' }
    const out = parseClassifierReply(
      JSON.stringify({ results: [{ id: 'p1', ...base, spam: true }, { id: 'p2', ...base }, { id: 'p3', ...base, spam: 'true' }] }),
      3,
    )!
    expect(out.get(0)!.aiSpam).toBe(true)
    expect(out.get(1)!.aiSpam).toBe(false)
    expect(out.get(2)!.aiSpam).toBe(true)
  })
})
