// HTTP routes for organizations: create, invite, accept invitation, update member role, remove/leave member.

import type { RequestContext } from 'prunelle/server'
import type { AuthLimits, AuthRouteRegistrar } from './http'
import type { OrgError, OrgManager } from './orgs'
import type { SessionManager } from './session'
import type { AuthUser, Organization } from './store'
import { safeRedirect, wantsJson } from 'prunelle/server'
import { refusedWhileActing } from './account'
import { fail, isValidEmail, linkConfirmPage } from './http'
import { normalizeEmail } from './store'

export interface OrgRoutesDeps<TUser extends AuthUser = AuthUser> {
  authRoute: AuthRouteRegistrar
  limits: AuthLimits
  sessions: SessionManager<TUser>
  orgs: OrgManager
  defaultRedirect: string
  hasMailTransport: boolean
  mailedLinkOrigin: (url: URL) => string | undefined
}

function respondOrgErr(ctx: RequestContext, err: unknown): Response {
  const oe = err as Partial<OrgError>
  const status = typeof oe?.status === 'number' ? oe.status : 400
  const message = err instanceof Error ? err.message : 'Organization request failed'
  return fail(ctx, status, message)
}

// An admin acting as an account sees its organizations but changes none of them in its name.
async function ownSession<TUser extends AuthUser>(ctx: RequestContext, sessions: SessionManager<TUser>): Promise<Response | NonNullable<Awaited<ReturnType<SessionManager<TUser>['resolve']>>>> {
  const resolved = await sessions.resolve(ctx)
  if (!resolved)
    return fail(ctx, 401, 'Authentication required')
  return resolved.session.impersonatorId === undefined ? resolved : refusedWhileActing(ctx)
}

function isAdminRole(role: string): boolean {
  return role === 'owner' || role === 'admin'
}

function registerOrgMemberRoutes<TUser extends AuthUser>(
  deps: OrgRoutesDeps<TUser>,
  resolveOrgParam: (body: Record<string, string>) => Promise<Organization | undefined>,
): void {
  const { authRoute, sessions, orgs, defaultRedirect } = deps

  authRoute('POST', '/orgs/member/role', { limit: 'orgs-member', readBody: true }, async (ctx, body) => {
    const resolved = await ownSession(ctx, sessions)
    if (resolved instanceof Response)
      return resolved

    const org = await resolveOrgParam(body)
    const caller = org ? await orgs.getOrgMember(org.id, resolved.user.id) : undefined
    if (!org || !caller || !isAdminRole(caller.role))
      return fail(ctx, 403, 'Forbidden')

    const targetUserId = (body.userId ?? '').trim()
    const newRole = (body.role ?? '').trim()
    if (!targetUserId || !newRole)
      return fail(ctx, 400, 'userId and role are required')

    const target = await orgs.getOrgMember(org.id, targetUserId)
    if (!target)
      return fail(ctx, 404, 'Member not found')
    if ((target.role === 'owner' || newRole === 'owner') && caller.role !== 'owner')
      return fail(ctx, 403, 'Only organization owners can change owner roles')

    try {
      const membership = await orgs.updateOrgMemberRole(org.id, targetUserId, newRole)
      if (!membership)
        return fail(ctx, 404, 'Member not found')
      if (wantsJson(ctx.request))
        return ctx.json({ ok: true, membership }, { status: 200 })
      return ctx.redirect(safeRedirect(body.redirect ?? body.next, defaultRedirect), 303)
    }
    catch (err) {
      return respondOrgErr(ctx, err)
    }
  })

  authRoute('POST', '/orgs/member/remove', { limit: 'orgs-member', readBody: true }, async (ctx, body) => {
    const resolved = await ownSession(ctx, sessions)
    if (resolved instanceof Response)
      return resolved

    const org = await resolveOrgParam(body)
    const targetUserId = (body.userId ?? '').trim() || resolved.user.id
    const isSelfLeave = targetUserId === resolved.user.id
    const caller = org ? await orgs.getOrgMember(org.id, resolved.user.id) : undefined
    if (!org || !caller)
      return fail(ctx, 403, 'Forbidden')
    if (!isSelfLeave && !isAdminRole(caller.role))
      return fail(ctx, 403, 'Forbidden')

    const target = await orgs.getOrgMember(org.id, targetUserId)
    if (!target)
      return fail(ctx, 404, 'Member not found')
    if (!isSelfLeave && target.role === 'owner' && caller.role !== 'owner')
      return fail(ctx, 403, 'Only organization owners can remove another owner')

    try {
      await orgs.removeOrgMember(org.id, targetUserId)
      if (wantsJson(ctx.request))
        return ctx.json({ ok: true }, { status: 200 })
      return ctx.redirect(safeRedirect(body.redirect ?? body.next, defaultRedirect), 303)
    }
    catch (err) {
      return respondOrgErr(ctx, err)
    }
  })
}

export function registerOrgRoutes<TUser extends AuthUser = AuthUser>(deps: OrgRoutesDeps<TUser>): void {
  const { authRoute, limits, sessions, orgs, defaultRedirect, hasMailTransport, mailedLinkOrigin } = deps

  async function resolveOrgParam(body: Record<string, string>): Promise<Organization | undefined> {
    const ref = (body.orgId ?? body.org ?? body.slug ?? '').trim()
    return ref ? orgs.getOrg(ref) : undefined
  }

  authRoute('POST', '/orgs', { limit: 'orgs', readBody: true }, async (ctx, body) => {
    const resolved = await ownSession(ctx, sessions)
    if (resolved instanceof Response)
      return resolved
    try {
      const org = await orgs.createOrg(resolved.user.id, {
        name: body.name ?? '',
        ...(body.slug ? { slug: body.slug } : {}),
      })
      if (wantsJson(ctx.request))
        return ctx.json({ ok: true, org }, { status: 201 })
      return ctx.redirect(safeRedirect(body.redirect ?? body.next, defaultRedirect), 303)
    }
    catch (err) {
      return respondOrgErr(ctx, err)
    }
  })

  authRoute('POST', '/orgs/invite', { limit: 'orgs-invite', readBody: true }, async (ctx, body) => {
    const resolved = await ownSession(ctx, sessions)
    if (resolved instanceof Response)
      return resolved

    const org = await resolveOrgParam(body)
    const caller = org ? await orgs.getOrgMember(org.id, resolved.user.id) : undefined
    if (!org || !caller || !isAdminRole(caller.role))
      return fail(ctx, 403, 'Forbidden')

    const role = (body.role?.trim()) || 'member'
    if (role === 'owner' && caller.role !== 'owner')
      return fail(ctx, 403, 'Only organization owners can invite another owner')

    const email = normalizeEmail(body.email ?? '')
    if (!isValidEmail(email))
      return fail(ctx, 400, 'Please enter a valid email address')

    const linkOrigin = mailedLinkOrigin(ctx.url)
    if (hasMailTransport && linkOrigin === undefined) {
      console.error(`[prunelle/auth] refusing to mail an organization invite for host ${ctx.url.host}: set the auth \`site\` option to the public origin`)
      return fail(ctx, 500, 'Invitation links are not configured')
    }

    const limited = await limits.limitMail(ctx, email, 'org-invite')
    if (limited)
      return limited

    const redirectTarget = safeRedirect(body.redirect ?? body.next, defaultRedirect)
    try {
      const { invitation } = await orgs.inviteToOrg(org.id, {
        email,
        role,
        invitedBy: resolved.user.id,
        origin: linkOrigin,
        redirectTo: redirectTarget,
      })
      if (wantsJson(ctx.request)) {
        return ctx.json({
          ok: true,
          invitation: {
            id: invitation.id,
            orgId: invitation.orgId,
            email: invitation.email,
            role: invitation.role,
            expiresAt: invitation.expiresAt,
            createdAt: invitation.createdAt,
          },
        }, { status: 201 })
      }
      return ctx.redirect(redirectTarget, 303)
    }
    catch (err) {
      return respondOrgErr(ctx, err)
    }
  })

  authRoute('GET', '/orgs/invite/accept', { limit: 'orgs-accept' }, (ctx) => {
    const token = ctx.url.searchParams.get('token') ?? ''
    if (!token)
      return fail(ctx, 400, 'Missing token')
    return linkConfirmPage(
      { title: 'Accept organization invitation', button: 'Accept invitation' },
      { token, redirect: ctx.url.searchParams.get('redirect') ?? '' },
    )
  })

  authRoute('POST', '/orgs/invite/accept', { limit: 'orgs-accept', readBody: true }, async (ctx, body) => {
    const resolved = await ownSession(ctx, sessions)
    if (resolved instanceof Response)
      return resolved

    const token = body.token ?? ctx.url.searchParams.get('token') ?? ''
    const redirectTarget = safeRedirect(body.redirect ?? body.next ?? ctx.url.searchParams.get('redirect'), defaultRedirect)
    try {
      const { org, membership } = await orgs.acceptOrgInvite(token, resolved.user.id)
      if (wantsJson(ctx.request))
        return ctx.json({ ok: true, org, membership }, { status: 200 })
      return ctx.redirect(redirectTarget, 303)
    }
    catch (err) {
      return respondOrgErr(ctx, err)
    }
  })

  registerOrgMemberRoutes(deps, resolveOrgParam)
}
