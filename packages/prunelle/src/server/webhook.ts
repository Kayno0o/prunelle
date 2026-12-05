// Webhook signatures: a route that turns off the cross-site check (`export const csrf = false`) proves the sender with one of these instead.

import { safeEqual } from './app-secret'

/** `standard` is Standard Webhooks (Svix, Resend, Clerk and others), `stripe` Stripe's `Stripe-Signature`, `github` GitHub's `X-Hub-Signature-256`. */
export type WebhookScheme = 'standard' | 'stripe' | 'github'

export interface VerifyWebhookOptions {
  /** How far the signed timestamp may be from now, for the schemes that sign one (5 minutes). GitHub signs none. */
  toleranceSeconds?: number | undefined
}

const TOLERANCE_SECONDS = 300
const STANDARD_PREFIX = 'whsec_'
const UTF8_DECODER = new TextDecoder()

/** The request's body when it carries a valid signature for `scheme` under `secret`, signed within `toleranceSeconds` where the scheme signs a time; undefined otherwise. It reads the body, so the route parses the text this returns. */
export async function verifyWebhook(request: Request, scheme: WebhookScheme, secret: string | undefined, options: VerifyWebhookOptions = {}): Promise<string | undefined> {
  if (!secret)
    throw new Error(`prunelle: verifyWebhook('${scheme}') got no secret: pass the signing secret the sender shows, read from an environment variable`)
  // The signature covers the bytes the sender wrote: decoding them first would turn a non-UTF-8 byte into U+FFFD and fail a valid body.
  const bytes = await request.bytes()
  const body = UTF8_DECODER.decode(bytes)
  const headers = request.headers
  const tolerance = options.toleranceSeconds ?? TOLERANCE_SECONDS
  if (scheme === 'github') {
    const signature = headers.get('x-hub-signature-256') ?? ''
    const digest = new Bun.CryptoHasher('sha256', secret).update(bytes).digest('hex')
    return safeEqual(signature, `sha256=${digest}`) ? body : undefined
  }
  if (scheme === 'stripe') {
    const fields = (headers.get('stripe-signature') ?? '').split(',').map(field => field.split('='))
    const timestamp = fields.find(([key]) => key === 't')?.[1]
    if (timestamp === undefined || !fresh(timestamp, tolerance))
      return undefined
    const expected = new Bun.CryptoHasher('sha256', secret).update(`${timestamp}.`).update(bytes).digest('hex')
    return fields.some(([key, value]) => key === 'v1' && value !== undefined && safeEqual(value, expected)) ? body : undefined
  }
  const id = headers.get('webhook-id')
  const timestamp = headers.get('webhook-timestamp')
  if (id === null || timestamp === null || !fresh(timestamp, tolerance))
    return undefined
  const key = Buffer.from(secret.startsWith(STANDARD_PREFIX) ? secret.slice(STANDARD_PREFIX.length) : secret, 'base64')
  const expected = new Bun.CryptoHasher('sha256', key).update(`${id}.${timestamp}.`).update(bytes).digest('base64')
  const signatures = (headers.get('webhook-signature') ?? '').split(' ')
  return signatures.some(entry => entry.startsWith('v1,') && safeEqual(entry.slice(3), expected)) ? body : undefined
}

function fresh(timestamp: string, toleranceSeconds: number): boolean {
  const seconds = Number(timestamp)
  return /^\d+$/.test(timestamp) && Math.abs(Date.now() / 1000 - seconds) <= toleranceSeconds
}
