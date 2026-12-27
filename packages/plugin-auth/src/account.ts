import type { UserDataService } from 'prunelle/config'
import type { RequestContext } from 'prunelle/server'
import type { AuthRouteRegistrar } from './http'
import type { OrgError } from './orgs'
import type { SecurityService } from './security'
import type { SessionManager } from './session'
import type { StepUp } from './step-up'
import type { AuthStore, AuthUser, PublicUser, UserExport } from './store'
import { exportUserDataZip, safeRedirect, userDataZipResponse, wantsJson } from 'prunelle/server'
import { fail, formPagePath } from './http'
import { assertCanDeleteUser, deleteUserWithOrgs } from './orgs'
import { toPublicUser } from './store'

/** How recent a sign-in must be to export or delete the account it opened. */
export const FRESH_SIGNIN_MS = 10 * 60 * 1000

// The most events an export carries: a log kept for months holds far fewer.
const EXPORT_EVENTS = 10_000

export interface AccountHooks<TUser extends AuthUser> {
  onExportUser?: ((user: PublicUser<TUser>) => unknown) | undefined
  onDeleteUser?: ((user: PublicUser<TUser>) => void | Promise<void>) | undefined
}

export interface AccountService<TUser extends AuthUser> {
  exportUser(userId: string): Promise<UserExport<TUser> | null>
  exportUserZip(userId: string): Promise<Uint8Array<ArrayBuffer> | null>
  deleteUser(userId: string): Promise<void>
  /** The plugin keeping the app's own rows about a user, once the server runs: it may register after auth. */
  readUserDataFrom(source: () => UserDataService | undefined): void
}

export function createAccountService<TUser extends AuthUser>(
  store: AuthStore<TUser>,
  sessions: SessionManager<TUser>,
  hooks: AccountHooks<TUser>,
  security?: SecurityService,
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
        ...security?.logging ? { events: await security.list(userId, { limit: EXPORT_EVENTS }) } : {},
        ...hooks.onExportUser ? { app: await hooks.onExportUser(dump.user) } : {},
        ...data ? { data } : {},
      }
    },
    async exportUserZip(userId) {
      const dump = await this.exportUser(userId)
      return dump ? exportUserDataZip(dump as unknown as Record<string, unknown>) : null
    },
    async deleteUser(userId) {
      const user = await sessions.observeAsync(store.getUserById(userId))
      if (!user)
        return
      await assertCanDeleteUser(store, sessions, userId)
      await hooks.onDeleteUser?.(toPublicUser(user))
      await userData()?.deleteUser(userId)
      await deleteUserWithOrgs(store, sessions, userId)
    },
  }
}

interface AccountRoutesDeps<TUser extends AuthUser> {
  authRoute: AuthRouteRegistrar
  sessions: SessionManager<TUser>
  stepUp: StepUp<TUser>
  account: AccountService<TUser>
  clearPendingCookie: (ctx: RequestContext) => void
}

export const REAUTH_REQUIRED = 'Sign in again to confirm it is you: exporting or deleting an account, or changing how you sign in, needs a sign-in from the last 10 minutes'

/** The answer to a sensitive change (export, delete, a sign-in factor, the password) sent while an admin is acting as the account. */
export function refusedWhileActing(ctx: RequestContext): Response {
  return ctx.json({ ok: false, error: 'This change is refused while an admin is acting as this account: stop acting first', code: 'acting-as' }, { status: 403 })
}

// A form or a link from a page goes back to it with the refusal's code, which `auth.formMessage(url)` reads; a JSON caller gets `json`.
export function refuse(ctx: RequestContext, code: 'account.reauth-required' | 'account.last-owner' | 'account.last-signin-method', json: () => Response): Response {
  const back = formPagePath(ctx, 'error', code)
  return back === undefined ? json() : ctx.redirect(back, 303)
}

/** After a sign-in factor is added or removed: every other session of the user ends, as one may be the attacker's, and this one carries on under a new cookie. */
export async function keepOnlyThisSession<TUser extends AuthUser>(ctx: RequestContext, sessions: SessionManager<TUser>, store: AuthStore<TUser>, userId: string): Promise<void> {
  const current = await sessions.resolve(ctx)
  await sessions.observeAsync(store.deleteUserSessions(userId))
  await sessions.createSessionForUser(userId, ctx, undefined, { silent: true, signedInAt: current?.user.id === userId ? current.session.createdAt : undefined })
}

export function registerAccountRoutes<TUser extends AuthUser>({ authRoute, sessions, stepUp, account, clearPendingCookie }: AccountRoutesDeps<TUser>): void {
  // A POST carries the password or code that proves a stale session (`stepUp`), which a link's query string must not.
  for (const method of ['GET', 'POST'] as const) {
    authRoute(method, '/me/export', { limit: 'account-export', readBody: method === 'POST' }, async (ctx, body) => {
      const resolved = await stepUp(ctx, body)
      if (resolved instanceof Response)
        return resolved
      const dump = await account.exportUser(resolved.user.id)
      const wantsZip = ctx.url.searchParams.get('format') === 'zip' || ctx.request.headers.get('accept')?.includes('application/zip') === true
      if (wantsZip)
        return userDataZipResponse((dump ?? {}) as Record<string, unknown>)
      return ctx.json(dump, { status: 200, headers: { 'content-disposition': 'attachment; filename="account.json"' } })
    })
  }

  authRoute('POST', '/me/delete', { limit: 'account-delete', readBody: true }, async (ctx, body) => {
    const resolved = await stepUp(ctx, body)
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
