// verifyWebhook: Standard Webhooks, Stripe and GitHub signatures, checked against the examples each sender publishes (#354).

import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test'
import { verifyWebhook } from '../src/server/public'

afterEach(() => {
  setSystemTime()
})

const post = (body: string, headers: Record<string, string>): Request => new Request('https://app.example/hook', { method: 'POST', body, headers })

describe('#354 verifyWebhook', () => {
  // The example of the Standard Webhooks specification.
  const standard = {
    secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
    id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
    timestamp: 1614265330,
    body: '{"test": 2432232314}',
    signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
  }
  const standardRequest = (overrides: Record<string, string> = {}): Request => post(standard.body, {
    'webhook-id': standard.id,
    'webhook-timestamp': String(standard.timestamp),
    'webhook-signature': standard.signature,
    ...overrides,
  })

  it('accepts a Standard Webhooks signature among others, within 5 minutes of its timestamp', async () => {
    setSystemTime(new Date((standard.timestamp + 300) * 1000))
    expect(await verifyWebhook(standardRequest(), 'standard', standard.secret)).toBe(standard.body)
    expect(await verifyWebhook(standardRequest({ 'webhook-signature': `v1,bm9wZQ== ${standard.signature}` }), 'standard', standard.secret)).toBe(standard.body)
    expect(await verifyWebhook(standardRequest(), 'standard', standard.secret.slice('whsec_'.length))).toBe(standard.body)
  })

  it('refuses a Standard Webhooks message signed for another id, too old, or with no v1 signature', async () => {
    setSystemTime(new Date(standard.timestamp * 1000))
    expect(await verifyWebhook(standardRequest({ 'webhook-id': 'msg_other' }), 'standard', standard.secret)).toBeUndefined()
    expect(await verifyWebhook(standardRequest({ 'webhook-signature': standard.signature.replace('v1,', 'v2,') }), 'standard', standard.secret)).toBeUndefined()
    setSystemTime(new Date((standard.timestamp + 301) * 1000))
    expect(await verifyWebhook(standardRequest(), 'standard', standard.secret)).toBeUndefined()
    expect(await verifyWebhook(standardRequest(), 'standard', standard.secret, { toleranceSeconds: 301 })).toBe(standard.body)
    setSystemTime(new Date((standard.timestamp - 301) * 1000))
    expect(await verifyWebhook(standardRequest(), 'standard', standard.secret)).toBeUndefined()
  })

  it('accepts a GitHub signature and refuses another or none', async () => {
    // The example of GitHub's "Validating webhook deliveries".
    const secret = 'It\'s a Secret to Everybody'
    const signature = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17'
    expect(await verifyWebhook(post('Hello, World!', { 'x-hub-signature-256': signature }), 'github', secret)).toBe('Hello, World!')
    expect(await verifyWebhook(post('Hello, World?', { 'x-hub-signature-256': signature }), 'github', secret)).toBeUndefined()
    expect(await verifyWebhook(post('Hello, World!', {}), 'github', secret)).toBeUndefined()
  })

  it('accepts a Stripe v1 signature within 5 minutes of its t, and refuses it later or under another secret', async () => {
    const secret = 'whsec_test_secret'
    const body = '{"id":"evt_1","object":"event"}'
    const t = 1700000000
    const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')
    const header = `t=${t},v0=6ffbb59b2300aae63f272406069a9788598b792a944a07aba816edb039989a39,v1=${v1}`
    setSystemTime(new Date((t + 300) * 1000))
    expect(await verifyWebhook(post(body, { 'stripe-signature': header }), 'stripe', secret)).toBe(body)
    expect(await verifyWebhook(post(body, { 'stripe-signature': header }), 'stripe', 'whsec_other')).toBeUndefined()
    expect(await verifyWebhook(post(body, { 'stripe-signature': header.replace(`t=${t},`, '') }), 'stripe', secret)).toBeUndefined()
    setSystemTime(new Date((t + 301) * 1000))
    expect(await verifyWebhook(post(body, { 'stripe-signature': header }), 'stripe', secret)).toBeUndefined()
  })

  it('#413 checks the signature over the raw bytes of a body that is not UTF-8', async () => {
    const secret = 'whsec_test_secret'
    const bytes = Buffer.from([0x7B, 0xFF, 0xFE, 0x7D])
    const signature = `sha256=${createHmac('sha256', secret).update(bytes).digest('hex')}`
    const signed = new Request('https://app.example/hook', { method: 'POST', body: bytes, headers: { 'x-hub-signature-256': signature } })
    expect(await verifyWebhook(signed, 'github', secret)).toBeString()
    const t = 1700000000
    setSystemTime(new Date(t * 1000))
    const v1 = createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${t}.`), bytes])).digest('hex')
    const stripe = new Request('https://app.example/hook', { method: 'POST', body: bytes, headers: { 'stripe-signature': `t=${t},v1=${v1}` } })
    expect(await verifyWebhook(stripe, 'stripe', secret)).toBeString()
  })

  it('throws when the secret is missing, as an unset environment variable gives', async () => {
    await expect(verifyWebhook(post('x', {}), 'stripe', undefined)).rejects.toThrow('prunelle: verifyWebhook(\'stripe\') got no secret: pass the signing secret the sender shows, read from an environment variable')
  })
})
