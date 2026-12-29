/**
 * Experiment: finds what people say in public about a topic, positive and
 * negative, and labels each post by its view of that topic.
 *
 * The same search as the API (POST /api/public-opinion/searches), run by hand.
 * It doesn't touch the database. The search logic is in src/public-opinion/public-opinion.core.ts.
 *
 *   npx ts-node --transpile-only scripts/public-opinion-search.ts                     # shows the searches, costs nothing
 *   npx ts-node --transpile-only scripts/public-opinion-search.ts --run               # runs them and prints the totals
 *   npx ts-node --transpile-only scripts/public-opinion-search.ts --run --out a.json  # also saves the labelled posts
 *
 * If ts-node complains about resolvePackageJsonExports, prefix the command with
 *   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node","resolvePackageJsonExports":false}'
 *
 * Needs APIFY_TOKEN and DEEPSEEK_API_KEY in .env.
 *
 * Public posts only, no private groups. Author names and post links are left
 * out on purpose: with them, the result would be a list of named people and
 * their political views.
 */
import 'dotenv/config'
import { writeFileSync } from 'fs'
import { ApifyClient } from 'apify-client'
import OpenAI from 'openai'
import {
  DEFAULT_SEARCH,
  FoundPost,
  LabelledPost,
  buildRuns,
  countViews,
  labelPosts,
  removeDuplicates,
  runActor,
} from '../src/public-opinion/public-opinion.core'

async function main() {
  const args = process.argv.slice(2)
  const runs = buildRuns(DEFAULT_SEARCH)
  if (!args.includes('--run')) {
    for (const { actor, input, maxUsd } of runs) console.log(actor, `(at most $${maxUsd})`, input)
    console.log('\nNothing was run. Add --run to start these searches (uses Apify and DeepSeek credit).')
    return
  }
  const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : null
  if (args.includes('--out') && !out) throw new Error('--out needs a file name')
  const { APIFY_TOKEN, DEEPSEEK_API_KEY } = process.env
  if (!APIFY_TOKEN || !DEEPSEEK_API_KEY) throw new Error('APIFY_TOKEN and DEEPSEEK_API_KEY must be set')

  const apify = new ApifyClient({ token: APIFY_TOKEN })
  const found: FoundPost[] = []
  let failedRuns = 0
  for (const run of runs) {
    try {
      const items = await runActor(apify, run.actor, run.input, run.limit, run.maxUsd)
      found.push(...items.map(run.normalize).filter((p): p is FoundPost => p !== null))
    } catch (err: any) {
      failedRuns++
      console.warn(`${run.actor} failed: ${err?.message ?? err}`)
    }
  }
  if (failedRuns === runs.length) throw new Error('Every search failed')

  const posts = removeDuplicates(found)
  const ai = new OpenAI({ apiKey: DEEPSEEK_API_KEY, baseURL: 'https://api.deepseek.com' })
  const labels = await labelPosts(ai, posts, DEFAULT_SEARCH.topic)
  const labelled = posts.flatMap((p): LabelledPost[] => {
    const label = labels.get(p.id)
    return label && label !== 'not_relevant' ? [{ platform: p.platform, postedAt: p.postedAt, ...label }] : []
  })
  const counts = {
    found: found.length,
    duplicates: found.length - posts.length,
    notRelevant: [...labels.values()].filter((l) => l === 'not_relevant').length,
    notLabelled: posts.length - labels.size,
    used: labelled.length,
    failedSearches: failedRuns,
  }
  console.log(counts)
  console.table(countViews(labelled))
  console.table(countViews(labelled, 'speaker'))
  console.table(countViews(labelled, 'subject'))
  if (out) {
    writeFileSync(out, JSON.stringify({ topic: DEFAULT_SEARCH.topic, counts, posts: labelled }, null, 2))
    console.log(`Saved ${labelled.length} posts to ${out}`)
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err?.message ?? err)
    process.exitCode = 1
  })
}
