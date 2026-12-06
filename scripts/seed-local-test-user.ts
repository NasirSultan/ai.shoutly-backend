/**
 * Local testing only: creates (or refreshes) one test account with Lead Finder
 * access, without the sign-up emails. Credentials go in .env (gitignored):
 *
 *   LOCAL_TEST_EMAIL=...@shoutly.test     (.test can never receive mail)
 *   LOCAL_TEST_PASSWORD=...               (generated on first run)
 *
 *   npx ts-node --transpile-only scripts/seed-local-test-user.ts
 *   npx ts-node --transpile-only scripts/seed-local-test-user.ts --remove   # deletes the account and its data
 *
 * The subscription is a free 30-day BUSINESS plan (amount 0), only so Lead
 * Finder unlocks. Never run against production with real users watching
 * revenue numbers without removing it afterwards.
 */
import * as bcrypt from 'bcrypt'
import { randomBytes } from 'crypto'
import { appendFileSync, readFileSync } from 'fs'
import { prisma } from '../src/lib/prisma'

const ENV_FILE = '.env'

function credentials() {
  const env = readFileSync(ENV_FILE, 'utf8')
  const read = (k: string) => new RegExp(`^${k}=(.*)$`, 'm').exec(env)?.[1]?.trim()
  let email = read('LOCAL_TEST_EMAIL')
  let password = read('LOCAL_TEST_PASSWORD')
  if (!email || !password) {
    email = 'local-tester@shoutly.test'
    password = `Lt-${randomBytes(9).toString('base64url')}9!`
    appendFileSync(ENV_FILE, `\n# Local test account (scripts/seed-local-test-user.ts)\nLOCAL_TEST_EMAIL=${email}\nLOCAL_TEST_PASSWORD=${password}\n`)
  }
  return { email, password }
}

async function main() {
  const { email, password } = credentials()

  if (process.argv.includes('--remove')) {
    const removed = await prisma.user.deleteMany({ where: { email } })
    console.log(removed.count ? `Removed ${email} and its data.` : `${email} does not exist.`)
    return
  }

  const user = await prisma.user.upsert({
    where: { email },
    create: { email, name: 'Local Tester', password: await bcrypt.hash(password, 10), timezone: 'Asia/Kolkata' },
    update: { password: await bcrypt.hash(password, 10), isActive: true },
    select: { id: true, email: true },
  })

  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
  const sub = await prisma.subscription.findFirst({ where: { userId: user.id, plan: 'BUSINESS' } })
  if (sub) {
    await prisma.subscription.update({ where: { id: sub.id }, data: { isActive: true, isTrial: false, expiresAt } })
  } else {
    await prisma.subscription.create({
      data: { userId: user.id, plan: 'BUSINESS', billing: 'MONTHLY', amount: 0, currency: 'INR', isTrial: false, isActive: true, expiresAt },
    })
  }
  console.log(`Ready: ${user.email} (user ${user.id.slice(0, 8)}…), BUSINESS until ${expiresAt.toISOString().slice(0, 10)}. Password is in .env.`)
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
