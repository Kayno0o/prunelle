// The activity log and the security notices: one call records an event for an account and, for the kinds that matter, mails its owner.

import type { RequestContext, TrustProxy } from 'prunelle/server'
import type { AuthEvent, AuthEventKind, ListEventsOptions } from './events'
import type { AuthMailPayload, AuthOptions } from './index'
import type { AuthStore, AuthUser } from './store'
import { randomToken } from './crypto'
import { isBanActive, AuthBanned } from './events'
import { formatSessionIp, resolveClientIp } from './http'

/** The events that mail the account's owner, each kind switched off on its own through `securityNotices`. */
export type SecurityNoticeKind = 'new-signin' | 'password-changed' | 'factor-added' | 'factor-removed' | 'email-changed'

export type SecurityNotices = boolean | Partial<Record<SecurityNoticeKind, boolean>>

export interface ActivityLogOptions {
  /** Days an event is kept before the prune deletes it (default: 180). */
  retentionDays?: number | undefined
}

const DEFAULT_RETENTION_DAYS = 180

/** Days the log keeps an event; `undefined` when there is no log. */
export function activityRetentionDays(activityLog: boolean | ActivityLogOptions | undefined): number | undefined {
  if (activityLog === false)
    return undefined
  return typeof activityLog === 'object' ? activityLog.retentionDays ?? DEFAULT_RETENTION_DAYS : DEFAULT_RETENTION_DAYS
}
const DAY_MS = 86_400_000
// Past this many earlier sign-ins the log no longer tells a new device from an old one, so the oldest are not looked at.
const DEVICE_HISTORY = 200

const USER_AGENT_MAX = 200
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/g

// The client chooses its User-Agent, and it reaches a mail body and the log: control characters go and the length is capped.
function cleanUserAgent(raw: string | null): string | undefined {
  const cleaned = raw?.replace(CONTROL_CHARACTERS, '').slice(0, USER_AGENT_MAX)
  return cleaned === undefined || cleaned === '' ? undefined : cleaned
}

const NOTICE_OF: Partial<Record<AuthEventKind, SecurityNoticeKind>> = {
  'password.changed': 'password-changed',
  'email.changed': 'email-changed',
  'totp.enabled': 'factor-added',
  'passkey.added': 'factor-added',
  'oauth.linked': 'factor-added',
  'totp.disabled': 'factor-removed',
  'passkey.removed': 'factor-removed',
  'oauth.unlinked': 'factor-removed',
}

const NOTICE_COPY: Record<SecurityNoticeKind, { subject: string, text: string }> = {
  'new-signin': { subject: 'New sign-in to your account', text: 'Your account was signed in to from a device it has not been used from before.' },
  'password-changed': { subject: 'Your password was changed', text: 'The password of your account was changed.' },
  'factor-added': { subject: 'A sign-in method was added to your account', text: 'A two-factor method, a passkey or a linked provider was added to your account.' },
  'factor-removed': { subject: 'A sign-in method was removed from your account', text: 'A two-factor method, a passkey or a linked provider was removed from your account.' },
  'email-changed': { subject: 'The email address of your account was changed', text: 'The email address of your account was changed.' },
}

export interface RecordInput {
  /** The request behind the event, for its address and device. */
  ctx?: RequestContext | undefined
  actorId?: string | undefined
  detail?: string | undefined
  /** Where the notice goes when it is not the account's current address (the old one, after an email change). */
  noticeTo?: string | undefined
}

export interface SecurityDeps<TUser extends AuthUser> {
  store: AuthStore<TUser>
  options: Pick<AuthOptions, 'activityLog' | 'securityNotices' | 'storeIp' | 'storeUserAgent'>
  getTrustProxy: () => TrustProxy
  deliverMail: ((mail: AuthMailPayload) => void | Promise<void>) | undefined
  getSite: () => string | undefined
  defaultRedirect: string
}

export interface SecurityService {
  /** Whether events are recorded: the log is on and the store keeps one. */
  readonly logging: boolean
  /** The time before which a prune deletes events, `undefined` while the log is off. */
  eventsBefore: () => number | undefined
  record: (userId: string, kind: AuthEventKind, input?: RecordInput) => Promise<AuthEvent>
  list: (userId: string, options?: ListEventsOptions) => Promise<AuthEvent[]>
  /** A session opened: logs the sign-in, and mails the owner when the device has not signed in before. */
  signedIn: (ctx: RequestContext, userId: string) => Promise<void>
  /** Throws `AuthBanned` while an admin's ban on the account holds. */
  refuseBanned: (userId: string) => Promise<void>
}

export function createSecurity<TUser extends AuthUser>(deps: SecurityDeps<TUser>): SecurityService {
  const { store, deliverMail, options } = deps
  const logOn = options.activityLog !== false
  const retentionMs = (activityRetentionDays(options.activityLog) ?? 0) * DAY_MS
  const noticeOn = (kind: SecurityNoticeKind): boolean => typeof options.securityNotices === 'object' ? options.securityNotices[kind] !== false : options.securityNotices !== false
  const logging = (): boolean => logOn && store.recordEvent !== undefined

  const clientOf = (ctx: RequestContext | undefined): Pick<AuthEvent, 'ip' | 'userAgent'> => {
    if (ctx === undefined)
      return {}
    const ip = formatSessionIp(resolveClientIp(ctx, deps.getTrustProxy()), options.storeIp ?? 'truncate')
    const userAgent = options.storeUserAgent !== false ? cleanUserAgent(ctx.request.headers.get('user-agent')) : undefined
    return { ...ip !== undefined ? { ip } : {}, ...userAgent !== undefined ? { userAgent } : {} }
  }

  async function notify(kind: SecurityNoticeKind, event: AuthEvent, noticeTo: string | undefined): Promise<void> {
    if (deliverMail === undefined || !noticeOn(kind))
      return
    try {
      const to = noticeTo ?? (await store.getUserById(event.userId))?.email
      if (to === undefined)
        return
      const site = deps.getSite()
      const { subject, text } = NOTICE_COPY[kind]
      const where = [event.userAgent, event.ip === undefined ? undefined : `address ${event.ip}`].filter(part => part !== undefined).join(', ')
      const body = `${text}\n\nWhen: ${new Date(event.at).toISOString()}${where === '' ? '' : `\nFrom: ${where}`}\n\nIf this was not you, change your password and sign out your other sessions.`
      await deliverMail({ to, subject, text: body, url: site === undefined ? '' : new URL(deps.defaultRedirect, site).href, kind, event })
    }
    catch (err) {
      console.error(`[prunelle/auth] could not mail a ${kind} security notice:`, err)
    }
  }

  async function record(userId: string, kind: AuthEventKind, input: RecordInput = {}): Promise<AuthEvent> {
    const event: AuthEvent = { id: randomToken(16), userId, kind, at: Date.now(), ...clientOf(input.ctx), ...input.actorId !== undefined ? { actorId: input.actorId } : {}, ...input.detail !== undefined ? { detail: input.detail } : {} }
    if (logging()) {
      try {
        await store.recordEvent!(event)
      }
      catch (err) {
        console.error('[prunelle/auth] could not record an activity event:', err)
      }
    }
    const notice = NOTICE_OF[kind]
    if (notice !== undefined)
      void notify(notice, event, input.noticeTo)
    return event
  }

  async function signedIn(ctx: RequestContext, userId: string): Promise<void> {
    const device = clientOf(ctx)
    const key = device.userAgent ?? device.ip
    const earlier = logging() && noticeOn('new-signin') && key !== undefined
      ? await store.listEvents?.(userId, { kind: 'signin', limit: DEVICE_HISTORY }) ?? []
      : []
    const event = await record(userId, 'signin', { ctx })
    if (earlier.length > 0 && !earlier.some(past => (past.userAgent ?? past.ip) === key))
      void notify('new-signin', event, undefined)
  }

  return {
    get logging() {
      return logging()
    },
    eventsBefore: () => logOn ? Date.now() - retentionMs : undefined,
    record,
    list: async (userId, options) => await store.listEvents?.(userId, options) ?? [],
    signedIn,
    async refuseBanned(userId) {
      const ban = await store.getBan?.(userId)
      if (isBanActive(ban))
        throw new AuthBanned(ban)
    },
  }
}
