/**
 * Set a place (Joseph Beam Day 2026) progress — GET /api/beam-day/set-a-place
 *
 * Feeds the counter on commons.blkoutuk.com/set-a-place (29 Nov 2026). Before this, the page read
 * a static progress.json that nothing updated, so it would have shown £0 however much was given.
 *
 * Reads the Set a place campaign's payments from the Zeffy API (read-only), and returns ONLY:
 *   raised  — £ from succeeded, non-refunded payments (sum of item amounts, as ~/tools/zeffy does)
 *   gifts   — number of those payments
 *   names   — answers to the checkout question "May we thank you by name on the Set a place
 *             page?…", which givers fill in to be shown publicly (blank = anonymous)
 * Nothing else from a payment (addresses, sizes, wall messages, emails) ever leaves this function.
 * Cached for 5 minutes; a stale cache is served if Zeffy is briefly unreachable.
 * Needs ZEFFY_API_KEY (Zeffy → Settings → Integrations). Without it: 503, and the page falls back.
 */
import express from 'express'

const router = express.Router()

const ZEFFY = 'https://api.zeffy.com/api/v1'
const CAMPAIGN_ID = process.env.ZEFFY_SET_A_PLACE_CAMPAIGN_ID || '90f83e25-6f78-4928-85b3-7e0111e3a3ad'
const NAME_QUESTION = 'may we thank you by name'
const TTL_MS = 5 * 60 * 1000

type Answer = { question?: string; type?: string; answer?: unknown }
type Item = { amount?: number | null }
type Payment = {
  status?: string
  refund_status?: string
  amount?: number | null
  items?: Item[]
  buyer_questions?: Answer[]
}

export type Progress = { raised: number; gifts: number; names: string[]; updated: string }

/** A name a giver asked to be shown: tidy it, and drop anything that looks like contact details. */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.replace(/\s+/g, ' ').trim()
  if (!s || s.length > 60) return null
  if (/@|https?:|www\.|\d{5,}/i.test(s)) return null
  return s
}

/** Pure aggregation, unit-testable without the network. */
export function summarise(payments: Payment[], now = new Date()): Progress {
  const paid = payments.filter(
    (p) => p.status === 'succeeded' && p.refund_status !== 'full' && p.refund_status !== 'refunded'
  )
  let pence = 0
  const names: string[] = []
  for (const p of paid) {
    const items = p.items || []
    pence += items.length ? items.reduce((t, it) => t + (it.amount || 0), 0) : p.amount || 0
    const q = (p.buyer_questions || []).find((a) =>
      String(a.question || '').toLowerCase().startsWith(NAME_QUESTION)
    )
    const name = cleanName(q?.answer)
    if (name) names.push(name)
  }
  return { raised: Math.round(pence) / 100, gifts: paid.length, names, updated: now.toISOString() }
}

async function fetchPayments(key: string): Promise<Payment[]> {
  const out: Payment[] = []
  let after: string | undefined
  for (let page = 0; page < 50; page++) {
    const q = new URLSearchParams({ campaign: CAMPAIGN_ID, limit: '100' })
    if (after) q.set('starting_after', after)
    const r = await fetch(`${ZEFFY}/payments?${q}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    })
    if (!r.ok) throw new Error(`Zeffy ${r.status}`)
    const body: any = await r.json()
    const data: any[] = Array.isArray(body?.data) ? body.data : []
    out.push(...data)
    if (!body?.has_more || data.length === 0) return out
    after = body.next_cursor || data[data.length - 1]?.id
  }
  return out
}

let cache: { at: number; body: Progress } | null = null

router.get('/set-a-place', async (_req, res) => {
  res.set('Cache-Control', 'public, max-age=120')
  if (cache && Date.now() - cache.at < TTL_MS) return res.json(cache.body)
  const key = process.env.ZEFFY_API_KEY
  if (!key) return res.status(503).json({ error: 'Zeffy not configured' })
  try {
    const body = summarise(await fetchPayments(key))
    cache = { at: Date.now(), body }
    return res.json(body)
  } catch (e: any) {
    console.error('[set-a-place] Zeffy read FAILED:', e?.message)
    if (cache) return res.json(cache.body)
    return res.status(502).json({ error: 'Zeffy unavailable' })
  }
})

export default router
