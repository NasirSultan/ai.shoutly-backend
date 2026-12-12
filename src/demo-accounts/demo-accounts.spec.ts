const db: any = {
  user: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), count: jest.fn(), deleteMany: jest.fn(), updateMany: jest.fn(), findUniqueOrThrow: jest.fn() },
  searchProfile: { findFirst: jest.fn() },
  websiteSnapshot: { upsert: jest.fn() },
  businessDescription: { upsert: jest.fn() },
  $transaction: jest.fn(),
}
jest.mock('../lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k: string) => db[k] }) }))
jest.mock('../lead-finder/lead-finder.service', () => ({ LeadFinderService: class {} }))
jest.mock('../search-profiles/search-profiles.service', () => ({ SearchProfilesService: class {} }))
jest.mock('../outstand/autopost.service', () => ({ AutopostService: class {} }))

import * as bcrypt from 'bcrypt'
import { AuthGuard } from '../common/guards/auth.guard'
import { AuthService } from '../auth/auth.service'
import { BrevoService } from '../brevo/brevo.service'
import { WebsiteWatcherService } from '../website-watcher/website-watcher.service'
import { DemoAccountsService } from './demo-accounts.service'

const DAY = 86_400_000
const admin = { id: 'admin', email: 'a@x.com' }
const row = (over: any = {}) => ({
  id: 'd1', name: 'Demo account', email: 'demo-x@demo.shoutlyai.com', isDemo: true, createdAt: new Date(),
  demoExpiresAt: new Date(Date.now() + DAY), demoSearchedAt: null, watcherKeywords: ['web design'],
  watcherSource: null, watcherWebsite: null, websiteSnapshots: [], businessDescription: null, _count: { finderLeads: 0 }, ...over,
})

beforeEach(() => jest.resetAllMocks())

describe('DemoAccountsService', () => {
  const leadFinder = { settleDemoSearch: jest.fn() }
  const autopost = { disconnectAccount: jest.fn() }
  const searchProfiles = { syncAutoProfile: jest.fn() }
  const watcher = new WebsiteWatcherService({ get: () => 'key' } as any, {} as any, {} as any, {} as any) as any
  let service: DemoAccountsService
  beforeEach(() => {
    leadFinder.settleDemoSearch.mockResolvedValue('idle')
    searchProfiles.syncAutoProfile.mockResolvedValue({})
    service = new DemoAccountsService(leadFinder as any, searchProfiles as any, autopost as any, { log: jest.fn() } as any, watcher)
  })

  it('makes the email and password, a 3-day Business plan, and saves only the password hash', async () => {
    db.user.create.mockImplementation(async ({ data }: any) => row({ ...data }))
    const res = await service.create({ keywords: ['Web Design', ' web design ', 'SEO'] }, admin)
    const { data } = db.user.create.mock.calls[0][0]
    expect(res.email).toMatch(/^demo-[a-z0-9]{10}@demo\.shoutlyai\.com$/)
    expect(res.password).toHaveLength(12)
    expect(data.password).not.toBe(res.password)
    expect(await bcrypt.compare(res.password, data.password)).toBe(true)
    expect(data.demoExpiresAt.getTime() - data.createdAt.getTime()).toBe(3 * DAY)
    expect(data.subscriptions.create).toMatchObject({ plan: 'BUSINESS', isTrial: false, amount: 0, expiresAt: data.demoExpiresAt })
    expect(data.watcherKeywords).toEqual(['web design', 'seo'])
    expect(res).toMatchObject({ status: 'ACTIVE', showDelete: false, searchStatus: 'PENDING' })
  })

  it('works with no keywords', async () => {
    db.user.create.mockImplementation(async ({ data }: any) => row({ watcherKeywords: null, email: data.email }))
    expect((await service.create({}, admin)).keywords).toEqual([])
    expect(db.user.create.mock.calls[0][0].data).not.toHaveProperty('watcherKeywords')
  })

  it('lists status, delete flag and search state, never a password', async () => {
    const searchedAt = new Date()
    db.user.findMany.mockResolvedValueOnce([{ id: 'd1', role: 'USER' }]).mockResolvedValueOnce([
      row(),
      row({ id: 'd2', demoExpiresAt: new Date(Date.now() - 1000), demoSearchedAt: searchedAt, _count: { finderLeads: 2 } }),
    ])
    db.user.count.mockResolvedValue(2)
    const { data } = await service.list({})
    expect(leadFinder.settleDemoSearch).toHaveBeenCalledWith({ id: 'd1', role: 'USER', isDemo: true })
    expect(data[0]).toMatchObject({ status: 'ACTIVE', showDelete: false, searchStatus: 'PENDING', leadsFound: 0 })
    expect(data[1]).toMatchObject({ status: 'EXPIRED', showDelete: true, searchStatus: 'DONE', searchedAt, leadsFound: 2 })
    expect(data[0]).not.toHaveProperty('password')
    expect(db.user.findMany.mock.calls[1][0].where.isDemo).toBe(true)
  })

  it('deletes a demo account, even when a social account cannot be disconnected', async () => {
    db.user.findFirst.mockResolvedValue({ ...row(), socialAccounts: [{ id: 's1' }] })
    autopost.disconnectAccount.mockRejectedValue(new Error('down'))
    db.user.deleteMany.mockResolvedValue({ count: 1 })
    expect(await service.remove('d1', admin)).toEqual({ success: true, id: 'd1' })
    expect(autopost.disconnectAccount).toHaveBeenCalledWith('d1', 's1')
    expect(db.user.deleteMany).toHaveBeenCalledWith({ where: { id: 'd1', isDemo: true } })
  })

  describe('keywords after creation', () => {
    const found = (over: any = {}) => ({ role: 'USER', demoExpiresAt: new Date(Date.now() + DAY), ...over })

    it('sets them, and updates them again', async () => {
      db.user.updateMany.mockResolvedValue({ count: 1 })
      db.user.findFirst.mockResolvedValue(found())
      db.searchProfile.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ user: { role: 'USER' } })
      db.user.findUniqueOrThrow.mockResolvedValue(row({ watcherKeywords: ['seo'] }))
      expect((await service.setKeywords('d1', [' SEO '], admin)).keywords).toEqual(['seo'])
      expect(searchProfiles.syncAutoProfile).not.toHaveBeenCalled()
      await service.setKeywords('d1', ['logo design'], admin)
      expect(db.user.updateMany.mock.calls.map((c: any) => c[0].data.watcherKeywords)).toEqual([['seo'], ['logo design']])
      // Lead Finder was already opened: its profile follows the new keywords.
      expect(searchProfiles.syncAutoProfile).toHaveBeenCalledTimes(1)
    })

    it('refuses normal users, expired demos, running and used searches', async () => {
      db.user.findFirst.mockResolvedValueOnce(null)
      await expect(service.setKeywords('real', ['seo'], admin)).rejects.toThrow('not found')
      db.user.findFirst.mockResolvedValueOnce(found({ demoExpiresAt: new Date(0) }))
      await expect(service.setKeywords('d1', ['seo'], admin)).rejects.toThrow('expired')
      db.user.findFirst.mockResolvedValue(found())
      leadFinder.settleDemoSearch.mockResolvedValueOnce('running')
      await expect(service.setKeywords('d1', ['seo'], admin)).rejects.toThrow('running')
      expect(db.user.updateMany).not.toHaveBeenCalled()
      db.user.updateMany.mockResolvedValue({ count: 0 })
      await expect(service.setKeywords('d1', ['seo'], admin)).rejects.toThrow('already used')
      await expect(service.setKeywords('d1', ['  '], admin)).rejects.toThrow('at least 1')
    })
  })

  describe('business analysis', () => {
    const ai = { summary: 'A bakery.', targetAudiences: ['Couples'], keywords: ['wedding cakes'], changeSummary: null }
    const text = 'We bake custom wedding cakes for couples in Pune.'
    const snapshot = { url: 'https://old.com', summary: 'Old', audience: ['X'], keywords: ['web design'], lastCheckedAt: new Date() }

    beforeEach(() => {
      watcher.analyze = jest.fn().mockResolvedValue(ai)
      watcher.extractContent = jest.fn().mockResolvedValue('page text')
      db.user.findFirst.mockResolvedValue({ role: 'USER', demoExpiresAt: new Date(Date.now() + DAY) })
      db.user.findUniqueOrThrow.mockResolvedValue(row({ watcherKeywords: null }))
      db.user.updateMany.mockResolvedValue({ count: 1 })
      db.$transaction.mockImplementation((fn: any) => fn(db))
    })
    const saved = () => db.user.updateMany.mock.calls[0][0].data

    it('saves a website analysis in the client account and returns it', async () => {
      db.user.findUniqueOrThrow.mockResolvedValueOnce(row({ watcherKeywords: null })).mockResolvedValueOnce(
        row({ watcherSource: 'WEBSITE', watcherWebsite: snapshot.url, websiteSnapshots: [snapshot] }))
      db.searchProfile.findFirst.mockResolvedValue({ user: { role: 'USER' } })
      const res = await service.analyse('d1', { website: 'bakery.com/about' }, admin)
      expect(saved()).toEqual({ watcherSource: 'WEBSITE', watcherWebsite: 'https://bakery.com', watcherKeywords: ['wedding cakes'] })
      expect(db.websiteSnapshot.upsert.mock.calls[0][0].create).toMatchObject({ userId: 'd1', url: 'https://bakery.com', content: 'page text', summary: 'A bakery.' })
      expect(res.analysis).toMatchObject({ source: 'WEBSITE', website: 'https://old.com', suggestedKeywords: ['web design'] })
      expect(searchProfiles.syncAutoProfile).toHaveBeenCalledWith({ id: 'd1', role: 'USER', isDemo: true })
    })

    it('saves a description analysis', async () => {
      await service.analyse('d1', { description: text }, admin)
      expect(saved()).toMatchObject({ watcherSource: 'DESCRIPTION', watcherWebsite: null })
      expect(db.businessDescription.upsert.mock.calls[0][0].create).toMatchObject({ userId: 'd1', description: text })
      expect(watcher.extractContent).not.toHaveBeenCalled()
    })

    it('keeps chosen keywords, replaces untouched suggestions', async () => {
      const old = { watcherSource: 'WEBSITE', watcherWebsite: snapshot.url, websiteSnapshots: [snapshot] }
      db.user.findUniqueOrThrow.mockResolvedValue(row({ ...old, watcherKeywords: ['seo'] }))
      await service.analyse('d1', { description: text }, admin)
      expect(saved()).not.toHaveProperty('watcherKeywords')
      db.user.updateMany.mockClear()
      db.user.findUniqueOrThrow.mockResolvedValue(row({ ...old, watcherKeywords: ['web design'] }))
      await service.analyse('d1', { description: text }, admin)
      expect(saved().watcherKeywords).toEqual(['wedding cakes'])
    })

    it('refuses bad input, normal users and used searches before any paid call', async () => {
      await expect(service.analyse('d1', {}, admin)).rejects.toThrow('not both')
      await expect(service.analyse('d1', { website: 'a.com', description: text }, admin)).rejects.toThrow('not both')
      await expect(service.analyse('d1', { website: 'nonsense' }, admin)).rejects.toThrow('valid website')
      db.user.findUnique.mockResolvedValueOnce({ demoSearchedAt: new Date() })
      await expect(service.analyse('d1', { website: 'a.com' }, admin)).rejects.toThrow('already used')
      db.user.findFirst.mockResolvedValueOnce(null)
      await expect(service.analyse('real', { website: 'a.com' }, admin)).rejects.toThrow('not found')
      expect(watcher.extractContent).not.toHaveBeenCalled()
      expect(watcher.analyze).not.toHaveBeenCalled()
    })

    it('saves nothing when the site cannot be read or a search starts meanwhile', async () => {
      watcher.extractContent.mockRejectedValueOnce(new Error('blocked'))
      await expect(service.analyse('d1', { website: 'a.com' }, admin)).rejects.toThrow('blocked')
      leadFinder.settleDemoSearch.mockResolvedValueOnce('idle').mockResolvedValueOnce('running')
      await expect(service.analyse('d1', { website: 'a.com' }, admin)).rejects.toThrow('running')
      expect(db.user.updateMany).not.toHaveBeenCalled()
      expect(db.websiteSnapshot.upsert).not.toHaveBeenCalled()
    })
  })

  it('refuses to delete a normal user', async () => {
    db.user.findFirst.mockResolvedValue(null)
    await expect(service.remove('real-user', admin)).rejects.toThrow('Demo account not found')
    expect(db.user.findFirst.mock.calls[0][0].where).toEqual({ id: 'real-user', isDemo: true })
    expect(db.user.deleteMany).not.toHaveBeenCalled()
  })
})

describe('3-day limit', () => {
  const past = new Date(Date.now() - 1000)
  const future = new Date(Date.now() + DAY)

  const guard = async (dbUser: any) => {
    db.user.findUnique.mockResolvedValue(dbUser)
    const request: any = { headers: { authorization: 'Bearer t' } }
    const g = new AuthGuard({ verify: () => ({ sub: 'u1', email: 'e', role: 'USER' }) } as any)
    await g.canActivate({ switchToHttp: () => ({ getRequest: () => request }) } as any)
    return request.user
  }

  it('the guard leaves normal users exactly as before', async () => {
    expect(await guard({ isActive: true, isDemo: false, demoExpiresAt: null })).toEqual({ id: 'u1', email: 'e', role: 'USER' })
  })
  it('the guard allows a demo inside 3 days and blocks it after', async () => {
    expect(await guard({ isActive: true, isDemo: true, demoExpiresAt: future })).toMatchObject({ isDemo: true })
    await expect(guard({ isActive: true, isDemo: true, demoExpiresAt: past })).rejects.toMatchObject({ status: 401 })
  })

  const auth = (user: any) => {
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(user), update: jest.fn().mockResolvedValue(user) } }
    const redis = { getClient: () => ({ get: async () => null, set: jest.fn(), del: jest.fn() }) }
    const jwt = { sign: () => 'new', verify: () => ({ sub: 'u1' }) }
    return new AuthService(prisma as any, jwt as any, redis as any, {} as any, {} as any, { log: jest.fn() } as any, {} as any)
  }
  const account = async (over: any) => ({ id: 'u1', email: 'e', role: 'USER', createdAt: new Date(0), refreshToken: 'r', password: await bcrypt.hash('pw', 4), ...over })

  it('login and token refresh stop after expiry', async () => {
    const service = auth(await account({ isDemo: true, demoExpiresAt: past }))
    await expect(service.login('e', 'pw')).rejects.toThrow('demo account has expired')
    await expect(service.login('e', 'bad')).rejects.toThrow('Invalid email or password')
    await expect(service.refreshToken('r')).rejects.toThrow('demo account has expired')
  })
  it('login and token refresh work for normal users and active demos', async () => {
    for (const over of [{ isDemo: false, demoExpiresAt: null }, { isDemo: true, demoExpiresAt: future }]) {
      const service = auth(await account(over))
      expect(await service.login('e', 'pw')).toMatchObject({ accessToken: 'new' })
      expect(await service.refreshToken('r')).toMatchObject({ accessToken: 'new' })
    }
  })
})

it('emails normal users but never demo addresses', async () => {
  const brevo: any = new BrevoService({ get: () => 'x' } as any, { recordServiceError: jest.fn() } as any)
  brevo.apiInstance = { sendTransacEmail: jest.fn() }
  await brevo.sendWelcomeEmail('demo-x@demo.shoutlyai.com', 'D')
  expect(brevo.apiInstance.sendTransacEmail).not.toHaveBeenCalled()
  await brevo.sendWelcomeEmail('real@example.com', 'R')
  expect(brevo.apiInstance.sendTransacEmail).toHaveBeenCalledTimes(1)
})
