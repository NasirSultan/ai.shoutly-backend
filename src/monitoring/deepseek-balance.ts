export interface DeepseekBalance {
  /** False when the balance is too low for any request */
  available: boolean
  /** Null when the account isn't in US dollars */
  usd: number | null
}

// What is left on the DeepSeek account. Costs nothing. Null without an API key.
export async function getDeepseekBalance(): Promise<DeepseekBalance | null> {
  const apiKey = process.env.DEEPSEEK_API_KEY
  if (!apiKey) return null

  const res = await fetch('https://api.deepseek.com/user/balance', {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`DeepSeek balance request failed with status ${res.status}`)

  const body = (await res.json()) as {
    is_available: boolean
    balance_infos?: { currency: string; total_balance: string }[]
  }
  const usd = body.balance_infos?.find((b) => b.currency === 'USD')
  return { available: body.is_available !== false, usd: usd ? Number(usd.total_balance) : null }
}
