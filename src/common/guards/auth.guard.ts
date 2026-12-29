import { Injectable, CanActivate, ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { prisma } from '../../lib/prisma'
import { isDemoExpired } from '../../demo-accounts/demo'
import { POLITICAL_USER, politicalUserMayOpen } from '../political-user'

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private jwtService: JwtService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest()
    const authHeader = request.headers.authorization
    if (!authHeader) throw new UnauthorizedException('No token provided')

    const token = authHeader.split(' ')[1]
    if (!token) throw new UnauthorizedException('Token malformed')

    try {
      const payload = this.jwtService.verify(token)
      if (!payload.sub || payload.purpose === '2fa_pending') {
        throw new UnauthorizedException('Full authentication required')
      }
      const user = await prisma.user.findUnique({
        where: { id: payload.sub },
        select: { isActive: true, isDemo: true, demoExpiresAt: true, role: true },
      })
      if (!user?.isActive) throw new UnauthorizedException('Account is inactive')
      if (isDemoExpired(user)) throw new UnauthorizedException('Demo account expired')
      // dynamically add user to request. Becoming (or stopping being) a
      // political user counts at once, not from the next login.
      const political = user.role === POLITICAL_USER || payload.role === POLITICAL_USER
      request.user = {
        id: payload.sub,
        email: payload.email,
        role: political ? user.role : payload.role,
        // Only set for demo accounts (src/demo-accounts)
        ...(user.isDemo ? { isDemo: true, demoExpiresAt: user.demoExpiresAt } : {}),
      }
    } catch (err) {
      throw new UnauthorizedException('Invalid token')
    }
    // Outside the try: a 403, not "Invalid token".
    if (request.user.role === POLITICAL_USER && !politicalUserMayOpen(request.method, request.originalUrl ?? request.url)) {
      throw new ForbiddenException('Your account can only use Public Opinion.')
    }
    return true
  }
}
