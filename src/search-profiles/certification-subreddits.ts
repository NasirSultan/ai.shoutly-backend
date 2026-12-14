import { normalizeTerms } from '../lead-finder/query-key'

// The AI picks a search's subreddits and once left out r/pmp for a PMP trainer.
// These are the main communities of people preparing for each certification
// (checked on Reddit, Dec 2026), so a training business always searches them.
const CERTIFICATIONS: { name: RegExp; subreddit: string; alwaysTraining?: boolean }[] = [
  { name: /\bpmp\b/i, subreddit: 'pmp', alwaysTraining: true },
  { name: /\bcomptia\b/i, subreddit: 'comptia', alwaysTraining: true },
  { name: /\bcisa\b/i, subreddit: 'cisa', alwaysTraining: true },
  { name: /\bitil\b/i, subreddit: 'itil' },
  { name: /\baws\b/i, subreddit: 'awscertifications' },
  { name: /\bazure\b/i, subreddit: 'azurecertification' },
]
// "aws developer" or "azure migration" sells cloud work, not exam training.
const TRAINING = /\b(train(ing|er)s?|certifi\w*|courses?|class(es)?|exams?|prep(aration)?|bootcamps?|coaching|tutor(ing|s)?)\b/i

/** Adds the certification subreddits the keywords are about to the AI's list. */
export function withCertificationSubreddits(subreddits: string[], keywords: string[]): string[] {
  const missing = CERTIFICATIONS.filter(({ name, alwaysTraining }) =>
    keywords.some((k) => name.test(k) && (alwaysTraining || TRAINING.test(k))),
  ).map((c) => c.subreddit)
  return missing.length ? normalizeTerms([...subreddits, ...missing]) : subreddits
}
