import { Injectable, Logger } from '@nestjs/common'
import { Cron, CronExpression } from '@nestjs/schedule'
import { prisma } from '../lib/prisma'
import { RedisService } from '../common/redis/redis.service'
import { ApifyService } from '../lib/apify/apify.service'
import { AlertService } from './alert.service'
import { getDeepseekBalance } from './deepseek-balance'
import { MonitoringService } from './monitoring.service'
import { PublishQueueService } from './publish-queue.service'
import { captureError } from './sentry'
import {
  APIFY_CREDIT_LOW_THROTTLE_MS,
  APIFY_CREDIT_WARN_RATIO,
  CREDIT_CHECK_MS,
  CREDIT_ENDED_THROTTLE_MS,
  CRON_HEARTBEATS,
  CronName,
  DEEPSEEK_CREDIT_LOW_THROTTLE_MS,
  DEEPSEEK_LOW_BALANCE_USD,
  EXTERNAL_SERVICES,
  ExternalService,
  QUEUE_BACKLOG_THRESHOLD,
  REDIS_KEYS,
  SERVICE_ERROR_THRESHOLD,
  STUCK_POSTING_MS,
  UNLINKED_PAYMENT_MS,
} from './monitoring.constants'

const ids = (rows: { id: string }[]) => rows.map((r) => r.id.slice(0, 8)).join(', ')

// Runs the alert rules every 5 minutes. Each rule is independent: one failing
// rule is reported to Sentry and the others still run.
@Injectable()
export class WatchdogService {
  private readonly logger = new Logger(WatchdogService.name)

  constructor(
    private readonly alerts: AlertService,
    private readonly monitoring: MonitoringService,
    private readonly publishQueue: PublishQueueService,
    private readonly redisService: RedisService,
    private readonly apify: ApifyService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async run() {
    const rules: [string, () => Promise<void>][] = [
      ['failed-posts', () => this.checkFailedPosts()],
      ['stuck-posting', () => this.checkStuckPosts()],
      ['queue-backlog', () => this.checkQueueBacklog()],
      ['cron-heartbeats', () => this.checkCronHeartbeats()],
      ['unlinked-payments', () => this.checkUnlinkedPayments()],
      ['service-errors', () => this.checkServiceErrors()],
    ]
    for (const [name, rule] of rules) {
      try {
        await rule()
      } catch (err) {
        this.logger.error(`Watchdog rule ${name} failed: ${(err as Error).message}`)
        captureError(err, 'watchdog', { rule: name })
      }
    }
  }

  // Rule 1: posts that ended up FAILED (after all retries) since the last run.
  private async checkFailedPosts() {
    const client = this.redisService.getClient()
    const now = new Date()
    const last = await client.get(REDIS_KEYS.lastFailedPostsCheck)
    await client.set(REDIS_KEYS.lastFailedPostsCheck, String(now.getTime()))
    // First run: start counting from now instead of alerting on old failures.
    if (!last) return

    const failed = await prisma.calendarPost.findMany({
      where: { status: 'FAILED', updatedAt: { gt: new Date(Number(last)), lte: now } },
      select: { id: true },
      take: 50,
    })
    if (!failed.length) return

    await this.alerts.notify({
      key: 'failed-posts',
      severity: 'warning',
      title: `${failed.length} scheduled post${failed.length === 1 ? '' : 's'} failed to publish`,
      details: [`Post ids: ${ids(failed)}`, 'Failed after all retries. The error for each is on the admin monitoring page.'],
    })
  }

  // Rule 2: posts claimed for publishing but never finished.
  private async checkStuckPosts() {
    const stuck = await prisma.calendarPost.findMany({
      where: { status: 'POSTING', updatedAt: { lt: new Date(Date.now() - STUCK_POSTING_MS) } },
      select: { id: true, updatedAt: true },
      orderBy: { updatedAt: 'asc' },
      take: 50,
    })
    if (!stuck.length) return

    const oldestMin = Math.round((Date.now() - stuck[0].updatedAt.getTime()) / 60000)
    await this.alerts.notify({
      key: 'stuck-posting',
      severity: 'critical',
      title: `${stuck.length} post${stuck.length === 1 ? '' : 's'} stuck in POSTING for over 15 minutes`,
      details: [
        `Oldest: ${oldestMin} min. Post ids: ${ids(stuck)}`,
        'Likely cause: the queue or worker is not running. They can be reset from the admin monitoring page.',
      ],
    })
  }

  // Rule 3: jobs piling up in the publishing queue.
  private async checkQueueBacklog() {
    const counts = await this.publishQueue.getCounts()
    if ((counts.waiting ?? 0) <= QUEUE_BACKLOG_THRESHOLD) return

    await this.alerts.notify({
      key: 'queue-backlog',
      severity: 'critical',
      title: `${counts.waiting} jobs waiting in the publishing queue`,
      details: [`Active: ${counts.active ?? 0}, failed: ${counts.failed ?? 0}`, 'The worker may be stuck or too slow.'],
    })
  }

  // Rule 4: a cron that has stopped running.
  private async checkCronHeartbeats() {
    const heartbeats = await this.monitoring.getHeartbeats()
    for (const name of Object.keys(CRON_HEARTBEATS) as CronName[]) {
      const lastRunAt = heartbeats[name]
      if (!this.monitoring.isCronStale(name, lastRunAt)) continue

      await this.alerts.notify({
        key: `cron-stale:${name}`,
        severity: 'critical',
        title: `Scheduled job stopped: ${CRON_HEARTBEATS[name].label}`,
        details: [lastRunAt ? `Last successful run: ${new Date(lastRunAt).toISOString()}` : 'No successful run since the server started.'],
      })
    }
  }

  // Rule 5: paid for, but no plan was created.
  private async checkUnlinkedPayments() {
    const unlinked = await prisma.payment.findMany({
      where: { status: 'PAID', subscriptionId: null, paidAt: { lt: new Date(Date.now() - UNLINKED_PAYMENT_MS) } },
      select: { id: true },
      take: 50,
    })
    if (!unlinked.length) return

    await this.alerts.notify({
      key: 'unlinked-payments',
      severity: 'critical',
      title: `${unlinked.length} paid payment${unlinked.length === 1 ? ' has' : 's have'} no plan`,
      details: [`Payment ids: ${ids(unlinked)}`, 'The customer paid but no subscription was created. Check the Razorpay webhook.'],
    })
  }

  // Rules 6 and 7: an outside service failing repeatedly. Brevo is critical
  // because it also sends OTP codes; while it's failing this email may not arrive.
  private async checkServiceErrors() {
    const counts = await this.monitoring.getServiceErrorCounts()
    const creditChecks: [ExternalService, (checkNow: boolean) => Promise<boolean>][] = [
      ['apify', (checkNow) => this.checkApifyCredit(checkNow)],
      ['deepseek', (checkNow) => this.checkDeepseekCredit(checkNow)],
      ['openai', () => this.checkOpenaiCredit()],
    ]
    const creditEnded = new Set<ExternalService>()
    for (const [service, check] of creditChecks) {
      try {
        if (await check(counts[service] >= SERVICE_ERROR_THRESHOLD)) creditEnded.add(service)
      } catch (err) {
        this.logger.error(`Could not check ${service} credit: ${(err as Error).message}`)
        captureError(err, 'watchdog', { rule: `${service}-credit` })
      }
    }

    for (const service of EXTERNAL_SERVICES) {
      const count = counts[service]
      if (count < SERVICE_ERROR_THRESHOLD) continue
      // The "credit has ended" alert already explains these errors.
      if (creditEnded.has(service)) continue
      const lastError = await this.monitoring.getLastServiceError(service)

      await this.alerts.notify({
        key: `service-errors:${service}`,
        severity: service === 'brevo' ? 'critical' : 'warning',
        title: `${count} ${service} errors in the last 15 minutes`,
        details:
          service === 'brevo'
            ? ['Emails (including login codes) may not be sending. Check the Brevo dashboard, e.g. authorised IPs.']
            : [
                `Requests to ${service} are failing. Check the service status and API key.`,
                ...(lastError ? [`Last error: ${lastError}`] : []),
              ],
      })
    }
  }

  // Rule 8: Apify credit almost finished, or finished. Checked every 30
  // minutes, and right away when Apify is failing. Returns true if it ended.
  private async checkApifyCredit(checkNow: boolean): Promise<boolean> {
    if (!(await this.creditCheckDue('apify')) && !checkNow) return false

    const credit = await this.apify.getCredit()
    if (!credit) return false

    const { usedUsd, limitUsd, resetsAt } = credit
    const amounts = `$${usedUsd.toFixed(2)} of $${limitUsd.toFixed(2)} used`
    const resetDay = resetsAt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

    // The limit is part of the key, so raising it starts fresh alerts.
    if (usedUsd >= limitUsd) {
      await this.alerts.notify({
        key: `apify-credit-ended:${limitUsd}`,
        severity: 'critical',
        title: `Apify credit has ended: ${amounts}`,
        details: [
          `Lead Finder can't find new leads until you add credit (or raise the limit) in Apify, or it resets on ${resetDay}.`,
          'Where: Apify Console, Billing.',
        ],
        throttleMs: CREDIT_ENDED_THROTTLE_MS,
      })
      return true
    }

    if (usedUsd >= limitUsd * APIFY_CREDIT_WARN_RATIO) {
      await this.alerts.notify({
        key: `apify-credit-low:${resetsAt.toISOString().slice(0, 10)}:${limitUsd}`,
        severity: 'warning',
        title: `Apify credit is almost finished: ${amounts}`,
        details: [`It resets on ${resetDay}. If it ends before then, Lead Finder will stop finding new leads.`, 'Where: Apify Console, Billing.'],
        throttleMs: APIFY_CREDIT_LOW_THROTTLE_MS,
      })
    }
    return false
  }

  // Rule 9: DeepSeek credit almost finished, or finished. "Finished" comes from
  // a failed request (seen within 5 minutes) or the balance (every 30 minutes).
  private async checkDeepseekCredit(checkNow: boolean): Promise<boolean> {
    let ended = await this.monitoring.reportedCreditEnded('deepseek')

    if (!ended && ((await this.creditCheckDue('deepseek')) || checkNow)) {
      const balance = await getDeepseekBalance()
      if (balance && !balance.available) ended = true
      else if (balance?.usd != null) {
        if (balance.usd >= DEEPSEEK_LOW_BALANCE_USD) await this.alerts.clear('deepseek-credit-low')
        else {
          await this.alerts.notify({
            key: 'deepseek-credit-low',
            severity: 'warning',
            title: `DeepSeek credit is almost finished: $${balance.usd.toFixed(2)} left`,
            details: [
              'If it ends, Lead Finder, Website Analysis, the chatbots and post text will stop working.',
              'Where: platform.deepseek.com, Top up.',
            ],
            throttleMs: DEEPSEEK_CREDIT_LOW_THROTTLE_MS,
          })
        }
      }
    }
    if (!ended) return false

    await this.alerts.notify({
      key: 'credit-ended:deepseek',
      severity: 'critical',
      title: 'DeepSeek credit has ended',
      details: [
        'Lead Finder, Website Analysis, the chatbots and post text will not work until you add credit.',
        'Where: platform.deepseek.com, Top up.',
      ],
      throttleMs: CREDIT_ENDED_THROTTLE_MS,
    })
    return true
  }

  // Rule 10: OpenAI credit finished. Its API can't tell us the balance, so this
  // is only known once a request is refused; there is no early warning.
  private async checkOpenaiCredit(): Promise<boolean> {
    if (!(await this.monitoring.reportedCreditEnded('openai'))) return false

    await this.alerts.notify({
      key: 'credit-ended:openai',
      severity: 'critical',
      title: 'OpenAI credit has ended',
      details: [
        'The chatbot cannot search its knowledge until you add credit, or raise the monthly budget if that was reached.',
        'Where: platform.openai.com, Settings, Billing.',
      ],
      throttleMs: CREDIT_ENDED_THROTTLE_MS,
    })
    return true
  }

  // True once every 30 minutes per service.
  private async creditCheckDue(service: ExternalService): Promise<boolean> {
    const first = await this.redisService
      .getClient()
      .set(REDIS_KEYS.creditCheck(service), '1', { NX: true, PX: CREDIT_CHECK_MS })
    return !!first
  }
}
