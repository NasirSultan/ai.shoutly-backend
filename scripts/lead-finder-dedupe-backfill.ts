/**
 * One-time: applies the new dedupe key (contact details ignored, see
 * src/lead-finder/spam.ts) to posts and leads stored before it, then marks
 * possible spam.
 *
 *   npx ts-node --transpile-only scripts/lead-finder-dedupe-backfill.ts          # dry run, changes nothing
 *   npx ts-node --transpile-only scripts/lead-finder-dedupe-backfill.ts --apply  # needs add_lead_finder_spam.sql first
 *
 * If ts-node complains about resolvePackageJsonExports, prefix the command with
 *   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node","resolvePackageJsonExports":false}'
 *
 * Safe to run again: leads already set aside as copies are skipped.
 *
 * When a user has several leads that are now copies of one post, the one they
 * worked on is kept (replied, then with a reply written, then the oldest) and
 * the others are set to DISMISSED with a "|dup|" key. Nothing is deleted.
 */
import { FinderLeadStatus } from '@prisma/client'
import { prisma } from '../src/lib/prisma'
import { buildDedupeKey } from '../src/lead-finder/query-key'
import { spamReasonFor } from '../src/lead-finder/spam'
import { refreshSpamGroups } from '../src/lead-finder/spam-groups'

const apply = process.argv.includes('--apply')

interface LeadRow {
  id: string
  userId: string
  rawPostId: string
  dedupeKey: string
  status: FinderLeadStatus
  reply: string | null
  createdAt: Date
}

/** Replied first, then a lead with a reply written, then NEW before DISMISSED, then the oldest. */
function keeperFirst(a: LeadRow, b: LeadRow): number {
  const rank = (l: LeadRow) => (l.status === 'REPLIED' ? 0 : l.reply ? 1 : l.status === 'NEW' ? 2 : 3)
  return rank(a) - rank(b) || a.createdAt.getTime() - b.createdAt.getTime()
}

async function main() {
  // Only columns that exist before the new migrations, so the dry run works on any database.
  const posts = await prisma.socialRawPost.findMany({
    select: { id: true, platform: true, externalId: true, author: true, title: true, body: true, dedupeKey: true },
  })
  const newKey = new Map(posts.map((p) => [p.id, buildDedupeKey(p.platform, p.externalId, p.author, p.title, p.body)]))
  const changedPosts = posts.filter((p) => newKey.get(p.id) !== p.dedupeKey)

  const groups = new Map<string, typeof posts>()
  for (const p of posts) groups.set(newKey.get(p.id)!, [...(groups.get(newKey.get(p.id)!) ?? []), p])
  const merged = [...groups.values()].filter((g) => g.length > 1 && new Set(g.map((p) => p.dedupeKey)).size > 1)

  console.log(`Posts: ${posts.length}, new key: ${changedPosts.length}`)
  console.log(`Copies merged by the new key: ${merged.length} groups`)
  for (const g of merged) {
    const reason = spamReasonFor(g.map((p) => ({ title: p.title, body: p.body, aiSpam: false })))
    console.log(`  - ${g[0].author}: ${g.length} posts${reason ? `  -> possible spam (${reason})` : ''}`)
    console.log(`      "${(g[0].title || g[0].body).replace(/\s+/g, ' ').slice(0, 90)}"`)
  }

  const leads: LeadRow[] = await prisma.finderLead.findMany({
    select: { id: true, userId: true, rawPostId: true, dedupeKey: true, status: true, reply: true, createdAt: true },
  })
  const leadGroups = new Map<string, LeadRow[]>()
  for (const l of leads) {
    if (l.dedupeKey.includes('|dup|')) continue // already handled by an earlier run
    const k = `${l.userId}|${newKey.get(l.rawPostId) ?? l.dedupeKey}`
    leadGroups.set(k, [...(leadGroups.get(k) ?? []), l])
  }
  const keepers: { lead: LeadRow; key: string }[] = []
  const duplicates: LeadRow[] = []
  for (const group of leadGroups.values()) {
    const [keep, ...rest] = [...group].sort(keeperFirst)
    const key = newKey.get(keep.rawPostId) ?? keep.dedupeKey
    if (keep.dedupeKey !== key) keepers.push({ lead: keep, key })
    duplicates.push(...rest)
  }
  console.log(`Leads: ${leads.length}, key updated: ${keepers.length}, duplicates to dismiss: ${duplicates.length}`)
  for (const d of duplicates) console.log(`  - user ${d.userId.slice(0, 8)}… lead ${d.id} (${d.status})`)

  if (!apply) {
    console.log('\nDry run: nothing changed. Run with --apply after add_lead_finder_spam.sql.')
    return
  }

  // Duplicates first get a key of their own, so the kept lead can take the new key.
  for (const d of duplicates) {
    await prisma.finderLead.update({
      where: { id: d.id },
      data: { dedupeKey: `${newKey.get(d.rawPostId) ?? d.dedupeKey}|dup|${d.id}`, status: 'DISMISSED' },
    })
  }
  for (const { lead, key } of keepers) {
    await prisma.finderLead.update({ where: { id: lead.id }, data: { dedupeKey: key } })
  }
  const byKey = new Map<string, string[]>()
  for (const p of changedPosts) byKey.set(newKey.get(p.id)!, [...(byKey.get(newKey.get(p.id)!) ?? []), p.id])
  for (const [dedupeKey, ids] of byKey) {
    await prisma.socialRawPost.updateMany({ where: { id: { in: ids } }, data: { dedupeKey } })
  }
  const flagged = await refreshSpamGroups([...groups.keys()])
  console.log(`\nDone: ${changedPosts.length} posts re-keyed, ${duplicates.length} duplicate leads dismissed, ${flagged} posts marked possible spam.`)
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
