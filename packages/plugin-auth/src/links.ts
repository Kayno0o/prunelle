// One-time emailed link issuance & verification (magic links and email verification) with signup mail-delay equalization.

import type { AuthMailPayload, AuthOptions } from './index'
import type { SessionManager } from './session'
import type { AuthStore, AuthUser } from './store'
import { safeEqual, safeRedirect } from 'prunelle/server'
import { randomToken, sha256Hex } from './crypto'
import { normalizeEmail } from './store'

const LINK_PATHS = { 'magic-link': 'magic-link/verify', 'verify-email': 'verify-email' } as const
const LINK_MAILS = {
  'magic-link': { subject: 'Your sign-in link', text: 'Sign in using this one-time link', html: 'Click to sign in', label: 'Sign in' },
  'verify-email': { subject: 'Verify your email address', text: 'Confirm your email address using this one-time link', html: 'Click to verify your email address', label: 'Verify email' },
} as const

// Binds a verify-email token to the user's current passwordHash so any password update invalidates prior verification links.
function verifyBinding(user: { id: string, passwordHash?: string | undefined }): string {
  return sha256Hex(`verify:${user.id}:${user.passwordHash ?? ''}`).slice(0, 32)
}

export function buildMailDeliverer(
  sendMail: AuthOptions['sendMail'],
  mailer: AuthOptions['mailer'],
): ((mail: AuthMailPayload) => void | Promise<void>) | undefined {
  if (sendMail)
    return sendMail
  if (!mailer)
    return undefined
  return async (mail) => {
    await mailer.send({ to: mail.to, subject: mail.subject, text: mail.text, html: mail.html })
  }
}

type MailDeliverer = (mail: AuthMailPayload) => void | Promise<void>

/** A mail sent after the response, so a taken and a new address take the same time to answer; `onFailure` undoes what the sign-up did when it cannot be sent. */
export interface MailInBackground {
  onFailure: () => void | Promise<void>
}

export interface LinkServiceDeps<TUser extends AuthUser = AuthUser> {
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  basePath: string
  defaultRedirect: string
  tokenTtlMs: number
  deliverMail: ((mail: AuthMailPayload) => void | Promise<void>) | undefined
}

export function createLinkService<TUser extends AuthUser = AuthUser>(deps: LinkServiceDeps<TUser>) {
  const { store, sessions, basePath, defaultRedirect, tokenTtlMs, deliverMail } = deps
  const pendingDeliveries = new Set<Promise<void>>()

  async function issueLink(
    kind: 'magic-link' | 'verify-email',
    userId: string | undefined,
    email: string,
    origin: string | undefined,
    redirectTo: string | undefined,
    background?: MailInBackground,
  ): Promise<string> {
    const normalized = normalizeEmail(email)
    const boundUser = kind === 'verify-email' && userId !== undefined ? await sessions.observeAsync(store.getUserById(userId)) : undefined
    const rawToken = boundUser ? `${randomToken(32)}.${verifyBinding(boundUser)}` : randomToken(32)
    const tokenHash = sha256Hex(rawToken)
    await sessions.observeAsync(store.createToken({
      tokenHash,
      ...(userId !== undefined ? { userId } : {}),
      email: normalized,
      kind,
      expiresAt: Date.now() + tokenTtlMs,
    }))

    const next = safeRedirect(redirectTo, defaultRedirect)
    const path = `${basePath}/${LINK_PATHS[kind]}?token=${encodeURIComponent(rawToken)}&redirect=${encodeURIComponent(next)}`
    const url = origin !== undefined ? `${origin.replace(/\/$/, '')}${path}` : path

    if (deliverMail && origin !== undefined) {
      const delivery = deliverLink(deliverMail, kind, normalized, url, tokenHash)
      if (background === undefined) {
        await delivery
      }
      else {
        const tracked = delivery.catch(err => failBackgroundMail(err, background)).finally(() => { pendingDeliveries.delete(tracked) })
        pendingDeliveries.add(tracked)
      }
    }
    return url
  }

  // Mails the link; a mail that cannot be sent takes its token back, so a link that never arrived cannot be used.
  async function deliverLink(send: MailDeliverer, kind: 'magic-link' | 'verify-email', to: string, url: string, tokenHash: string): Promise<void> {
    const mail = LINK_MAILS[kind]
    try {
      await send({
        to,
        subject: mail.subject,
        text: `${mail.text}: ${url}`,
        html: `<p>${mail.html}: <a href="${url}">${mail.label}</a></p>`,
        url,
        kind,
      })
    }
    catch (err) {
      try {
        await sessions.observeAsync(store.consumeToken(tokenHash, kind))
      }
      catch (cleanupErr) {
        console.error('[prunelle/auth] failed to clean up token after mail error:', cleanupErr)
      }
      throw err
    }
  }

  async function failBackgroundMail(err: unknown, background: MailInBackground): Promise<void> {
    console.error('[prunelle/auth] could not send a verification mail:', err)
    try {
      await background.onFailure()
    }
    catch (rollbackErr) {
      console.error('[prunelle/auth] failed to roll back after a mail error:', rollbackErr)
    }
  }

  async function sendVerificationEmail(email: string, origin: string, redirectTo?: string): Promise<string> {
    const normalized = normalizeEmail(email)
    const existing = await sessions.observeAsync(store.getUserByEmail(normalized))
    return issueLink('verify-email', existing?.id, normalized, origin, redirectTo)
  }

  async function sendMagicLink(email: string, origin: string, redirectTo?: string): Promise<string> {
    const normalized = normalizeEmail(email)
    const existing = await sessions.observeAsync(store.getUserByEmail(normalized))
    return issueLink('magic-link', existing?.id, normalized, origin, redirectTo)
  }

  async function consumeLink(kind: 'magic-link' | 'verify-email', rawToken: string): Promise<{ email: string, user: TUser | undefined } | undefined> {
    const consumed = await sessions.observeAsync(store.consumeToken(sha256Hex(rawToken), kind))
    if (!consumed)
      return undefined
    const user = consumed.userId
      ? await sessions.observeAsync(store.getUserById(consumed.userId))
      : await sessions.observeAsync(store.getUserByEmail(consumed.email))
    if (kind === 'verify-email') {
      const dot = rawToken.lastIndexOf('.')
      if (!user || dot <= 0 || !safeEqual(rawToken.slice(dot + 1), verifyBinding(user)))
        return undefined
    }
    return { email: consumed.email, user }
  }

  async function drain(timeoutMs = 5_000): Promise<void> {
    if (pendingDeliveries.size === 0)
      return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.allSettled([...pendingDeliveries]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
          timer.unref?.()
        }),
      ])
    }
    finally {
      if (timer !== undefined)
        clearTimeout(timer)
    }
  }

  return {
    issueLink,
    sendVerificationEmail,
    sendMagicLink,
    consumeLink,
    drain,
  }
}
