import { Injectable, BadRequestException } from '@nestjs/common'
import { OAuth2Client } from 'google-auth-library'
import { PrismaService } from '../../lib/prisma.service'
import { JwtService } from '@nestjs/jwt'
import { EventEmitter2 } from '@nestjs/event-emitter'
import { UserSignedUpEvent } from '../../events/user-signed-up.event'
import { startTrialIfNew } from '../../subscription/trial'

const ACCESS_TOKEN_SECONDS = 7 * 24 * 60 * 60
const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60

@Injectable()
export class GoogleService {
  private client: OAuth2Client

  constructor(private prisma: PrismaService, private jwtService: JwtService, private eventEmitter: EventEmitter2) {
    this.client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID)
  }

  async verifyGoogleToken(idToken: string) {
    try {
      const ticket = await this.client.verifyIdToken({
        idToken,
        audience: process.env.GOOGLE_CLIENT_ID,
      })

      const payload = ticket.getPayload()
      if (!payload || !payload.email) {
        throw new BadRequestException('Invalid Google token')
      }

      return payload
    } catch (error) {
      throw new BadRequestException('Failed to verify Google token')
    }
  }

  async loginWithGoogle(idToken: string) {
    const payload = await this.verifyGoogleToken(idToken)
    if (!payload.email) throw new BadRequestException('Google account has no email')

    const existing = await this.prisma.user.findUnique({ where: { email: payload.email }, select: { id: true } })

    const user = await this.prisma.user.upsert({
      where: { email: payload.email },
      update: {
        name: payload.name || 'Google User',
      },
      create: {
        name: payload.name || 'Google User',
        email: payload.email,
        password: '',
      },
    })

    if (!existing) {
      this.eventEmitter.emit('user.signed-up', new UserSignedUpEvent(user.name, user.email, 'Google', new Date()))
    }

    // First login of a new user starts their 7-day free trial.
    await startTrialIfNew(user.id, user.createdAt).catch((err) =>
      console.error('Failed to start free trial:', err),
    )

    // Same session as email login: 7-day access token plus a 30-day refresh
    // token (POST /auth/refresh-token). Before this, Google sessions ended
    // after the 3-hour default.
    const claims = { sub: user.id, email: user.email, role: user.role }
    const token = this.jwtService.sign(claims, { expiresIn: ACCESS_TOKEN_SECONDS })
    const refreshToken = this.jwtService.sign(claims, { expiresIn: REFRESH_TOKEN_SECONDS })
    const updated = await this.prisma.user.update({ where: { id: user.id }, data: { refreshToken } })

    // Never send the password hash, OTP, refresh token or 2FA secret in `user`.
    const { password: _p, otp: _o, refreshToken: _r, twoFactorSecret: _t, ...safeUser } = updated
    return { user: safeUser, token, accessToken: token, refreshToken }
  }
}