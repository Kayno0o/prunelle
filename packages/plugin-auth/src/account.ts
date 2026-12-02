import type { UserDataService } from 'prunelle/config'
import type { RequestContext } from 'prunelle/server'
import type { AuthRouteRegistrar } from './http'
import type { OrgError } from './orgs'
import type { SessionManager } from './session'
import type { AuthSession, AuthStore, AuthUser, PublicUser, UserExport } from './store'
import { safeRedirect, wantsJson } from 'prunelle/server'
import { fail, formPagePath } from './http'
import { leaveOrgsForDeletion } from './orgs'
import { toPublicUser } from './store'

/** How recent a sign-in must be to export or delete the account it opened. */
export const FRESH_SIGNIN_MS = 10 * 60 * 1000

export interface AccountHooks<TUser extends AuthUser> {
  onExportUser?: ((user: PublicUser<TUser>) => unknown) | undefined
  onDeleteUser?: ((user: PublicUser<TUser>) => void | Promise<void>) | undefined
}

export interface AccountService<TUser extends AuthUser> {
  exportUser(userId: string): Promise<UserExport<TUser> | null>
  deleteUser(userId: string): Promise<void>
  /** The plugin keeping the app's own rows about a user, once the server runs: it may register after auth. */
  readUserDataFrom(source: () => UserDataService | undefined): void
}

export function createAccountService<TUser extends AuthUser>(
  store: AuthStore<TUser>,
  sessions: SessionManager<TUser>,
  hooks: AccountHooks<TUser>,
): AccountService<TUser> {
  let userData: () => UserDataService | undefined = () => undefined
  return {
    readUserDataFrom(source) {
      userData = source
    },
    async exportUser(userId) {
      const dump = await sessions.observeAsync(store.exportUser(userId))
      if (!dump)
        return dump
      const data = await userData()?.exportUser(userId)
      return {
        ...dump,
        ...hooks.onExportUser ? { app: await hooks.onExportUser(dump.user) } : {},
        ...data ? { data } : {},
      }
    },
    async deleteUser(userId) {
      const user = await sessions.observeAsync(store.getUserById(userId))
      if (!user)
        return
      const { deleted: orgIds, undo } = await leaveOrgsForDeletion(store, sessions, userId)
      try {
        await hooks.onDeleteUser?.(toPublicUser(user))
        await userData()?.deleteUser(userId)
      }
      catch (err) {
        await undo()
        throw err
      }
      for (const orgId of orgIds)
        await store.deleteOrg?.(orgId)
      await sessions.observeAsync(store.deleteUser(userId))
    },
  }
}

interface AccountRoutesDeps<TUser extends AuthUser> {
  authRoute: AuthRouteRegistrar
  sessions: SessionManager<TUser>
  account: AccountService<TUser>
  clearPendingCookie: (ctx: RequestContext) => void
}

export const REAUTH_REQUIRED = 'Sign in again to confirm it is you: exporting or deleting an account, or changing how you sign in, needs a sign-in from the last 10 minutes'

// A form or a link from a page goes back to it with the refusal's code, which `auth.formMessage(url)` reads; a JSON caller gets `json`.
function refuse(ctx: RequestContext, code: 'account.reauth-required' | 'account.last-owner', json: () => Response): Response {
  const back = formPagePath(ctx, 'error', code)
  return back === undefined ? json() : ctx.redirect(back, 303)
}

/** The signed-in user when the session opened in the last `FRESH_SIGNIN_MS`; else the refusal, `401` signed out and `403` `reauth-required` on a stale session. */
export async function freshSignin<TUser extends AuthUser>(ctx: RequestContext, sessions: SessionManager<TUser>): Promise<{ user: PublicUser<TUser>, session: AuthSession } | Response> {
  const resolved = await sessions.resolve(ctx)
  if (!resolved)
    return fail(ctx, 401, 'Authentication required')
  if (Date.now() - resolved.session.createdAt > FRESH_SIGNIN_MS)
    return refuse(ctx, 'account.reauth-required', () => ctx.json({ ok: false, error: REAUTH_REQUIRED, code: 'reauth-required' }, { status: 403 }))
  return resolved
}

/** After a sign-in factor is added or removed: every other session of the user ends, as one may be the attacker's, and this one carries on under a new cookie. */
export async function keepOnlyThisSession<TUser extends AuthUser>(ctx: RequestContext, sessions: SessionManager<TUser>, store: AuthStore<TUser>, userId: string): Promise<void> {
  await sessions.observeAsync(store.deleteUserSessions(userId))
  await sessions.createSessionForUser(userId, ctx)
}

export function registerAccountRoutes<TUser extends AuthUser>({ authRoute, sessions, account, clearPendingCookie }: AccountRoutesDeps<TUser>): void {
  authRoute('GET', '/me/export', { limit: 'account-export' }, async (ctx) => {
    const resolved = await freshSignin(ctx, sessions)
    if (resolved instanceof Response)
      return resolved
    const dump = await account.exportUser(resolved.user.id)
    return ctx.json(dump, { status: 200, headers: { 'content-disposition': 'attachment; filename="account.json"' } })
  })

  authRoute('POST', '/me/delete', { limit: 'account-delete', readBody: true }, async (ctx, body) => {
    const resolved = await freshSignin(ctx, sessions)
    if (resolved instanceof Response)
      return resolved
    try {
      await account.deleteUser(resolved.user.id)
    }
    catch (err) {
      const status = (err as Partial<OrgError>).status
      if (status === 409)
        return refuse(ctx, 'account.last-owner', () => fail(ctx, 409, (err as Error).message.replace(/^prunelle: /, '')))
      throw err
    }
    clearPendingCookie(ctx)
    await sessions.signOut(ctx)
    if (wantsJson(ctx.request))
      return ctx.json({ ok: true })
    return ctx.redirect(safeRedirect(body.redirect ?? body.next, '/'), 303)
  })
}
