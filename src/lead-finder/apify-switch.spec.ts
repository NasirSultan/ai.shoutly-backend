const users: Record<string, any> = { u1: { id: 'u1', email: 'a@x.com', leadFinderUseApify: true } }
jest.mock('../lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: async ({ where }: any) => users[where.id] ?? null,
      update: async ({ where, data }: any) => Object.assign(users[where.id], data),
    },
  },
}))

import { readApifySwitch, setApifySwitch, usesApify } from './apify-switch'

describe('Apify switch per account', () => {
  it('is on by default and for unknown users', async () => {
    expect(await usesApify('u1')).toBe(true)
    expect(await usesApify('nobody')).toBe(true)
  })

  it('admin turns it off and on again', async () => {
    expect(await setApifySwitch('u1', false)).toEqual({ userId: 'u1', email: 'a@x.com', useApify: false })
    expect(await usesApify('u1')).toBe(false)
    expect(await readApifySwitch('u1')).toMatchObject({ useApify: false })
    await setApifySwitch('u1', true)
    expect(await usesApify('u1')).toBe(true)
  })

  it('unknown user: 404', async () => {
    await expect(setApifySwitch('nobody', false)).rejects.toThrow('User not found')
  })
})
