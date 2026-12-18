jest.mock('../lib/prisma', () => ({
  prisma: {
    calendarPost: { findMany: jest.fn(async () => []) },
    payment: { findMany: jest.fn(async () => []) },
  },
}))

jest.mock('./deepseek-balance', () => ({ getDeepseekBalance: jest.fn(async () => null) }))

import { getDeepseekBalance } from './deepseek-balance'
import { AlertService } from './alert.service'
import { MonitoringService, isCreditEndedError } from './monitoring.service'
import { WatchdogService } from './watchdog.service'
import { ALERT_THROTTLE_MS, REDIS_KEYS } from './monitoring.constants'

// Just enough Redis for the alerts: keys, expiry times and the history list.
function fakeRedis() {
  const data = new Map<string, string>()
  const ttl = new Map<string, number>()
  const history: string[] = []
  const client = {
    set: async (key: string, value: string, opts?: { NX?: boolean; PX?: number }) => {
      if (opts?.NX && data.has(key)) return null
      data.set(key, value)
      if (opts?.PX) ttl.set(key, opts.PX)
      return 'OK'
    },
    get: async (key: string) => data.get(key) ?? null,
    mGet: async (keys: string[]) => keys.map((k) => data.get(k) ?? null),
    incr: async (key: string) => {
      const n = Number(data.get(key) ?? 0) + 1
      data.set(key, String(n))
      return n
    },
    pExpire: async (key: string, ms: number) => ttl.set(key, ms),
    del: async (key: string) => data.delete(key),
    lPush: async (_key: string, value: string) => history.unshift(value),
    lTrim: async () => 'OK',
  }
  return { data, ttl, history, service: { getClient: () => client } as any }
}

function setup(usedUsd: number, limitUsd = 19) {
  const redis = fakeRedis()
  const sendHtmlEmail = jest.fn(async (_email: any) => undefined)
  const credit = { usedUsd, limitUsd, resetsAt: new Date('2027-01-07T00:00:00.000Z') }
  const getCredit = jest.fn(async (): Promise<typeof credit | null> => credit)
  const monitoring = new MonitoringService(redis.service)
  const watchdog = new WatchdogService(
    new AlertService(redis.service, { sendHtmlEmail } as any),
    monitoring,
    { getCounts: async () => ({ waiting: 0 }) } as any,
    redis.service,
    { getCredit } as any,
  )
  const failApify = async (message: string) => {
    for (let i = 0; i < 5; i++) await monitoring.recordServiceError('apify', new Error(message))
  }
  const subjects = () => sendHtmlEmail.mock.calls.map(([email]) => email.subject)
  return { redis, sendHtmlEmail, credit, getCredit, monitoring, watchdog, failApify, subjects }
}

describe('Apify credit alerts', () => {
  beforeEach(() => {
    process.env.ALERT_EMAILS = 'admin@example.com'
  })
  afterEach(() => {
    delete process.env.ALERT_EMAILS
  })

  it('sends nothing below 80%', async () => {
    const t = setup(15)
    await t.watchdog.run()
    expect(t.subjects()).toEqual([])
  })

  it('warns once from 80%, and asks Apify only once per 30 minutes', async () => {
    const t = setup(15.5)
    await t.watchdog.run()
    await t.watchdog.run()
    expect(t.getCredit).toHaveBeenCalledTimes(1)
    t.redis.data.delete(REDIS_KEYS.creditCheck('apify'))
    await t.watchdog.run()
    expect(t.getCredit).toHaveBeenCalledTimes(2)
    expect(t.subjects()).toEqual(['[Shoutly WARNING] Apify credit is almost finished: $15.50 of $19.00 used'])
    expect(t.redis.history).toHaveLength(1)
  })

  it('says credit has ended, instead of the general errors email', async () => {
    const t = setup(19.32)
    await t.failApify('usage exceeded')
    await t.watchdog.run()
    await t.watchdog.run()
    expect(t.subjects()).toEqual(['[Shoutly CRITICAL] Apify credit has ended: $19.32 of $19.00 used'])
    expect(t.sendHtmlEmail.mock.calls[0][0].textContent).toContain('7 Jan 2027')
  })

  it('notices credit ending between two checks when Apify starts failing', async () => {
    const t = setup(10)
    await t.watchdog.run()
    t.credit.usedUsd = 19
    await t.failApify('usage exceeded')
    await t.watchdog.run()
    expect(t.subjects()).toEqual(['[Shoutly CRITICAL] Apify credit has ended: $19.00 of $19.00 used'])
  })

  it('shows the real error, without private data, when credit is fine', async () => {
    const t = setup(5)
    await t.failApify('token apify_api_abc123 of me@example.com is not valid')
    await t.watchdog.run()
    expect(t.subjects()).toEqual(['[Shoutly WARNING] 5 apify errors in the last 15 minutes'])
    expect(t.sendHtmlEmail.mock.calls[0][0].textContent).toContain(
      'Last error: token [redacted-token] of [redacted-email] is not valid',
    )
  })

  it('still sends the general email when the credit check itself fails', async () => {
    const t = setup(5)
    t.getCredit.mockRejectedValue(new Error('401'))
    await t.failApify('not valid')
    await t.watchdog.run()
    expect(t.subjects()).toEqual(['[Shoutly WARNING] 5 apify errors in the last 15 minutes'])
  })

  it('tries again after 30 minutes when the email could not be sent', async () => {
    const t = setup(19.32)
    t.sendHtmlEmail.mockRejectedValue(new Error('brevo down'))
    await t.watchdog.run()
    expect(t.redis.ttl.get(REDIS_KEYS.alertThrottle('apify-credit-ended:19'))).toBe(ALERT_THROTTLE_MS)
  })

  it('one bad address does not stop the others', async () => {
    process.env.ALERT_EMAILS = 'bad@example.com,good@example.com'
    const t = setup(19.32)
    t.sendHtmlEmail.mockRejectedValueOnce(new Error('bad address'))
    await t.watchdog.run()
    expect(t.sendHtmlEmail).toHaveBeenCalledTimes(2)
    expect(t.redis.ttl.get(REDIS_KEYS.alertThrottle('apify-credit-ended:19'))).toBeGreaterThan(ALERT_THROTTLE_MS)
  })
})

describe('DeepSeek and OpenAI credit alerts', () => {
  const balance = getDeepseekBalance as jest.Mock
  const noBalance = Object.assign(new Error('402 Insufficient Balance'), { status: 402 })
  const noQuota = Object.assign(new Error('429 You exceeded your current quota'), { status: 429, code: 'insufficient_quota' })
  const lowEmail = '[Shoutly WARNING] DeepSeek credit is almost finished: $1.50 left'

  beforeEach(() => {
    process.env.ALERT_EMAILS = 'admin@example.com'
  })
  afterEach(() => {
    delete process.env.ALERT_EMAILS
    balance.mockReset().mockResolvedValue(null)
  })

  it('a plain rate limit is not "credit ended"', () => {
    expect(isCreditEndedError(Object.assign(new Error('429 Rate limit reached'), { status: 429, code: 'rate_limit_exceeded' }))).toBe(false)
    expect(isCreditEndedError(undefined)).toBe(false)
    expect(isCreditEndedError(noBalance)).toBe(true)
    expect(isCreditEndedError(noQuota)).toBe(true)
  })

  it('DeepSeek: sends nothing at $2 or more', async () => {
    const t = setup(1)
    balance.mockResolvedValue({ available: true, usd: 2 })
    await t.watchdog.run()
    expect(t.subjects()).toEqual([])
  })

  it('DeepSeek: warns once below $2, and again after a top-up runs low', async () => {
    const t = setup(1)
    const check = async (usd: number) => {
      balance.mockResolvedValue({ available: true, usd })
      t.redis.data.delete(REDIS_KEYS.creditCheck('deepseek'))
      await t.watchdog.run()
    }
    await check(1.5)
    await check(1.2)
    expect(t.subjects()).toEqual([lowEmail])
    await check(10)
    await check(1.5)
    expect(t.subjects()).toEqual([lowEmail, lowEmail])
  })

  it('DeepSeek: says credit has ended when the balance is finished', async () => {
    const t = setup(1)
    balance.mockResolvedValue({ available: false, usd: 0 })
    await t.watchdog.run()
    expect(t.subjects()).toEqual(['[Shoutly CRITICAL] DeepSeek credit has ended'])
  })

  it.each([
    ['deepseek', noBalance, '[Shoutly CRITICAL] DeepSeek credit has ended'],
    ['openai', noQuota, '[Shoutly CRITICAL] OpenAI credit has ended'],
  ] as const)('%s: one refused request is enough, with one email and no general one', async (service, error, subject) => {
    const t = setup(1)
    await t.monitoring.recordServiceError(service, error)
    await t.watchdog.run()
    for (let i = 0; i < 5; i++) await t.monitoring.recordServiceError(service, error)
    await t.watchdog.run()
    expect(t.subjects()).toEqual([subject])
  })

  it('one credit check failing does not stop the others', async () => {
    const t = setup(1)
    t.getCredit.mockRejectedValue(new Error('apify down'))
    balance.mockRejectedValue(new Error('deepseek down'))
    await t.monitoring.recordServiceError('openai', noQuota)
    await t.watchdog.run()
    expect(t.subjects()).toEqual(['[Shoutly CRITICAL] OpenAI credit has ended'])
  })

  it('hides API keys in the error text', async () => {
    const t = setup(1)
    for (let i = 0; i < 5; i++) await t.monitoring.recordServiceError('openai', new Error('Incorrect API key provided: sk-proj-ab**cd.'))
    await t.watchdog.run()
    expect(t.sendHtmlEmail.mock.calls[0][0].textContent).toContain('provided: [redacted-token]')
  })
})
