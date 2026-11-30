/**
 * Backfill: every existing Zeffy payment -> CRM contact + activity, through the same
 * syncZeffyPayment the webhook uses (safe to repeat: no duplicate contacts or activities).
 *
 *   npx tsx scripts/zeffy-crm-backfill.ts            # DRY RUN (default): reads Zeffy, writes nothing
 *   npx tsx scripts/zeffy-crm-backfill.ts --write    # writes to the CRM
 *
 * Env: ZEFFY_API_KEY (or ~/tools/zeffy/.env); for --write also SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.
 * Prints counts only, never names or emails. Does not touch SendFox.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createClient } from '@supabase/supabase-js'
import { syncZeffyPayment, isCountable, normEmail, newsletterOptIn, ZeffyPayment } from '../src/services/zeffyContacts'

const ZEFFY = 'https://api.zeffy.com/api/v1'
const write = process.argv.includes('--write')

function zeffyKey(): string {
  if (process.env.ZEFFY_API_KEY) return process.env.ZEFFY_API_KEY
  const p = path.join(os.homedir(), 'tools/zeffy/.env')
  const line = fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').find(l => l.startsWith('ZEFFY_API_KEY=')) : undefined
  if (!line) { console.error('FAILED: no ZEFFY_API_KEY'); process.exit(1) }
  return line.split('=', 2)[1].trim()
}

async function allPayments(key: string): Promise<ZeffyPayment[]> {
  const out: ZeffyPayment[] = []
  let after: string | undefined
  for (let page = 0; page < 200; page++) {
    const q = new URLSearchParams({ limit: '100' })
    if (after) q.set('starting_after', after)
    const r = await fetch(`${ZEFFY}/payments?${q}`, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } })
    if (!r.ok) throw new Error(`Zeffy HTTP ${r.status}`)
    const body: any = await r.json()
    const data: ZeffyPayment[] = Array.isArray(body?.data) ? body.data : []
    out.push(...data)
    if (!body?.has_more || data.length === 0) return out
    after = body.next_cursor || data[data.length - 1].id
  }
  throw new Error('FAILED: more than 200 pages; stopping')
}

async function main() {
  const payments = await allPayments(zeffyKey())
  const byCampaign = new Map<string, { payments: number; countable: number; emails: Set<string>; optIn: number }>()
  for (const p of payments) {
    const k = p.description || p.campaign_id || 'unknown'
    const c = byCampaign.get(k) || { payments: 0, countable: 0, emails: new Set<string>(), optIn: 0 }
    c.payments++
    const e = normEmail(p.buyer?.email)
    if (isCountable(p) && e) { c.countable++; c.emails.add(e); if (newsletterOptIn(p)) c.optIn++ }
    byCampaign.set(k, c)
  }
  const allEmails = new Set<string>()
  console.log(`${write ? 'WRITE' : 'DRY RUN'}: ${payments.length} Zeffy payments`)
  for (const [k, c] of byCampaign) {
    c.emails.forEach(e => allEmails.add(e))
    console.log(`  ${k}: ${c.payments} payments, ${c.countable} to sync, ${c.emails.size} unique buyers, ${c.optIn} ticked the newsletter box`)
  }
  console.log(`  unique buyers across all forms: ${allEmails.size}`)
  if (!write) { console.log('Nothing written. Re-run with --write to sync.'); return }

  const url = process.env.SUPABASE_URL, k = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !k) { console.error('FAILED: --write needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY'); process.exit(1) }
  const supabase = createClient(url, k)
  const tally: Record<string, number> = {}
  let failed = 0
  for (const p of payments) {
    try {
      const r = await syncZeffyPayment(supabase, p)
      const key = r.status === 'ok' ? `contact ${r.contact} / activity ${r.activity}` : `skipped (${r.reason})`
      tally[key] = (tally[key] || 0) + 1
    } catch (e: any) { failed++; console.error(`FAILED payment ${p.id}: ${e.message}`) }
  }
  for (const [key, n] of Object.entries(tally)) console.log(`  ${key}: ${n}`)
  if (failed) { console.error(`FAILED: ${failed} payment(s) not synced`); process.exit(1) }
}

main().catch(e => { console.error('FAILED:', e.message); process.exit(1) })
