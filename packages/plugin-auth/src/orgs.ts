// Organization management (orgs, members, roles, mail invitations) and organization-aware route guards.

import type { Middleware, RequestContext } from 'prunelle/server'
import type { AuthMailPayload, GuardOptions } from './index'
import type { SessionManager } from './session'
import type { AuthSession, AuthStore, AuthUser, Organization, OrgInvitation, OrgMembership, PublicUser, UserOrgSummary } from './store'
import { safeRedirect, wantsJson } from 'prunelle/server'
import { randomToken, sha256Hex } from './crypto'
import { escapeHtml, fail, isValidEmail } from './http'
import { normalizeEmail } from './store'
import type { RemoveOrgMemberResult } from './store-ext'
import { createKeyedLock } from './store-ext'
import { AuthStoreConflict } from './store-errors'

const ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const MAX_ORG_ROLE_LENGTH = 64
const DEFAULT_ORG_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000

function validateOrgRole(raw: string): string {
  const role = raw.trim()
  if (!role)
    throw orgError(400, 'prunelle: organization role is required')
  if (role.length > MAX_ORG_ROLE_LENGTH)
    throw orgError(400, `prunelle: organization role must be at most ${MAX_ORG_ROLE_LENGTH} characters`)
  return role
}

export interface OrgError extends Error {
  status: number
}

function orgError(status: number, message: string): OrgError {
  const err = new Error(message) as OrgError
  err.status = status
  return err
}

// One in-process lock per store, shared by the org API and account deletion, for a store without the atomic last-owner methods.
const orgLocks = new WeakMap<object, ReturnType<typeof createKeyedLock>>()

function orgLockFor(store: object): ReturnType<typeof createKeyedLock> {
  let lock = orgLocks.get(store)
  if (lock === undefined) {
    lock = createKeyedLock()
    orgLocks.set(store, lock)
  }
  return lock
}

/** Removes a member unless they are the org's last owner, in one step: through the store's atomic method, else under the store's in-process lock. */
export async function removeMemberUnlessLastOwner<TUser extends AuthUser>(store: AuthStore<TUser>, sessions: SessionManager<TUser>, orgId: string, userId: string): Promise<RemoveOrgMemberResult> {
  if (store.removeOrgMemberIfNotLastOwner)
    return await sessions.observeAsync(store.removeOrgMemberIfNotLastOwner(orgId, userId))
  const os = requireOrgStore(store)
  return orgLockFor(store)(orgId, async () => {
    const current = await sessions.observeAsync(os.getOrgMember(orgId, userId))
    if (!current)
      return 'not-found'
    if (current.role === 'owner' && (await sessions.observeAsync(os.listOrgMembers(orgId))).filter(m => m.role === 'owner').length <= 1)
      return 'last-owner'
    return await sessions.observeAsync(os.removeOrgMember(orgId, userId)) ? 'removed' : 'not-found'
  })
}

function lastOwnerAccountError(orgName: string): OrgError {
  return orgError(409, `prunelle: this account is the last owner of "${orgName}": make another member owner, or delete the organization, before deleting the account`)
}

function withSortedLocks<T>(lock: ReturnType<typeof createKeyedLock>, keys: readonly string[], fn: () => Promise<T>): Promise<T> {
  const next = (idx: number): Promise<T> => idx >= keys.length ? fn() : lock(keys[idx]!, () => next(idx + 1))
  return next(0)
}

/** Non-mutating check run before `onDeleteUser`: refuses with 409 when the user is currently the last owner of any multi-member org. */
export async function assertCanDeleteUser<TUser extends AuthUser>(store: AuthStore<TUser>, sessions: SessionManager<TUser>, userId: string): Promise<void> {
  if (!store.listUserOrgMemberships || !store.listOrgMembers)
    return
  for (const { org, role } of await sessions.observeAsync(store.listUserOrgMemberships(userId))) {
    if (role !== 'owner')
      continue
    const members = await sessions.observeAsync(store.listOrgMembers(org.id))
    if (members.length > 1 && members.filter(m => m.role === 'owner').length <= 1)
      throw lastOwnerAccountError(org.name)
  }
}

/** Atomically enforces org last-owner invariants, deletes solo orgs, and deletes the user; throws 409 if the user is the last owner of a multi-member org. */
export async function deleteUserWithOrgs<TUser extends AuthUser>(store: AuthStore<TUser>, sessions: SessionManager<TUser>, userId: string): Promise<void> {
  if (store.deleteUserIfNotLastOwner) {
    const res = await sessions.observeAsync(store.deleteUserIfNotLastOwner(userId))
    if (res.status === 'last-owner')
      throw lastOwnerAccountError(res.orgName)
    return
  }
  if (!store.listUserOrgMemberships || !store.listOrgMembers) {
    await sessions.observeAsync(store.deleteUser(userId))
    return
  }
  const lock = orgLockFor(store)
  let lockedIds = (await sessions.observeAsync(store.listUserOrgMemberships(userId))).map(m => m.org.id).sort()
  while (true) {
    let retryIds: string[] | undefined
    await withSortedLocks(lock, lockedIds, async () => {
      const current = await sessions.observeAsync(store.listUserOrgMemberships!(userId))
      const currentIds = current.map(m => m.org.id).sort()
      if (currentIds.some(id => !lockedIds.includes(id))) {
        retryIds = [...new Set([...lockedIds, ...currentIds])].sort()
        return
      }
      const soloOrgIds: string[] = []
      for (const { org, role } of current) {
        if (role !== 'owner')
          continue
        const members = await sessions.observeAsync(store.listOrgMembers!(org.id))
        if (members.length === 1)
          soloOrgIds.push(org.id)
        else if (members.filter(m => m.role === 'owner').length <= 1)
          throw lastOwnerAccountError(org.name)
      }
      for (const orgId of soloOrgIds)
        await sessions.observeAsync(store.deleteOrg?.(orgId))
      await sessions.observeAsync(store.deleteUser(userId))
    })
    if (retryIds === undefined)
      return
    lockedIds = retryIds
  }
}

export function slugifyOrgName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export interface CreateOrgInput {
  name: string
  slug?: string | undefined
}

export interface InviteToOrgInput {
  email: string
  role?: string | undefined
  invitedBy: string
  origin?: string | undefined
  redirectTo?: string | undefined
}

export interface OrgManagerDeps<TUser extends AuthUser = AuthUser> {
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  basePath: string
  defaultRedirect: string
  requireEmailVerification?: boolean | undefined
  orgInviteTtlMs?: number | undefined
  deliverMail?: ((mail: AuthMailPayload) => void | Promise<void>) | undefined
}

export interface OrgManager {
  createOrg(ownerUserId: string, input: CreateOrgInput): Promise<Organization>
  getOrg(idOrSlug: string): Promise<Organization | undefined>
  listUserOrgs(userId: string): Promise<UserOrgSummary[]>
  listOrgMembers(orgId: string): Promise<OrgMembership[]>
  getOrgMember(orgId: string, userId: string): Promise<OrgMembership | undefined>
  addOrgMember(orgId: string, userId: string, role?: string): Promise<OrgMembership>
  updateOrgMemberRole(orgId: string, userId: string, role: string): Promise<OrgMembership | undefined>
  removeOrgMember(orgId: string, userId: string): Promise<boolean>
  inviteToOrg(orgId: string, input: InviteToOrgInput): Promise<{ invitation: OrgInvitation, url: string }>
  acceptOrgInvite(token: string, userId: string): Promise<{ org: Organization, membership: OrgMembership }>
  revokeOrgInvite(orgId: string, inviteId: string): Promise<boolean>
  deleteOrg(orgId: string): Promise<void>
}

function requireOrgStore<TUser extends AuthUser>(store: AuthStore<TUser>) {
  if (
    !store.createOrg || !store.getOrgById || !store.getOrgBySlug || !store.deleteOrg
    || !store.getOrgMember || !store.listOrgMembers || !store.listUserOrgMemberships
    || !store.addOrgMember || !store.updateOrgMemberRole || !store.removeOrgMember
    || !store.createOrgInvite || !store.getOrgInviteByTokenHash || !store.deleteOrgInvite || !store.consumeOrgInvite
  ) {
    throw orgError(500, 'prunelle: configured AuthStore does not support organizations')
  }
  return {
    createOrg: store.createOrg.bind(store),
    getOrgById: store.getOrgById.bind(store),
    getOrgBySlug: store.getOrgBySlug.bind(store),
    deleteOrg: store.deleteOrg.bind(store),
    getOrgMember: store.getOrgMember.bind(store),
    listOrgMembers: store.listOrgMembers.bind(store),
    listUserOrgMemberships: store.listUserOrgMemberships.bind(store),
    addOrgMember: store.addOrgMember.bind(store),
    updateOrgMemberRole: store.updateOrgMemberRole.bind(store),
    removeOrgMember: store.removeOrgMember.bind(store),
    createOrgInvite: store.createOrgInvite.bind(store),
    getOrgInviteByTokenHash: store.getOrgInviteByTokenHash.bind(store),
    deleteOrgInvite: store.deleteOrgInvite.bind(store),
    consumeOrgInvite: store.consumeOrgInvite.bind(store),
  }
}

function createInviteMethods<TUser extends AuthUser>(
  deps: OrgManagerDeps<TUser>,
  inviteTtlMs: number,
): Pick<OrgManager, 'inviteToOrg' | 'acceptOrgInvite' | 'revokeOrgInvite'> {
  const { store, sessions, basePath, defaultRedirect, deliverMail } = deps
  return {
    async inviteToOrg(orgId, input) {
      const os = requireOrgStore(store)
      const org = await sessions.observeAsync(os.getOrgById(orgId))
      if (!org)
        throw orgError(404, 'prunelle: organization not found')
      const email = normalizeEmail(input.email)
      if (!isValidEmail(email))
        throw orgError(400, 'prunelle: please enter a valid email address')
      const role = validateOrgRole(input.role !== undefined ? input.role : 'member')

      const rawToken = randomToken(32)
      const tokenHash = sha256Hex(rawToken)
      const now = Date.now()
      const invitation = await sessions.observeAsync(os.createOrgInvite({
        id: crypto.randomUUID(),
        orgId: org.id,
        email,
        role,
        invitedBy: input.invitedBy,
        tokenHash,
        expiresAt: now + inviteTtlMs,
        createdAt: now,
      }))

      const next = safeRedirect(input.redirectTo, defaultRedirect)
      const path = `${basePath}/orgs/invite/accept?token=${encodeURIComponent(rawToken)}&redirect=${encodeURIComponent(next)}`
      const url = input.origin !== undefined ? `${input.origin.replace(/\/$/, '')}${path}` : path

      if (deliverMail && input.origin !== undefined) {
        try {
          await deliverMail({
            to: email,
            subject: `You're invited to join ${org.name}`,
            text: `You have been invited to join ${org.name} as ${role}. Accept your invitation: ${url}`,
            html: `<p>You have been invited to join <strong>${escapeHtml(org.name)}</strong> as ${escapeHtml(role)}: <a href="${escapeHtml(url)}">Accept invitation</a></p>`,
            url,
            kind: 'org-invite',
          })
        }
        catch (err) {
          try {
            await sessions.observeAsync(os.deleteOrgInvite(org.id, invitation.id))
          }
          catch (rollbackErr) {
            console.error('[prunelle/auth] failed to roll back org invite after mail error:', rollbackErr)
          }
          throw err
        }
      }

      return { invitation, url }
    },

    async acceptOrgInvite(token, userId) {
      const os = requireOrgStore(store)
      const trimmed = token.trim()
      if (!trimmed)
        throw orgError(400, 'prunelle: invitation token is required')
      const tokenHash = sha256Hex(trimmed)
      const invite = await sessions.observeAsync(os.getOrgInviteByTokenHash(tokenHash))
      if (!invite || invite.expiresAt <= Date.now())
        throw orgError(400, 'prunelle: invalid or expired organization invitation')

      const user = await sessions.observeAsync(store.getUserById(userId))
      if (!user)
        throw orgError(404, 'prunelle: user not found')
      if (deps.requireEmailVerification && !user.emailVerified)
        throw orgError(403, 'prunelle: verify your email address before accepting this invitation')
      if (normalizeEmail(user.email) !== normalizeEmail(invite.email))
        throw orgError(403, 'prunelle: invitation email does not match your account')

      const org = await sessions.observeAsync(os.getOrgById(invite.orgId))
      if (!org)
        throw orgError(404, 'prunelle: organization no longer exists')

      const consumed = await sessions.observeAsync(os.consumeOrgInvite(tokenHash))
      if (!consumed)
        throw orgError(400, 'prunelle: invitation has already been used')

      try {
        const existing = await sessions.observeAsync(os.getOrgMember(org.id, user.id))
        const membership = existing ?? await sessions.observeAsync(os.addOrgMember({
          orgId: org.id,
          userId: user.id,
          role: consumed.role,
          createdAt: Date.now(),
        }))
        return { org, membership }
      }
      catch (err) {
        // The invitee did nothing wrong: put the invitation back so the same link works once the store recovers.
        try {
          await sessions.observeAsync(os.createOrgInvite(consumed))
        }
        catch (restoreErr) {
          console.error('[prunelle/auth] failed to restore an org invite after a failed acceptance:', restoreErr)
        }
        throw err
      }
    },

    async revokeOrgInvite(orgId, inviteId) {
      const os = requireOrgStore(store)
      return await sessions.observeAsync(os.deleteOrgInvite(orgId, inviteId))
    },
  }
}

export function createOrgManager<TUser extends AuthUser = AuthUser>(deps: OrgManagerDeps<TUser>): OrgManager {
  const { store, sessions } = deps
  const inviteTtlMs = deps.orgInviteTtlMs ?? DEFAULT_ORG_INVITE_TTL_MS
  const invites = createInviteMethods(deps, inviteTtlMs)
  const withOrgLock = orgLockFor(store)

  async function getOrg(idOrSlug: string): Promise<Organization | undefined> {
    const os = requireOrgStore(store)
    const trimmed = idOrSlug.trim()
    if (!trimmed)
      return undefined
    const byId = await sessions.observeAsync(os.getOrgById(trimmed))
    if (byId)
      return byId
    return await sessions.observeAsync(os.getOrgBySlug(trimmed.toLowerCase()))
  }

  async function assertNotLastOwner(orgId: string, userId: string, action: 'remove' | 'demote'): Promise<OrgMembership | undefined> {
    const os = requireOrgStore(store)
    const current = await sessions.observeAsync(os.getOrgMember(orgId, userId))
    if (!current)
      return undefined
    if (current.role === 'owner') {
      const members = await sessions.observeAsync(os.listOrgMembers(orgId))
      const ownerCount = members.filter(m => m.role === 'owner').length
      if (ownerCount <= 1)
        throw orgError(400, `prunelle: cannot ${action} the last owner of an organization`)
    }
    return current
  }

  return {
    async createOrg(ownerUserId, input) {
      const os = requireOrgStore(store)
      const name = input.name.trim()
      if (!name)
        throw orgError(400, 'prunelle: organization name is required')
      const slug = (input.slug?.trim().toLowerCase()) || slugifyOrgName(name)
      if (!ORG_SLUG_RE.test(slug))
        throw orgError(400, 'prunelle: organization slug must contain only lowercase letters, numbers, and hyphens')
      const owner = await sessions.observeAsync(store.getUserById(ownerUserId))
      if (!owner)
        throw orgError(404, 'prunelle: owner user not found')
      const existing = await sessions.observeAsync(os.getOrgBySlug(slug))
      if (existing)
        throw orgError(409, `prunelle: organization slug "${slug}" already exists`)

      const now = Date.now()
      let org: Organization
      try {
        org = await sessions.observeAsync(os.createOrg({
          id: crypto.randomUUID(),
          slug,
          name,
          createdAt: now,
          updatedAt: now,
        }))
      }
      catch (err) {
        // Two requests for one slug can both pass the check above; the store refuses the second.
        throw err instanceof AuthStoreConflict ? orgError(409, `prunelle: organization slug "${slug}" already exists`) : err
      }
      try {
        await sessions.observeAsync(os.addOrgMember({
          orgId: org.id,
          userId: ownerUserId,
          role: 'owner',
          createdAt: now,
        }))
      }
      catch (err) {
        try {
          await sessions.observeAsync(os.deleteOrg(org.id))
        }
        catch (cleanupErr) {
          console.error('[prunelle/auth] failed to clean up orphan organization after addOrgMember error:', cleanupErr)
        }
        throw err
      }
      return org
    },

    getOrg,

    async listUserOrgs(userId) {
      const os = requireOrgStore(store)
      return await sessions.observeAsync(os.listUserOrgMemberships(userId))
    },

    async listOrgMembers(orgId) {
      const os = requireOrgStore(store)
      return await sessions.observeAsync(os.listOrgMembers(orgId))
    },

    async getOrgMember(orgId, userId) {
      const os = requireOrgStore(store)
      return await sessions.observeAsync(os.getOrgMember(orgId, userId))
    },

    async addOrgMember(orgId, userId, role = 'member') {
      const os = requireOrgStore(store)
      const cleanRole = validateOrgRole(role)
      const insert = async () => {
        const org = await sessions.observeAsync(os.getOrgById(orgId))
        if (!org)
          throw orgError(404, 'prunelle: organization not found')
        const user = await sessions.observeAsync(store.getUserById(userId))
        if (!user)
          throw orgError(404, 'prunelle: user not found')
        const existing = await sessions.observeAsync(os.getOrgMember(orgId, userId))
        if (existing)
          throw orgError(409, 'prunelle: user is already a member of this organization')
        return await sessions.observeAsync(os.addOrgMember({
          orgId,
          userId,
          role: cleanRole,
          createdAt: Date.now(),
        }))
      }
      return store.deleteUserIfNotLastOwner ? insert() : withOrgLock(orgId, insert)
    },

    async updateOrgMemberRole(orgId, userId, role) {
      const os = requireOrgStore(store)
      const cleanRole = validateOrgRole(role)
      if (store.updateOrgMemberRoleIfNotLastOwner) {
        const res = await sessions.observeAsync(store.updateOrgMemberRoleIfNotLastOwner(orgId, userId, cleanRole))
        if (res.status === 'last-owner')
          throw orgError(400, 'prunelle: cannot demote the last owner of an organization')
        return res.status === 'updated' ? res.membership : undefined
      }
      return withOrgLock(orgId, async () => {
        const current = await sessions.observeAsync(os.getOrgMember(orgId, userId))
        if (!current)
          return undefined
        if (current.role === 'owner' && cleanRole !== 'owner')
          await assertNotLastOwner(orgId, userId, 'demote')
        return await sessions.observeAsync(os.updateOrgMemberRole(orgId, userId, cleanRole))
      })
    },

    async removeOrgMember(orgId, userId) {
      const res = await removeMemberUnlessLastOwner(store, sessions, orgId, userId)
      if (res === 'last-owner')
        throw orgError(400, 'prunelle: cannot remove the last owner of an organization')
      return res === 'removed'
    },

    ...invites,

    async deleteOrg(orgId) {
      const os = requireOrgStore(store)
      await sessions.observeAsync(os.deleteOrg(orgId))
    },
  }
}

async function resolveGuardOrgRef(
  orgOpt: NonNullable<GuardOptions['org']>,
  ctx: RequestContext,
): Promise<string | undefined> {
  if (orgOpt === true)
    return ctx.params.org ?? ctx.params.orgId ?? ctx.params.slug
  if (typeof orgOpt === 'string')
    return Object.hasOwn(ctx.params, orgOpt) ? ctx.params[orgOpt] : undefined
  if (typeof orgOpt === 'function')
    return await orgOpt(ctx)
  return undefined
}

// Built-in org roles by rank: a guard for one lets the higher ones through. A custom role matches only itself.
const ORG_ROLE_RANK: Readonly<Record<string, number>> = { member: 1, admin: 2, owner: 3 }

function hasOrgRole(held: string, wanted: readonly string[]): boolean {
  const rank = ORG_ROLE_RANK[held]
  return wanted.some(role => role === held || (rank !== undefined && rank > (ORG_ROLE_RANK[role] ?? Infinity)))
}

export function createAuthGuard<TUser extends AuthUser>(
  resolve: (ctx: RequestContext) => Promise<{ user: PublicUser<TUser>, session: AuthSession } | undefined>,
  orgs: OrgManager,
  hasRole: (user: PublicUser<TUser>, role: string) => boolean,
  guardOpts: GuardOptions<TUser> = {},
): Middleware {
  const roles = guardOpts.role === undefined ? undefined : (Array.isArray(guardOpts.role) ? guardOpts.role : [guardOpts.role])
  return async (ctx, next) => {
    const resolved = await resolve(ctx)
    if (!resolved) {
      if (!wantsJson(ctx.request) && guardOpts.redirectTo) {
        const nextParam = encodeURIComponent(ctx.url.pathname + ctx.url.search)
        const sep = guardOpts.redirectTo.includes('?') ? '&' : '?'
        return ctx.redirect(`${guardOpts.redirectTo}${sep}next=${nextParam}`, 302)
      }
      return fail(ctx, 401, 'Authentication required')
    }

    if (guardOpts.org) {
      const ref = await resolveGuardOrgRef(guardOpts.org, ctx)
      if (!ref)
        return fail(ctx, 403, 'Forbidden')
      const org = await orgs.getOrg(ref)
      if (!org)
        return fail(ctx, 403, 'Forbidden')
      const membership = await orgs.getOrgMember(org.id, resolved.user.id)
      if (!membership)
        return fail(ctx, 403, 'Forbidden')
      if (roles && !hasOrgRole(membership.role, roles))
        return fail(ctx, 403, 'Forbidden')
      ctx.locals.org = org
      ctx.locals.orgMembership = membership
    }
    else if (roles && !roles.some(role => hasRole(resolved.user, role))) {
      return fail(ctx, 403, 'Forbidden')
    }

    if (guardOpts.allow && !(await guardOpts.allow(resolved.user, ctx)))
      return fail(ctx, 403, 'Forbidden')
    return next()
  }
}
