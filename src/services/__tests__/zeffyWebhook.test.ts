/**
 * Zeffy webhook route: every payment reaches the CRM; print orders unchanged.
 * Supabase and the CRM sync are mocked; the route runs on a local ephemeral port.
 */
import express from 'express'
import crypto from 'crypto'
import type { AddressInfo } from 'net'

const upsert = jest.fn().mockResolvedValue({ error: null })
jest.mock('../../lib/supabaseClient', () => ({
  getSupabaseClient: () => ({ from: () => ({ upsert }) }),
}))
const sync = jest.fn()
const addNl = jest.fn().mockResolvedValue('off')
jest.mock('../zeffyContacts', () => ({
  syncZeffyPayment: (...a: any[]) => sync(...a),
  addToNewsletter: (...a: any[]) => addNl(...a),
}))

import router from '../../api/webhooks/zeffyWebhook'

const SECRET = 'whsec_test'
const PRINT = 'print-campaign'
let base = ''
let server: any

beforeAll(done => {
  process.env.ZEFFY_WEBHOOK_SECRET = SECRET
  process.env.ZEFFY_PRINT_CAMPAIGN_ID = PRINT
  const app = express()
  app.use('/api/webhooks/zeffy', express.raw({ type: 'application/json' }), router)
  server = app.listen(0, () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; done() })
})
afterAll(done => { server.close(done) })
beforeEach(() => { upsert.mockClear(); sync.mockReset(); addNl.mockClear() })

function post(data: any) {
  const body = JSON.stringify({ id: 'evt-1', type: 'payment.completed', data })
  const t = Math.floor(Date.now() / 1000)
  const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex')
  return fetch(`${base}/api/webhooks/zeffy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Zeffy-Signature': `t=${t},v1=${v1}` },
    body,
  })
}
const payment = (campaign_id: string) => ({ id: 'pay-1', created: 1795651200, amount: 1000, currency: 'gbp', campaign_id, buyer: { email: 'a@b.org' }, items: [] })

it('a Beam Day ticket goes to the CRM and is not a print order', async () => {
  sync.mockResolvedValue({ status: 'ok', contact: 'created', activity: 'created', newsletterOptIn: true, newsletterAllowed: true, contactId: 'c1' })
  const r = await post(payment('beam-day'))
  expect(r.status).toBe(200)
  expect(sync).toHaveBeenCalledTimes(1)
  expect(addNl).toHaveBeenCalledTimes(1)
  expect(upsert).not.toHaveBeenCalled()
})

it('a print store payment still becomes a print order, and its buyer reaches the CRM', async () => {
  sync.mockResolvedValue({ status: 'ok', contact: 'unchanged', activity: 'created', newsletterOptIn: false, newsletterAllowed: false, contactId: 'c1' })
  const r = await post(payment(PRINT))
  expect(r.status).toBe(200)
  expect(upsert).toHaveBeenCalledTimes(1)
  expect(upsert.mock.calls[0][1]).toEqual({ onConflict: 'zeffy_payment_id', ignoreDuplicates: true })
  expect(addNl).not.toHaveBeenCalled()
})

it('a CRM failure returns 500 so Zeffy retries, and the print order is still recorded', async () => {
  sync.mockRejectedValue(new Error('contacts lookup FAILED: down'))
  expect((await post(payment('beam-day'))).status).toBe(500)
  expect((await post(payment(PRINT))).status).toBe(500)
  expect(upsert).toHaveBeenCalledTimes(1)
})

it('a bad signature is refused before anything is written', async () => {
  const r = await fetch(`${base}/api/webhooks/zeffy`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Zeffy-Signature': 't=1,v1=00' }, body: '{}' })
  expect(r.status).toBe(400)
  expect(sync).not.toHaveBeenCalled()
})
