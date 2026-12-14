// What an admin does to other accounts (ban, unban, read their activity, act as them) and what an account reads of its own activity.

import type { RequestContext } from 'prunelle/server'
import type { AuthBan, AuthEvent, ListEventsOptions } from './events'
import type { AuthRouteRegistrar } from './http'
import type { SecurityService } from './security'
import type { SessionManager } from './session'
import type { AuthSession, AuthStore, AuthUser, PublicUser } from './store'
import { isBanActive } from './events'
import { fail, parseBody, parseJsonBody } from './http'
import { toPublicUser } from './store'

/** The role `guard({ role })` and `auth.hasRole()` already call an admin: the account holds it, or a role the `roles` hierarchy says includes it. */
export const ADMIN_ROLE = 'admin'

export interface AdminError extends Error {
  status: number
}

function adminError(status: number, message: string): AdminError {
  return Object.assign(new Error(`prunelle: ${message}`), { status })
}

export interface BanInput {
  reason: string
  /** When the ban ends; none keeps it until an admin lifts it. */
  until?: Date | number | undefined
  /** The admin setting it, recorded in the log. */
  by?: string | undefined
}

export interface AdminService {
  banUser: (userId: string, input: BanInput) => Promise<AuthBan>
  unbanUser: (userId: string, by?: string) => Promise<boolean>
  getBan: (userId: string) => Promise<AuthBan | undefined>
  listEvents: (userId: string, options?: ListEventsOptions) => Promise<AuthEvent[]>
  actAs: (ctx: RequestContext, userId: string) => Promise<AuthSession>
  stopActing: (ctx: RequestContext) => Promise<AuthSession | undefined>
}

interface AdminDeps<TUser extends AuthUser> {
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  security: SecurityService
  hasRole: (user: Pick<AuthUser, 'roles'> | undefined, role: string) => boolean
}

export function createAdminService<TUser extends AuthUser>({ store, sessions, security, hasRole }: AdminDeps<TUser>): AdminService {
  const userOrThrow = async (userId: string): Promise<TUser> => {
    const user = await sessions.observeAsync(store.getUserById(userId))
    if (user === undefined)
      throw adminError(404, 'no account has this id')
    return user
  }

  const requireAdminSession = async (ctx: RequestContext): Promise<{ user: PublicUser<TUser>, session: AuthSession }> => {
    const resolved = await sessions.resolve(ctx)
    if (resolved === undefined)
      throw adminError(401, 'authentication required')
    if (resolved.session.impersonatorId !== undefined || !hasRole(resolved.user, ADMIN_ROLE))
      throw adminError(403, `acting as an account needs a session of an account holding the ${ADMIN_ROLE} role, and not one already acting as someone`)
    return resolved
  }

  return {
    async banUser(userId, { reason, until, by }) {
      if (store.setBan === undefined)
        throw new Error('prunelle: the AuthStore has no setBan, getBan and clearBan, so no account can be banned: implement them, or use memoryAuthStore, sqliteAuthStore or postgresAuthStore.')
      const user = await userOrThrow(userId)
      const end = until instanceof Date ? until.getTime() : until
      if (reason.trim() === '')
        throw adminError(400, 'a ban needs a reason')
      if (end !== undefined && !(end > Date.now()))
        throw adminError(400, 'a ban must end in the future: leave `until` out to keep it until it is lifted')
      if (user.id === by)
        throw adminError(400, 'an admin cannot ban their own account')
      const ban: AuthBan = { userId, reason: reason.trim(), bannedAt: Date.now(), ...end !== undefined ? { until: end } : {}, ...by !== undefined ? { by } : {} }
      await sessions.observeAsync(store.setBan(ban))
      await sessions.observeAsync(store.deleteUserSessions(userId))
      await security.record(userId, 'account.banned', { actorId: by, detail: ban.reason })
      return ban
    },
    async unbanUser(userId, by) {
      if (!isBanActive(await store.getBan?.(userId)))
        return false
      await store.clearBan?.(userId)
      await security.record(userId, 'account.unbanned', { actorId: by })
      return true
    },
    async getBan(userId) {
      const ban = await store.getBan?.(userId)
      return isBanActive(ban) ? ban : undefined
    },
    listEvents: security.list,
    async actAs(ctx, userId) {
      const { user: admin, session: adminSession } = await requireAdminSession(ctx)
      const target = await userOrThrow(userId)
      if (target.id === admin.id)
        throw adminError(400, 'an admin cannot act as their own account')
      if (hasRole(target, ADMIN_ROLE))
        throw adminError(403, `an admin cannot act as an account holding the ${ADMIN_ROLE} role`)
      const session = await sessions.createSessionForUser(target.id, ctx, toPublicUser(target), { impersonatorId: admin.id, signedInAt: adminSession.createdAt })
      await security.record(target.id, 'act-as.started', { ctx, actorId: admin.id })
      await security.record(admin.id, 'act-as.started', { ctx, actorId: admin.id, detail: target.id })
      return session
    },
    async stopActing(ctx) {
      const resolved = await sessions.resolve(ctx)
      const adminId = resolved?.session.impersonatorId
      if (resolved === undefined || adminId === undefined)
        throw adminError(409, 'this session is not acting as an account')
      await sessions.signOut(ctx)
      await security.record(resolved.user.id, 'act-as.stopped', { ctx, actorId: adminId })
      await security.record(adminId, 'act-as.stopped', { ctx, actorId: adminId, detail: resolved.user.id })
      const admin = await sessions.observeAsync(store.getUserById(adminId))
      if (admin === undefined || !hasRole(admin, ADMIN_ROLE))
        return undefined
      return await sessions.createSessionForUser(admin.id, ctx, toPublicUser(admin), { silent: true, signedInAt: resolved.session.createdAt })
    },
  }
}

interface AdminRoutesDeps<TUser extends AuthUser> {
  authRoute: AuthRouteRegistrar
  sessions: SessionManager<TUser>
  admin: AdminService
  hasRole: AdminDeps<TUser>['hasRole']
}

const MAX_PAGE = 500

function listOptions(ctx: RequestContext): ListEventsOptions {
  const limit = Number(ctx.url.searchParams.get('limit'))
  const before = Number(ctx.url.searchParams.get('before'))
  return { limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_PAGE) : undefined, before: before > 0 ? before : undefined }
}

// `until` as milliseconds or a date string; `undefined` for none (left out, JSON `null` or empty), `NaN` for one that reads as neither.
function parseUntil(raw: unknown): number | undefined {
  if (raw === undefined || raw === null)
    return undefined
  if (typeof raw === 'number')
    return Number.isFinite(raw) ? raw : Number.NaN
  if (typeof raw !== 'string')
    return Number.NaN
  if (raw.trim() === '')
    return undefined
  return /^\d+$/.test(raw.trim()) ? Number(raw) : Date.parse(raw)
}

// The ban body as the route reads it: `until` may be a JSON number, which `readStringFields` would drop.
async function readBanBody(ctx: RequestContext): Promise<{ reason: string, until: unknown } | Response> {
  if (!(ctx.request.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
    const fields = await parseBody(ctx)
    return fields instanceof Response ? fields : { reason: fields.reason ?? '', until: fields.until }
  }
  const json = await parseJsonBody(ctx)
  if (json instanceof Response)
    return json
  return { reason: typeof json.reason === 'string' ? json.reason : '', until: json.until }
}

export function registerAdminRoutes<TUser extends AuthUser>({ authRoute, sessions, admin, hasRole }: AdminRoutesDeps<TUser>): void {
  // The service refuses with a status; a route answers it as JSON.
  const answer = async (ctx: RequestContext, work: () => Promise<Response>): Promise<Response> => {
    try {
      return await work()
    }
    catch (err) {
      const status = (err as Partial<AdminError>).status
      if (typeof status === 'number')
        return fail(ctx, status, (err as Error).message.replace(/^prunelle: /, ''))
      throw err
    }
  }

  authRoute('GET', '/me/activity', {}, async (ctx) => {
    const resolved = await sessions.resolve(ctx)
    if (resolved === undefined)
      return fail(ctx, 401, 'Authentication required')
    return ctx.json({ ok: true, events: await admin.listEvents(resolved.user.id, listOptions(ctx)) })
  })

  const adminOnly = async (ctx: RequestContext): Promise<Response | undefined> => {
    const resolved = await sessions.resolve(ctx)
    if (resolved === undefined)
      return fail(ctx, 401, 'Authentication required')
    return resolved.session.impersonatorId === undefined && hasRole(resolved.user, ADMIN_ROLE) ? undefined : fail(ctx, 403, `This needs the ${ADMIN_ROLE} role`)
  }

  authRoute('GET', '/admin/users/:id/activity', {}, ctx => answer(ctx, async () =>
    await adminOnly(ctx) ?? ctx.json({ ok: true, events: await admin.listEvents(ctx.params.id ?? '', listOptions(ctx)) })))

  authRoute('POST', '/admin/users/:id/ban', { limit: 'admin' }, ctx => answer(ctx, async () => {
    const denied = await adminOnly(ctx)
    if (denied !== undefined)
      return denied
    const body = await readBanBody(ctx)
    if (body instanceof Response)
      return body
    const until = parseUntil(body.until)
    if (Number.isNaN(until))
      return fail(ctx, 400, '`until` must be a date or a time in milliseconds')
    const ban = await admin.banUser(ctx.params.id ?? '', { reason: body.reason, until, by: (await sessions.resolve(ctx))?.user.id })
    return ctx.json({ ok: true, ban })
  }))

  authRoute('POST', '/admin/users/:id/unban', { limit: 'admin' }, ctx => answer(ctx, async () => {
    const denied = await adminOnly(ctx)
    return denied ?? ctx.json({ ok: true, unbanned: await admin.unbanUser(ctx.params.id ?? '', (await sessions.resolve(ctx))?.user.id) })
  }))

  authRoute('POST', '/admin/users/:id/act-as', { limit: 'admin' }, ctx => answer(ctx, async () => {
    const session = await admin.actAs(ctx, ctx.params.id ?? '')
    return ctx.json({ ok: true, user: (await sessions.resolve(ctx))?.user, expiresAt: session.expiresAt })
  }))

  authRoute('POST', '/admin/stop-acting', { limit: 'admin' }, ctx => answer(ctx, async () => {
    const session = await admin.stopActing(ctx)
    return ctx.json({ ok: true, ...session === undefined ? {} : { user: (await sessions.resolve(ctx))?.user } })
  }))
}
