let dbUser: any
jest.mock('../lib/prisma', () => ({ prisma: { user: { findUnique: async () => dbUser } } }))

import { AuthGuard } from './guards/auth.guard'
import { politicalUserMayOpen } from './political-user'

describe('political user', () => {
  it('may open only Public Opinion, login and own profile', () => {
    expect(politicalUserMayOpen('POST', '/api/public-opinion/searches')).toBe(true)
    expect(politicalUserMayOpen('GET', '/api/public-opinion/searches/latest?x=1')).toBe(true)
    expect(politicalUserMayOpen('POST', '/api/auth/refresh-token')).toBe(true)
    expect(politicalUserMayOpen('GET', '/api/users/me')).toBe(true)
    expect(politicalUserMayOpen('PATCH', '/api/users/password')).toBe(true)
    expect(politicalUserMayOpen('PATCH', '/api/users/me')).toBe(false)
    expect(politicalUserMayOpen('GET', '/api/lead-finder/leads')).toBe(false)
    expect(politicalUserMayOpen('GET', '/api/public-opinionx')).toBe(false)
    expect(politicalUserMayOpen('GET', '/api/users')).toBe(false)
  })

  describe('AuthGuard', () => {
    const guard = new AuthGuard({ verify: () => ({ sub: 'u1', email: 'a@x.com', role: tokenRole }) } as any)
    let tokenRole: string
    const open = (method: string, url: string) => {
      const request: any = { headers: { authorization: 'Bearer t' }, method, originalUrl: url }
      const ctx: any = { switchToHttp: () => ({ getRequest: () => request }) }
      return guard.canActivate(ctx).then(() => request.user)
    }

    it('lets a political user into Public Opinion and refuses the rest with 403', async () => {
      tokenRole = 'USER'
      dbUser = { isActive: true, role: 'POLITICAL_USER' } // made political after this login
      expect(await open('GET', '/api/public-opinion/searches')).toMatchObject({ role: 'POLITICAL_USER' })
      await expect(open('GET', '/api/lead-finder/leads')).rejects.toMatchObject({ status: 403, message: 'Your account can only use Public Opinion.' })
    })

    it('a user no longer political is let through at once', async () => {
      tokenRole = 'POLITICAL_USER'
      dbUser = { isActive: true, role: 'USER' }
      expect(await open('GET', '/api/lead-finder/leads')).toMatchObject({ role: 'USER' })
    })

    it('other users are not affected', async () => {
      tokenRole = 'SUPERADMIN'
      dbUser = { isActive: true, role: 'SUPERADMIN' }
      expect(await open('GET', '/api/lead-finder/leads')).toMatchObject({ role: 'SUPERADMIN' })
    })
  })
})
