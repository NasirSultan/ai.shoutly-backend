import { GoogleService } from './google.service'

jest.mock('../../subscription/trial', () => ({ startTrialIfNew: jest.fn().mockResolvedValue(undefined) }))

describe('GoogleService.loginWithGoogle', () => {
  const user = {
    id: 'u1', name: 'Ann', email: 'ann@example.com', role: 'USER', createdAt: new Date(),
    password: 'hash', otp: '123456', refreshToken: 'old', twoFactorSecret: 'secret',
  }
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue({ id: 'u1' }),
      upsert: jest.fn().mockResolvedValue(user),
      update: jest.fn(async ({ data }) => ({ ...user, ...data })),
    },
  }
  const jwt = { sign: jest.fn((_claims, opts: { expiresIn: number }) => `token-${opts.expiresIn}`) }
  const service = new GoogleService(prisma as never, jwt as never, { emit: jest.fn() } as never)

  beforeEach(() => {
    jest.spyOn(service, 'verifyGoogleToken').mockResolvedValue({ email: user.email, name: user.name } as never)
  })

  it('gives a 7-day token and a saved 30-day refresh token, like email login', async () => {
    const res = await service.loginWithGoogle('id-token')
    expect(res.token).toBe(`token-${7 * 24 * 60 * 60}`)
    expect(res.accessToken).toBe(res.token)
    expect(res.refreshToken).toBe(`token-${30 * 24 * 60 * 60}`)
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { refreshToken: res.refreshToken } })
  })

  it('never returns the password hash, OTP, refresh token or 2FA secret in user', async () => {
    const { user: out } = await service.loginWithGoogle('id-token')
    for (const key of ['password', 'otp', 'refreshToken', 'twoFactorSecret']) expect(out).not.toHaveProperty(key)
    expect(out).toMatchObject({ id: 'u1', email: user.email })
  })
})
