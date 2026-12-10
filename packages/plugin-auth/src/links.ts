// One-time emailed link issuance & verification (magic links and email verification) with signup mail-delay equalization.

import type { AuthMailPayload, AuthOptions } from './index'
import type { SessionManager } from './session'
import type { AuthStore, AuthUser } from './store'
import { safeEqual, safeRedirect } from 'prunelle/server'
import { randomToken, sha256Hex } from './crypto'
import { escapeHtml } from './http'
import { bindToken, tokenTag } from './link-binder'
import { normalizeEmail } from './store'

export type LinkKind = 'magic-link' | 'verify-email' | 'reset-password' | 'change-email'

const LINK_PATHS: Record<LinkKind, string> = {
  'magic-link': 'magic-link/verify',
  'verify-email': 'verify-email',
  'reset-password': 'reset-password',
  'change-email': 'change-email/confirm',
}
const LINK_MAILS: Record<LinkKind, { subject: string, text: string, html: string, label: string }> = {
  'magic-link': { subject: 'Your sign-in link', text: 'Sign in using this one-time link', html: 'Click to sign in', label: 'Sign in' },
  'verify-email': { subject: 'Verify your email address', text: 'Confirm your email address using this one-time link', html: 'Click to verify your email address', label: 'Verify email' },
  'reset-password': { subject: 'Reset your password', text: 'Reset your password using this one-time link', html: 'Click to reset your password', label: 'Reset password' },
  'change-email': { subject: 'Confirm your new email address', text: 'Confirm that this is the new email address of your account using this one-time link', html: 'Click to use this as the email address of your account', label: 'Confirm email address' },
}

const TAG_PREFIXES: Record<LinkKind, string> = { 'magic-link': 'magic', 'verify-email': 'verify', 'reset-password': 'reset', 'change-email': 'change' }

// A tag of the user's current password, carried by every emailed link so a password reset, change or first set invalidates earlier links. A magic link asked for an address with no account carries the tag of no user, so it dies once the account exists.
function passwordTag(kind: LinkKind, user: { id: string, passwordHash?: string | undefined } | undefined): string {
  return sha256Hex(`${TAG_PREFIXES[kind]}:${user?.id ?? ''}:${user?.passwordHash ?? ''}`).slice(0, 32)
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

/** A mail sent after the response, so the mailer's delay does not tell a taken address from a new one; `onFailure` undoes what the sign-up did when it cannot be sent. */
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
  let lastExpiry = 0

  async function issueLink(
    kind: LinkKind,
    userId: string | undefined,
    email: string,
    origin: string | undefined,
    redirectTo: string | undefined,
    background?: MailInBackground,
    binder?: string,
  ): Promise<string> {
    const normalized = normalizeEmail(email)
    const boundUser = userId !== undefined ? await sessions.observeAsync(store.getUserById(userId)) : undefined
    const tagged = boundUser || kind === 'magic-link'
      ? `${randomToken(32)}.${passwordTag(kind, boundUser)}`
      : randomToken(32)
    const rawToken = binder !== undefined && tagged.includes('.') ? bindToken(tagged, binder, normalized) : tagged
    const tokenHash = sha256Hex(rawToken)
    // Strictly later than the last one issued here, so "expires before" tells an older link from a newer one even within a millisecond.
    const expiresAt = lastExpiry = Math.max(Date.now() + tokenTtlMs, lastExpiry + 1)
    await sessions.observeAsync(store.createToken({
      tokenHash,
      ...(userId !== undefined ? { userId } : {}),
      email: normalized,
      kind,
      expiresAt,
    }))

    const next = safeRedirect(redirectTo, defaultRedirect)
    const path = `${basePath}/${LINK_PATHS[kind]}?token=${encodeURIComponent(rawToken)}&redirect=${encodeURIComponent(next)}`
    const url = origin !== undefined ? `${origin.replace(/\/$/, '')}${path}` : path

    // Once the new link is out, it replaces the older live ones of its kind, so a mail that leaked earlier stops working; a mail that fails to send leaves them.
    const revokeOlder = async (): Promise<void> => {
      if (userId === undefined)
        return
      try {
        await sessions.observeAsync(store.deleteUserTokens?.(userId, kind, expiresAt))
      }
      catch (err) {
        console.error('[prunelle/auth] could not revoke the older links:', err)
      }
    }
    if (deliverMail && origin !== undefined) {
      const delivery = deliverLink(deliverMail, kind, normalized, url, tokenHash, revokeOlder)
      if (background === undefined) {
        await delivery
      }
      else {
        const tracked = delivery.catch(err => failBackgroundMail(err, background, kind)).finally(() => { pendingDeliveries.delete(tracked) })
        pendingDeliveries.add(tracked)
      }
    }
    else {
      await revokeOlder()
    }
    return url
  }

  // Mails the link; a mail that cannot be sent takes its token back, so a link that never arrived cannot be used.
  async function deliverLink(send: MailDeliverer, kind: LinkKind, to: string, url: string, tokenHash: string, afterSent: () => Promise<void>): Promise<void> {
    const mail = LINK_MAILS[kind]
    try {
      await send({
        to,
        subject: mail.subject,
        text: `${mail.text}: ${url}`,
        html: `<p>${mail.html}: <a href="${escapeHtml(url)}">${mail.label}</a></p>`,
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
    await afterSent()
  }

  async function failBackgroundMail(err: unknown, background: MailInBackground, kind: LinkKind): Promise<void> {
    console.error(`[prunelle/auth] could not send a ${kind} mail:`, err)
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

  async function sendMagicLink(email: string, origin: string, redirectTo?: string, binder?: string): Promise<string> {
    const normalized = normalizeEmail(email)
    const existing = await sessions.observeAsync(store.getUserByEmail(normalized))
    return issueLink('magic-link', existing?.id, normalized, origin, redirectTo, undefined, binder)
  }

  async function sendPasswordResetEmail(email: string, origin: string, redirectTo?: string, background?: MailInBackground, binder?: string): Promise<string | undefined> {
    const normalized = normalizeEmail(email)
    const existing = await sessions.observeAsync(store.getUserByEmail(normalized))
    if (!existing)
      return undefined
    return issueLink('reset-password', existing.id, existing.email, origin, redirectTo, background, binder)
  }

  async function consumeLink(kind: LinkKind, rawToken: string): Promise<{ email: string, user: TUser | undefined } | undefined> {
    const consumed = await sessions.observeAsync(store.consumeToken(sha256Hex(rawToken), kind))
    if (!consumed)
      return undefined
    const user = consumed.userId
      ? await sessions.observeAsync(store.getUserById(consumed.userId))
      : await sessions.observeAsync(store.getUserByEmail(consumed.email))
    const tag = tokenTag(rawToken)
    if ((kind !== 'magic-link' && !user) || tag === undefined || !safeEqual(tag, passwordTag(kind, user)))
      return undefined
    return { email: consumed.email, user }
  }

  // Whether `rawToken` can still be used, so a spent or expired link is refused before anything is shown for it; true when the store cannot say.
  async function isLive(kind: LinkKind, rawToken: string): Promise<boolean> {
    return (await sessions.observeAsync(store.hasToken?.(sha256Hex(rawToken), kind))) ?? true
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
    sendPasswordResetEmail,
    consumeLink,
    isLive,
    drain,
  }
}
