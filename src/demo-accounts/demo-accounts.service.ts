import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import * as bcrypt from 'bcrypt'
import { randomInt } from 'crypto'
import { addDays } from 'date-fns'
import { AuditActor, AuditLogService } from '../audit-log/audit-log.service'
import { LeadFinderService } from '../lead-finder/lead-finder.service'
import { prisma } from '../lib/prisma'
import { AutopostService } from '../outstand/autopost.service'
import { SearchProfilesService } from '../search-profiles/search-profiles.service'
import { readKeywords, USER_KEYWORD_MAX } from '../website-watcher/website-watcher.util'
import { DEMO_DAYS, DEMO_EMAIL_DOMAIN, DEMO_MAX_LEADS, isDemoExpired } from './demo'
import { CreateDemoAccountDto } from './dto/create-demo-account.dto'
import { ListDemoAccountsDto } from './dto/list-demo-accounts.dto'

// No 0/O, 1/l/I: the admin may read these out to the client.
const LETTERS = 'abcdefghjkmnpqrstuvwxyz'
const PASSWORD_CHARS = `${LETTERS}ABCDEFGHJKMNPQRSTUVWXYZ23456789`
const EMAIL_CHARS = `${LETTERS}23456789`

const randomText = (chars: string, length: number) =>
  Array.from({ length }, () => chars[randomInt(chars.length)]).join('')

const demoSelect = {
  id: true,
  name: true,
  email: true,
  isDemo: true,
  createdAt: true,
  demoExpiresAt: true,
  demoSearchedAt: true,
  watcherKeywords: true,
  _count: { select: { finderLeads: true } },
} satisfies Prisma.UserSelect

type DemoUser = Prisma.UserGetPayload<{ select: typeof demoSelect }>

@Injectable()
export class DemoAccountsService {
  private readonly logger = new Logger(DemoAccountsService.name)

  constructor(
    private readonly leadFinder: LeadFinderService,
    private readonly searchProfiles: SearchProfilesService,
    private readonly autopost: AutopostService,
    private readonly auditLog: AuditLogService,
  ) {}

  /** The password is only in this response: the database keeps its hash. */
  async create(dto: CreateDemoAccountDto, actor: AuditActor, ip?: string) {
    const password = randomText(PASSWORD_CHARS, 12)
    const hashed = await bcrypt.hash(password, 10)
    const now = new Date()
    const expiresAt = addDays(now, DEMO_DAYS)
    const keywords = readKeywords(dto.keywords, USER_KEYWORD_MAX)

    const user = await prisma.user.create({
      data: {
        name: dto.name?.trim() || 'Demo account',
        email: `demo-${randomText(EMAIL_CHARS, 10)}@${DEMO_EMAIL_DOMAIN}`,
        password: hashed,
        isDemo: true,
        createdAt: now,
        demoExpiresAt: expiresAt,
        ...(keywords ? { watcherKeywords: keywords } : {}),
        // A free Business plan that ends with the demo. Having it also means
        // the first login doesn't start the normal 7-day trial.
        subscriptions: { create: { plan: 'BUSINESS', amount: 0, isTrial: false, startedAt: now, expiresAt } },
      },
      select: demoSelect,
    })

    this.auditLog.log({
      actor,
      action: 'DEMO_ACCOUNT_CREATED',
      targetType: 'User',
      targetId: user.id,
      after: { email: user.email, expiresAt: expiresAt.toISOString() },
      ip,
    })
    return { ...this.toItem(user), password }
  }

  async list(query: ListDemoAccountsDto) {
    const page = query.page ?? 1
    const limit = query.limit ?? 20
    const now = new Date()

    await this.settleFinishedSearches()

    const where: Prisma.UserWhereInput = {
      isDemo: true,
      ...(query.status === 'ACTIVE' ? { demoExpiresAt: { gt: now } } : {}),
      ...(query.status === 'EXPIRED' ? { demoExpiresAt: { lte: now } } : {}),
      ...(query.searchStatus === 'DONE' ? { demoSearchedAt: { not: null } } : {}),
      ...(query.searchStatus === 'PENDING' ? { demoSearchedAt: null } : {}),
    }
    const [total, users] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        select: demoSelect,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ])
    return {
      data: users.map((u) => this.toItem(u)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) || 1 },
    }
  }

  /** Sets or replaces the keywords of an active demo whose search isn't used yet. */
  async setKeywords(id: string, rawKeywords: string[], actor: AuditActor, ip?: string) {
    const keywords = readKeywords(rawKeywords, USER_KEYWORD_MAX)
    if (!keywords) throw new BadRequestException('Keep at least 1 keyword.')

    const demo = await prisma.user.findFirst({
      where: { id, isDemo: true },
      select: { role: true, demoExpiresAt: true, searchProfiles: { where: { auto: true }, select: { id: true } } },
    })
    if (!demo) throw new NotFoundException('Demo account not found')
    if (isDemoExpired({ isDemo: true, demoExpiresAt: demo.demoExpiresAt })) {
      throw new ConflictException('This demo account has expired.')
    }

    const demoUser = { id, role: demo.role, isDemo: true }
    if ((await this.leadFinder.settleDemoSearch(demoUser)) === 'running') {
      throw new ConflictException("The client's lead search is running. Try again when it finishes.")
    }
    // Checked in the update itself: the search may have just been counted.
    const { count } = await prisma.user.updateMany({
      where: { id, isDemo: true, demoSearchedAt: null },
      data: { watcherKeywords: keywords },
    })
    if (!count) throw new ConflictException('The demo search is already used, so keywords can no longer be changed.')

    // The client may have Lead Finder open already: make their next search use
    // the new keywords. If this fails, reopening Lead Finder does the same.
    if (demo.searchProfiles.length) {
      await this.searchProfiles
        .syncAutoProfile(demoUser)
        .catch((err) => this.logger.warn(`Demo ${id}: could not refresh the search profile: ${(err as Error).message}`))
    }

    this.auditLog.log({
      actor,
      action: 'DEMO_ACCOUNT_KEYWORDS_UPDATED',
      targetType: 'User',
      targetId: id,
      after: { keywords },
      ip,
    })
    const user = await prisma.user.findUniqueOrThrow({ where: { id }, select: demoSelect })
    return this.toItem(user)
  }

  /** Any time, active or expired. Never deletes a normal user. */
  async remove(id: string, actor: AuditActor, ip?: string) {
    const user = await prisma.user.findFirst({
      where: { id, isDemo: true },
      select: { id: true, name: true, email: true, socialAccounts: { select: { id: true } } },
    })
    if (!user) throw new NotFoundException('Demo account not found')

    // Accounts held by Outstand would stay connected there after our rows are gone.
    for (const account of user.socialAccounts) {
      try {
        await this.autopost.disconnectAccount(user.id, account.id)
      } catch (err) {
        this.logger.warn(`Demo ${user.id}: could not disconnect social account ${account.id}: ${(err as Error).message}`)
      }
    }

    // isDemo again: the client may have paid a moment ago.
    const { count } = await prisma.user.deleteMany({ where: { id, isDemo: true } })
    if (!count) throw new NotFoundException('Demo account not found')

    this.auditLog.log({
      actor,
      action: 'DEMO_ACCOUNT_DELETED',
      targetType: 'User',
      targetId: id,
      before: { name: user.name, email: user.email },
      after: null,
      ip,
    })
    return { success: true, id }
  }

  /**
   * A client who closed the page during their search isn't there to have it
   * counted, so it is counted here. Keeps "PENDING" in the list true.
   */
  private async settleFinishedSearches() {
    const waiting = await prisma.user.findMany({
      where: { isDemo: true, demoSearchedAt: null, searchProfiles: { some: {} } },
      select: { id: true, role: true },
    })
    await Promise.all(
      waiting.map((u) =>
        this.leadFinder
          .settleDemoSearch({ id: u.id, role: u.role, isDemo: true })
          .catch((err) => this.logger.warn(`Demo ${u.id}: could not check the search: ${(err as Error).message}`)),
      ),
    )
  }

  private toItem(user: DemoUser) {
    const expired = isDemoExpired(user)
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      keywords: readKeywords(user.watcherKeywords, USER_KEYWORD_MAX) ?? [],
      createdAt: user.createdAt,
      expiresAt: user.demoExpiresAt,
      status: expired ? ('EXPIRED' as const) : ('ACTIVE' as const),
      showDelete: expired,
      searchStatus: user.demoSearchedAt ? ('DONE' as const) : ('PENDING' as const),
      searchedAt: user.demoSearchedAt,
      leadsFound: user._count.finderLeads,
      maxLeads: DEMO_MAX_LEADS,
    }
  }
}
