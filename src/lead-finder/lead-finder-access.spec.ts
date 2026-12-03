const findFirst = jest.fn()
jest.mock('../lib/prisma', () => ({ prisma: { subscription: { findFirst } } }))

import { hasLeadFinderAccess } from './lead-finder-access'

describe('Lead Finder access', () => {
  // Stands in for the database: one active, non-trial, unexpired subscription.
  const onPlan = (plan: string) =>
    findFirst.mockImplementation(async ({ where }) => (where.plan.in.includes(plan) ? { expiresAt: null } : null))

  it.each(['BUSINESS', 'AUTOPILOT', 'GROWTH'])('allows %s', async (plan) => {
    onPlan(plan)
    expect(await hasLeadFinderAccess({ id: 'u' })).toBe(true)
  })

  it('blocks STARTER', async () => {
    onPlan('STARTER')
    expect(await hasLeadFinderAccess({ id: 'u' })).toBe(false)
  })

  it('blocks an expired plan', async () => {
    findFirst.mockResolvedValue({ expiresAt: new Date(0) })
    expect(await hasLeadFinderAccess({ id: 'u' })).toBe(false)
  })

  it('always allows SUPERADMIN', async () => {
    findFirst.mockResolvedValue(null)
    expect(await hasLeadFinderAccess({ id: 'u', role: 'SUPERADMIN' })).toBe(true)
  })
})
