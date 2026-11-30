/**
 * Zeffy payment -> CRM contact + activity (30 Nov 2026).
 *
 * Every Zeffy payment (Beam Day tickets, Set a place, membership, shop) lands the buyer in
 * public.contacts, so a buyer is someone we can follow up, not a row stuck in Zeffy.
 *
 * Rules:
 * - One contact per email, matched case-insensitively. Never duplicates, never overwrites a
 *   field that already has a value (names, consent, source stay as first recorded).
 * - Newsletter consent only from an explicit ticked checkbox on the Zeffy form (see
 *   newsletterOptIn). No tick = no consent recorded and nothing sent to SendFox.
 * - Free-text answers (access needs, dietary needs, travel home) are NOT copied into the CRM:
 *   they are sensitive and stay in Zeffy.
 * - One activity per Zeffy payment (metadata.zeffy_payment_id), so webhook retries and the
 *   backfill are both safe to repeat.
 */

export type ZeffyPayment = {
  id: string
  created: number
  amount: number
  currency?: string
  status?: string
  refund_status?: string
  description?: string | null
  campaign_id?: string
  campaign_category?: string
  buyer?: { email?: string | null; first_name?: string | null; last_name?: string | null } | null
  buyer_questions?: { question: string; type: string; answer: unknown }[]
  items?: { rate_title?: string; parent_rate_title?: string; amount?: number; quantity?: number }[]
}

// The two forms that ask today (30 Nov 2026): Beam Day tickets "Send me BLKOUT's newsletter."
// and Set a place "Would you like to hear about Joseph Beam Day and BLKOUT by email?".
// Add the same tick box to Membership and Shop in Zeffy and it is picked up here.
const OPT_IN_QUESTION = /newsletter|hear (about|from) .*by email|email updates/i

export function newsletterOptIn(p: ZeffyPayment): boolean {
  return (p.buyer_questions || []).some(
    q => q.type === 'checkbox' && OPT_IN_QUESTION.test(q.question || '') && q.answer === true
  )
}

export function campaignSlug(p: ZeffyPayment): string {
  const s = (p.description || p.campaign_id || 'unknown')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return s.slice(0, 60) || 'unknown'
}

export function normEmail(e: unknown): string | null {
  if (typeof e !== 'string') return null
  const v = e.trim().toLowerCase()
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null
}

/** Which activity the payment becomes, following the OutSavvy import precedent ("Booked: <event>"). */
export function activityKind(p: ZeffyPayment): { type: string; verb: string; contactType: string | null } {
  switch (p.campaign_category) {
    case 'event':
      return { type: 'event_attendance', verb: 'Booked', contactType: 'event_participant' }
    case 'membership':
      // Not 'cbs_member': membership needs approval by two directors (Rules 11, 80).
      return { type: 'form_submission', verb: 'Membership application', contactType: null }
    case 'shop':
      return { type: 'form_submission', verb: 'Shop order', contactType: null }
    default:
      // Set a place is a 'custom' ticketing form: a gift
      return { type: 'donation', verb: 'Gave', contactType: null }
  }
}

export function isCountable(p: ZeffyPayment): boolean {
  return (p.status ?? 'succeeded') === 'succeeded' && p.refund_status !== 'full'
}

export function toNewContact(p: ZeffyPayment, email: string) {
  const b = p.buyer || {}
  const paidAt = new Date(p.created * 1000).toISOString()
  const optIn = newsletterOptIn(p)
  const kind = activityKind(p)
  const row: Record<string, unknown> = {
    first_name: (b.first_name || '').trim(),
    last_name: (b.last_name || '').trim(),
    email,
    contact_type: kind.contactType ? [kind.contactType] : [],
    status: 'active',
    source: `zeffy:${campaignSlug(p)}`,
    signup_source: 'zeffy',
  }
  if (optIn) {
    Object.assign(row, {
      subscriptions: { events: false, blkouthub: false, volunteer: false, newsletter: true },
      consent_given: true,
      consent_given_at: paidAt,
      consent_timestamp: paidAt,
      consent_method: 'zeffy_checkbox',
      consent_source: `zeffy:${campaignSlug(p)}`,
    })
  }
  return row
}

/** Only fills what is empty on an existing contact; returns {} when nothing changes. */
export function toContactPatch(existing: any, p: ZeffyPayment): Record<string, unknown> {
  const b = p.buyer || {}
  const patch: Record<string, unknown> = {}
  if (!existing.first_name && b.first_name) patch.first_name = b.first_name.trim()
  if (!existing.last_name && b.last_name) patch.last_name = b.last_name.trim()
  if (!existing.source) patch.source = `zeffy:${campaignSlug(p)}`
  const kind = activityKind(p)
  const types: string[] = existing.contact_type || []
  if (kind.contactType && !types.includes(kind.contactType)) patch.contact_type = [...types, kind.contactType]
  // Consent: record a new tick, but never switch on someone who has unsubscribed or withdrawn.
  const subs = existing.subscriptions || {}
  if (newsletterOptIn(p) && !subs.newsletter && !existing.unsubscribed_at && !existing.data_withdrawn_at) {
    const paidAt = new Date(p.created * 1000).toISOString()
    patch.subscriptions = { ...subs, newsletter: true }
    if (!existing.consent_given) {
      Object.assign(patch, {
        consent_given: true,
        consent_given_at: paidAt,
        consent_timestamp: paidAt,
        consent_method: 'zeffy_checkbox',
        consent_source: `zeffy:${campaignSlug(p)}`,
      })
    }
  }
  return patch
}

export function toActivity(p: ZeffyPayment, contactId: string) {
  const kind = activityKind(p)
  const title = p.description || 'Zeffy'
  return {
    contact_id: contactId,
    activity_type: kind.type,
    subject: `${kind.verb}: ${title}`,
    occurred_at: new Date(p.created * 1000).toISOString(),
    metadata: {
      source: 'zeffy',
      zeffy_payment_id: p.id,
      zeffy_campaign_id: p.campaign_id ?? null,
      campaign_category: p.campaign_category ?? null,
      amount_pence: p.amount,
      currency: p.currency ?? null,
      items: (p.items || []).map(it => it.parent_rate_title ? `${it.parent_rate_title} (${it.rate_title})` : it.rate_title),
      newsletter_opt_in: newsletterOptIn(p),
    },
  }
}

export type SyncResult =
  | { status: 'skipped'; reason: string }
  | { status: 'ok'; contact: 'created' | 'updated' | 'unchanged'; activity: 'created' | 'exists'; newsletterOptIn: boolean; newsletterAllowed: boolean; contactId: string }

/** Escape LIKE wildcards so ilike is an exact, case-insensitive match. */
const likeExact = (s: string) => s.replace(/[\\%_]/g, m => `\\${m}`)

/**
 * Upsert the buyer and record the payment. Throws on a database error (the webhook returns
 * 500 so Zeffy retries; everything here is safe to repeat).
 */
export async function syncZeffyPayment(supabase: any, p: ZeffyPayment): Promise<SyncResult> {
  if (!isCountable(p)) return { status: 'skipped', reason: `payment ${p.status}/${p.refund_status}` }
  const email = normEmail(p.buyer?.email)
  if (!email) return { status: 'skipped', reason: 'no buyer email' }

  const found = await supabase
    .from('contacts')
    .select('id, first_name, last_name, source, contact_type, subscriptions, consent_given, unsubscribed_at, data_withdrawn_at')
    .ilike('email', likeExact(email))
    .limit(2)
  if (found.error) throw new Error(`contacts lookup FAILED: ${found.error.message}`)

  let contactId: string
  let contact: 'created' | 'updated' | 'unchanged'
  let optedOut = false
  if (found.data && found.data.length > 0) {
    const existing = found.data[0]
    contactId = existing.id
    optedOut = !!(existing.unsubscribed_at || existing.data_withdrawn_at)
    const patch = toContactPatch(existing, p)
    if (Object.keys(patch).length) {
      const up = await supabase.from('contacts').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', contactId)
      if (up.error) throw new Error(`contacts update FAILED: ${up.error.message}`)
      contact = 'updated'
    } else contact = 'unchanged'
  } else {
    const ins = await supabase.from('contacts').insert(toNewContact(p, email)).select('id').single()
    if (ins.error) throw new Error(`contacts insert FAILED: ${ins.error.message}`)
    contactId = ins.data.id
    contact = 'created'
  }

  const prior = await supabase
    .from('activities')
    .select('id')
    .eq('metadata->>zeffy_payment_id', p.id)
    .limit(1)
  if (prior.error) throw new Error(`activities lookup FAILED: ${prior.error.message}`)
  let activity: 'created' | 'exists' = 'exists'
  if (!prior.data || prior.data.length === 0) {
    const act = await supabase.from('activities').insert(toActivity(p, contactId))
    if (act.error) throw new Error(`activities insert FAILED: ${act.error.message}`)
    activity = 'created'
  }

  const optIn = newsletterOptIn(p)
  return { status: 'ok', contact, activity, newsletterOptIn: optIn, newsletterAllowed: optIn && !optedOut, contactId }
}

/**
 * HOOK, off by default: add an opted-in buyer to the SendFox Newsletter list (631882).
 * Runs only when ZEFFY_NEWSLETTER_SYNC=on and SENDFOX_API_KEY is set, and only for a payment
 * whose form carried a ticked newsletter box AND whose CRM contact has not unsubscribed
 * (SyncResult.newsletterAllowed). Never call it for anyone else.
 */
export async function addToNewsletter(p: ZeffyPayment, fetchImpl: typeof fetch = fetch): Promise<'added' | 'off' | 'not opted in'> {
  if (process.env.ZEFFY_NEWSLETTER_SYNC !== 'on' || !process.env.SENDFOX_API_KEY) return 'off'
  const email = normEmail(p.buyer?.email)
  if (!email || !newsletterOptIn(p)) return 'not opted in'
  const r = await fetchImpl('https://api.sendfox.com/contacts', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.SENDFOX_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, first_name: p.buyer?.first_name || undefined, lists: [631882] }),
  })
  if (!r.ok) throw new Error(`SendFox add FAILED: HTTP ${r.status}`)
  return 'added'
}
