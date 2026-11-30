import {
  newsletterOptIn, campaignSlug, normEmail, activityKind, toNewContact, toContactPatch,
  toActivity, syncZeffyPayment, addToNewsletter, ZeffyPayment,
} from '../zeffyContacts'

const ticket = (over: Partial<ZeffyPayment> = {}): ZeffyPayment => ({
  id: 'pay-1',
  created: 1795651200, // 20 Nov 2026
  amount: 2800,
  currency: 'gbp',
  status: 'succeeded',
  refund_status: 'none',
  description: 'A Day In The Life: Joseph Beam Day 2026',
  campaign_id: '194178cc-16a3-4e60-bb01-586afd26b2b7',
  campaign_category: 'event',
  buyer: { email: '  Test.Buyer@Example.org ', first_name: 'Test', last_name: 'Buyer' },
  buyer_questions: [
    { question: 'I am 18 or over.', type: 'checkbox', answer: true },
    { question: "Send me BLKOUT's newsletter.", type: 'checkbox', answer: true },
    { question: 'Do you need a taxi or fare home, an interpreter or BSL?', type: 'text', answer: 'a private access need' },
  ],
  items: [{ rate_title: 'Whole day with lunch (book by 12 Dec)', amount: 2800 }],
  ...over,
})

/** Minimal fake of the supabase-js query builder: records calls, returns queued results per table. */
function fakeSupabase(state: { contacts: any[]; activities: any[] }) {
  const calls: { table: string; op: string; arg?: any; filter?: any }[] = []
  const from = (table: string) => {
    let op = 'select'; let arg: any; const filter: any = {}
    const api: any = {
      select: () => api,
      insert: (row: any) => { op = 'insert'; arg = row; return api },
      update: (row: any) => { op = 'update'; arg = row; return api },
      ilike: (col: string, v: string) => { filter.ilike = [col, v]; return api },
      eq: (col: string, v: string) => { filter.eq = [col, v]; return api },
      limit: () => api,
      single: () => api,
      then: (resolve: any) => {
        calls.push({ table, op, arg, filter })
        if (op === 'insert') {
          const row = { id: `${table}-new-${state[table as 'contacts'].length + 1}`, ...arg }
          state[table as 'contacts'].push(row)
          return resolve({ data: { id: row.id }, error: null })
        }
        if (op === 'update') {
          const row = state.contacts.find(c => c.id === filter.eq[1]); Object.assign(row, arg)
          return resolve({ data: null, error: null })
        }
        if (table === 'contacts') {
          const want = filter.ilike[1].replace(/\\(.)/g, '$1')
          return resolve({ data: state.contacts.filter(c => c.email.toLowerCase() === want), error: null })
        }
        return resolve({ data: state.activities.filter(a => a.metadata?.zeffy_payment_id === filter.eq[1]), error: null })
      },
    }
    return api
  }
  return { client: { from }, calls }
}

describe('zeffy -> CRM: mapping', () => {
  it('reads the ticked newsletter box on both Beam Day forms, and nothing else', () => {
    expect(newsletterOptIn(ticket())).toBe(true)
    expect(newsletterOptIn(ticket({ buyer_questions: [{ question: "Send me BLKOUT's newsletter.", type: 'checkbox', answer: false }] }))).toBe(false)
    expect(newsletterOptIn(ticket({ buyer_questions: [{ question: 'Would you like to hear about Joseph Beam Day and BLKOUT by email?', type: 'checkbox', answer: true }] }))).toBe(true)
    expect(newsletterOptIn(ticket({ buyer_questions: [{ question: 'I am 18 or over.', type: 'checkbox', answer: true }] }))).toBe(false)
    expect(newsletterOptIn(ticket({ buyer_questions: [] }))).toBe(false)
  })
  it('normalises email and slugs the campaign', () => {
    expect(normEmail('  Test.Buyer@Example.org ')).toBe('test.buyer@example.org')
    expect(normEmail('not an email')).toBeNull()
    expect(campaignSlug(ticket())).toBe('a-day-in-the-life-joseph-beam-day-2026')
  })
  it('maps categories to activities; membership is an application, never cbs_member', () => {
    expect(activityKind(ticket())).toEqual({ type: 'event_attendance', verb: 'Booked', contactType: 'event_participant' })
    expect(activityKind(ticket({ campaign_category: 'membership' })).contactType).toBeNull()
    expect(activityKind(ticket({ campaign_category: 'custom' })).type).toBe('donation')
  })
  it('records consent only with the tick, and never copies free-text answers', () => {
    const withTick = toNewContact(ticket(), 'test.buyer@example.org')
    expect(withTick.consent_given).toBe(true)
    expect((withTick.subscriptions as any).newsletter).toBe(true)
    const noTick = toNewContact(ticket({ buyer_questions: [] }), 'test.buyer@example.org')
    expect(noTick.consent_given).toBeUndefined()
    expect(noTick.subscriptions).toBeUndefined()
    const act = toActivity(ticket(), 'c1')
    expect(JSON.stringify(act)).not.toContain('private access need')
    expect(act.subject).toBe('Booked: A Day In The Life: Joseph Beam Day 2026')
  })
  it('never overwrites existing values, and never re-subscribes someone who unsubscribed', () => {
    const existing = { first_name: 'Kept', last_name: '', source: 'sendfox_newsletter', contact_type: [], subscriptions: { newsletter: false }, consent_given: false, unsubscribed_at: '2026-10-01' }
    const patch = toContactPatch(existing, ticket())
    expect(patch.first_name).toBeUndefined()
    expect(patch.last_name).toBe('Buyer')
    expect(patch.source).toBeUndefined()
    expect(patch.contact_type).toEqual(['event_participant'])
    expect(patch.subscriptions).toBeUndefined()
    expect(patch.consent_given).toBeUndefined()
  })
})

describe('zeffy -> CRM: syncZeffyPayment', () => {
  it('creates the contact and one activity, and a retry duplicates nothing', async () => {
    const state = { contacts: [] as any[], activities: [] as any[] }
    const { client } = fakeSupabase(state)
    const first = await syncZeffyPayment(client, ticket())
    expect(first).toMatchObject({ status: 'ok', contact: 'created', activity: 'created', newsletterAllowed: true })
    const again = await syncZeffyPayment(client, ticket())
    expect(again).toMatchObject({ status: 'ok', contact: 'unchanged', activity: 'exists' })
    expect(state.contacts).toHaveLength(1)
    expect(state.activities).toHaveLength(1)
    expect(state.contacts[0].email).toBe('test.buyer@example.org')
    expect(state.contacts[0].source).toBe('zeffy:a-day-in-the-life-joseph-beam-day-2026')
  })
  it('matches an existing contact whatever the case of the email', async () => {
    const state = { contacts: [{ id: 'c-old', email: 'Test.Buyer@example.org', first_name: 'Old', last_name: 'Name', source: 'outsavvy_customers', contact_type: ['event_participant'], subscriptions: { newsletter: true }, consent_given: true }], activities: [] as any[] }
    const { client } = fakeSupabase(state)
    const r = await syncZeffyPayment(client, ticket())
    expect(r).toMatchObject({ status: 'ok', contact: 'unchanged', activity: 'created', contactId: 'c-old' })
    expect(state.contacts).toHaveLength(1)
    expect(state.contacts[0].first_name).toBe('Old')
  })
  it('blocks the newsletter for an unsubscribed contact even when the box is ticked', async () => {
    const state = { contacts: [{ id: 'c-u', email: 'test.buyer@example.org', first_name: 'U', last_name: 'S', source: 'x', contact_type: [], subscriptions: {}, consent_given: false, unsubscribed_at: '2026-10-01' }], activities: [] as any[] }
    const { client } = fakeSupabase(state)
    const r = await syncZeffyPayment(client, ticket())
    expect(r).toMatchObject({ status: 'ok', newsletterOptIn: true, newsletterAllowed: false })
  })
  it('skips refunded payments and payments with no email', async () => {
    const { client, calls } = fakeSupabase({ contacts: [], activities: [] })
    expect(await syncZeffyPayment(client, ticket({ refund_status: 'full' }))).toMatchObject({ status: 'skipped' })
    expect(await syncZeffyPayment(client, ticket({ buyer: { email: null } }))).toMatchObject({ status: 'skipped' })
    expect(calls).toHaveLength(0)
  })
  it('throws on a database error so the webhook returns 500 and Zeffy retries', async () => {
    const client = { from: () => ({ select: () => ({ ilike: () => ({ limit: () => Promise.resolve({ data: null, error: { message: 'down' } }) }) }) }) }
    await expect(syncZeffyPayment(client, ticket())).rejects.toThrow('contacts lookup FAILED')
  })
})

describe('zeffy -> CRM: newsletter hook', () => {
  const env = { ...process.env }
  afterEach(() => { process.env = { ...env } })
  it('is off unless ZEFFY_NEWSLETTER_SYNC=on and a key is set', async () => {
    const f = jest.fn()
    delete process.env.ZEFFY_NEWSLETTER_SYNC
    expect(await addToNewsletter(ticket(), f as any)).toBe('off')
    expect(f).not.toHaveBeenCalled()
  })
  it('sends only opted-in buyers to list 631882', async () => {
    process.env.ZEFFY_NEWSLETTER_SYNC = 'on'; process.env.SENDFOX_API_KEY = 'k'
    const f = jest.fn().mockResolvedValue({ ok: true })
    expect(await addToNewsletter(ticket({ buyer_questions: [] }), f as any)).toBe('not opted in')
    expect(f).not.toHaveBeenCalled()
    expect(await addToNewsletter(ticket(), f as any)).toBe('added')
    expect(JSON.parse(f.mock.calls[0][1].body)).toMatchObject({ email: 'test.buyer@example.org', lists: [631882] })
  })
})
