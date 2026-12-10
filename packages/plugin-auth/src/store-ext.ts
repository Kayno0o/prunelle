// Extended AuthStore types (TOTP 2FA, Passkeys/WebAuthn, Organizations) and in-memory implementation.
// All extension methods are optional on `AuthStore` so existing custom stores remain 100% compatible.

import { duplicate, missingParent } from './store-errors'

export interface TotpRecord {
  userId: string
  /** AES-256-GCM encrypted base32 secret (`v1.<iv>.<ciphertext>`). */
  encryptedSecret: string
  enabled: boolean
  /** Last accepted 30-second TOTP time step (prevents replay within the same window). */
  lastUsedStep?: number | undefined
  createdAt: number
  updatedAt: number
}

export interface RecoveryCodeRecord {
  id: string
  userId: string
  codeHash: string
  salt: string
  createdAt: number
}

export interface PasskeyRecord {
  /** Base64url-encoded WebAuthn credential ID. */
  id: string
  userId: string
  /** JSON-serialized JWK public key derived from the COSE key. */
  publicKeyJwk: string
  /** COSE algorithm identifier: -7 (ES256), -257 (RS256), -8 (EdDSA). */
  algorithm: number
  signCount: number
  transports?: string[] | undefined
  name?: string | undefined
  aaguid?: string | undefined
  createdAt: number
  lastUsedAt?: number | undefined
}

export interface PasskeySummary {
  id: string
  name?: string | undefined
  createdAt: number
  lastUsedAt?: number | undefined
  transports?: string[] | undefined
}

export interface Organization {
  id: string
  slug: string
  name: string
  createdAt: number
  updatedAt: number
}

export interface OrgMembership {
  orgId: string
  userId: string
  role: string
  createdAt: number
}

export interface OrgInvitation {
  id: string
  orgId: string
  email: string
  role: string
  invitedBy: string
  tokenHash: string
  expiresAt: number
  createdAt: number
}

export interface UserOrgSummary {
  org: Organization
  role: string
  joinedAt: number
}

export interface UserExportExt {
  totp?: { enabled: boolean, createdAt: number, recoveryCodesRemaining: number } | undefined
  passkeys?: PasskeySummary[] | undefined
  organizations?: Array<{ orgId: string, slug: string, name: string, role: string, joinedAt: number }> | undefined
  /** Pending invitations to the user's own email. */
  invitations?: Array<{ id: string, orgId: string, email: string, role: string, expiresAt: number, createdAt: number }> | undefined
  /** Pending invitations the user sent, without the invitee's email: that address is the invitee's data, not the sender's. */
  sentInvitations?: Array<{ id: string, orgId: string, role: string, expiresAt: number, createdAt: number }> | undefined
}

/** Splits the unexpired invitations naming a user into the ones they received and the ones they sent, oldest first. */
export function userInvitationsExport(invites: readonly OrgInvitation[], email: string, userId: string): Required<Pick<UserExportExt, 'invitations' | 'sentInvitations'>> {
  const sorted = [...invites].sort((a, b) => a.createdAt - b.createdAt)
  return {
    invitations: sorted.filter(inv => inv.email === email).map(({ id, orgId, email, role, expiresAt, createdAt }) => ({ id, orgId, email, role, expiresAt, createdAt })),
    sentInvitations: sorted.filter(inv => inv.invitedBy === userId).map(({ id, orgId, role, expiresAt, createdAt }) => ({ id, orgId, role, expiresAt, createdAt })),
  }
}

export type UpdateOrgMemberRoleResult
  = | { status: 'updated', membership: OrgMembership }
    | { status: 'not-found' }
    | { status: 'last-owner' }

export type RemoveOrgMemberResult = 'removed' | 'not-found' | 'last-owner'

const waysInLocks = new WeakMap<object, ReturnType<typeof createKeyedLock>>()

/** The lock, per store, that a provider unlink and a passkey removal share when the store cannot do their check and write in one step. */
export function waysInLockFor(store: object): ReturnType<typeof createKeyedLock> {
  let lock = waysInLocks.get(store)
  if (lock === undefined) {
    lock = createKeyedLock()
    waysInLocks.set(store, lock)
  }
  return lock
}

/** Serializes async operations sharing a key within one process, cleaning up map entries once idle. */
export function createKeyedLock(): <T>(key: string, fn: () => Promise<T>) => Promise<T> {
  const queues = new Map<string, Promise<void>>()
  return async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = queues.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => current)
    queues.set(key, tail)
    await prev
    try {
      return await fn()
    }
    finally {
      release()
      if (queues.get(key) === tail)
        queues.delete(key)
    }
  }
}

export interface AuthStoreExt {
  getTotp?(userId: string): TotpRecord | undefined | Promise<TotpRecord | undefined>
  setTotp?(record: TotpRecord): void | Promise<void>
  /** Stores the confirmed record and replaces the user's recovery codes as one transaction, so a failure leaves the enrollment pending. Without it, prunelle writes the codes first and the record second. */
  enableTotp?(record: TotpRecord, codes: RecoveryCodeRecord[]): void | Promise<void>
  advanceTotpStep?(userId: string, step: number, updatedAt: number): boolean | Promise<boolean>
  deleteTotp?(userId: string): void | Promise<void>
  listRecoveryCodes?(userId: string): RecoveryCodeRecord[] | Promise<RecoveryCodeRecord[]>
  setRecoveryCodes?(userId: string, codes: RecoveryCodeRecord[]): void | Promise<void>
  consumeRecoveryCode?(id: string): boolean | Promise<boolean>
  deleteRecoveryCodes?(userId: string): void | Promise<void>

  getPasskey?(credentialId: string): PasskeyRecord | undefined | Promise<PasskeyRecord | undefined>
  listPasskeys?(userId: string): PasskeyRecord[] | Promise<PasskeyRecord[]>
  createPasskey?(record: PasskeyRecord): void | Promise<void>
  updatePasskeyUsage?(credentialId: string, signCount: number, lastUsedAt: number): void | Promise<void>
  /** Atomically verifies and advances a passkey's signature counter (allowing `0 -> 0` for counter-less authenticators, otherwise requiring strict increase); returns `true` when updated. */
  advancePasskeyUsage?(credentialId: string, signCount: number, lastUsedAt: number): boolean | Promise<boolean>
  deletePasskey?(userId: string, credentialId: string): boolean | Promise<boolean>
  deleteUserPasskeys?(userId: string): void | Promise<void>

  createOrg?(org: Organization): Organization | Promise<Organization>
  getOrgById?(id: string): Organization | undefined | Promise<Organization | undefined>
  getOrgBySlug?(slug: string): Organization | undefined | Promise<Organization | undefined>
  deleteOrg?(orgId: string): void | Promise<void>
  getOrgMember?(orgId: string, userId: string): OrgMembership | undefined | Promise<OrgMembership | undefined>
  listOrgMembers?(orgId: string): OrgMembership[] | Promise<OrgMembership[]>
  listUserOrgMemberships?(userId: string): UserOrgSummary[] | Promise<UserOrgSummary[]>
  addOrgMember?(membership: OrgMembership): OrgMembership | Promise<OrgMembership>
  updateOrgMemberRole?(orgId: string, userId: string, role: string): OrgMembership | undefined | Promise<OrgMembership | undefined>
  updateOrgMemberRoleIfNotLastOwner?(orgId: string, userId: string, role: string): UpdateOrgMemberRoleResult | Promise<UpdateOrgMemberRoleResult>
  removeOrgMember?(orgId: string, userId: string): boolean | Promise<boolean>
  removeOrgMemberIfNotLastOwner?(orgId: string, userId: string): RemoveOrgMemberResult | Promise<RemoveOrgMemberResult>
  createOrgInvite?(invite: OrgInvitation): OrgInvitation | Promise<OrgInvitation>
  getOrgInviteByTokenHash?(tokenHash: string): OrgInvitation | undefined | Promise<OrgInvitation | undefined>
  listOrgInvites?(orgId: string): OrgInvitation[] | Promise<OrgInvitation[]>
  deleteOrgInvite?(orgId: string, inviteId: string): boolean | Promise<boolean>
  consumeOrgInvite?(tokenHash: string): OrgInvitation | undefined | Promise<OrgInvitation | undefined>
}

export function toPasskeySummary(record: PasskeyRecord): PasskeySummary {
  return {
    id: record.id,
    createdAt: record.createdAt,
    ...(record.name !== undefined ? { name: record.name } : {}),
    ...(record.lastUsedAt !== undefined ? { lastUsedAt: record.lastUsedAt } : {}),
    ...(record.transports !== undefined ? { transports: [...record.transports] } : {}),
  }
}

export type DeleteUserOrgsPlan
  = | { status: 'ok', soloOrgIds: string[] }
    | { status: 'last-owner', orgName: string }

export interface MemoryStoreExtHooks {
  methods: Required<AuthStoreExt>
  exportUserExt: (userId: string, email: string, now: number) => UserExportExt
  prepareDeleteUserOrgs: (userId: string) => DeleteUserOrgsPlan
  deleteUserExt: (userId: string, email: string | undefined) => void
  pruneExpiredExt: (now: number) => void
}

interface MemoryExtState {
  totp: Map<string, TotpRecord>
  recoveryCodes: Map<string, RecoveryCodeRecord>
  passkeys: Map<string, PasskeyRecord>
  orgs: Map<string, Organization>
  orgsBySlug: Map<string, string>
  orgMembers: Map<string, OrgMembership>
  orgInvites: Map<string, OrgInvitation>
}

const memberKey = (orgId: string, userId: string): string => `${orgId}:${userId}`

function buildMemoryTotpPasskeyMethods(state: MemoryExtState, userExists: (userId: string) => boolean) {
  const clonePasskey = (rec: PasskeyRecord): PasskeyRecord => ({
    ...rec,
    ...(rec.transports ? { transports: [...rec.transports] } : {}),
  })
  return {
    getTotp(userId: string): TotpRecord | undefined {
      const rec = state.totp.get(userId)
      return rec ? { ...rec } : undefined
    },
    setTotp(record: TotpRecord): void {
      if (!userExists(record.userId))
        throw missingParent()
      state.totp.set(record.userId, { ...record })
    },
    enableTotp(record: TotpRecord, codes: RecoveryCodeRecord[]): void {
      if (!userExists(record.userId) || codes.some(code => !userExists(code.userId)))
        throw missingParent()
      state.totp.set(record.userId, { ...record })
      for (const [id, rec] of state.recoveryCodes) {
        if (rec.userId === record.userId)
          state.recoveryCodes.delete(id)
      }
      for (const rec of codes)
        state.recoveryCodes.set(rec.id, { ...rec })
    },
    advanceTotpStep(userId: string, step: number, updatedAt: number): boolean {
      const rec = state.totp.get(userId)
      if (!rec || !rec.enabled || (rec.lastUsedStep !== undefined && rec.lastUsedStep >= step))
        return false
      rec.lastUsedStep = step
      rec.updatedAt = updatedAt
      return true
    },
    deleteTotp(userId: string): void {
      state.totp.delete(userId)
    },
    listRecoveryCodes(userId: string): RecoveryCodeRecord[] {
      const out: RecoveryCodeRecord[] = []
      for (const rec of state.recoveryCodes.values()) {
        if (rec.userId === userId)
          out.push({ ...rec })
      }
      return out
    },
    setRecoveryCodes(userId: string, codes: RecoveryCodeRecord[]): void {
      if (codes.some(code => !userExists(code.userId)))
        throw missingParent()
      for (const [id, rec] of state.recoveryCodes) {
        if (rec.userId === userId)
          state.recoveryCodes.delete(id)
      }
      for (const rec of codes)
        state.recoveryCodes.set(rec.id, { ...rec })
    },
    consumeRecoveryCode(id: string): boolean {
      return state.recoveryCodes.delete(id)
    },
    deleteRecoveryCodes(userId: string): void {
      for (const [id, rec] of state.recoveryCodes) {
        if (rec.userId === userId)
          state.recoveryCodes.delete(id)
      }
    },
    getPasskey(credentialId: string): PasskeyRecord | undefined {
      const rec = state.passkeys.get(credentialId)
      return rec ? clonePasskey(rec) : undefined
    },
    listPasskeys(userId: string): PasskeyRecord[] {
      const out: PasskeyRecord[] = []
      for (const rec of state.passkeys.values()) {
        if (rec.userId === userId)
          out.push(clonePasskey(rec))
      }
      out.sort((a, b) => a.createdAt - b.createdAt)
      return out
    },
    createPasskey(record: PasskeyRecord): void {
      if (state.passkeys.has(record.id))
        throw duplicate('passkeys.id')
      if (!userExists(record.userId))
        throw missingParent()
      state.passkeys.set(record.id, clonePasskey(record))
    },
    updatePasskeyUsage(credentialId: string, signCount: number, lastUsedAt: number): void {
      const rec = state.passkeys.get(credentialId)
      if (rec) {
        rec.signCount = signCount
        rec.lastUsedAt = lastUsedAt
      }
    },
    advancePasskeyUsage(credentialId: string, signCount: number, lastUsedAt: number): boolean {
      const rec = state.passkeys.get(credentialId)
      if (!rec || (rec.signCount > 0 ? signCount <= rec.signCount : signCount < 0))
        return false
      rec.signCount = signCount
      rec.lastUsedAt = lastUsedAt
      return true
    },
    deletePasskey(userId: string, credentialId: string): boolean {
      const rec = state.passkeys.get(credentialId)
      if (!rec || rec.userId !== userId)
        return false
      return state.passkeys.delete(credentialId)
    },
    deleteUserPasskeys(userId: string): void {
      for (const [id, rec] of state.passkeys) {
        if (rec.userId === userId)
          state.passkeys.delete(id)
      }
    },
  }
}

function countMemoryOrgOwners(state: MemoryExtState, orgId: string): number {
  let owners = 0
  for (const m of state.orgMembers.values()) {
    if (m.orgId === orgId && m.role === 'owner')
      owners++
  }
  return owners
}

function assertNewMemoryInvite(state: MemoryExtState, invite: OrgInvitation): void {
  if (!state.orgs.has(invite.orgId))
    throw missingParent()
  if ([...state.orgInvites.values()].some(existing => existing.id === invite.id))
    throw duplicate('org_invites.id')
  if (state.orgInvites.has(invite.tokenHash))
    throw duplicate('org_invites.token_hash')
}

function buildMemoryOrgMethods(state: MemoryExtState, userExists: (userId: string) => boolean) {
  return {
    createOrg(org: Organization): Organization {
      const copy: Organization = { ...org, slug: org.slug.toLowerCase() }
      if (state.orgs.has(copy.id))
        throw duplicate('orgs.id')
      if (state.orgsBySlug.has(copy.slug))
        throw duplicate('orgs.slug')
      state.orgs.set(copy.id, copy)
      state.orgsBySlug.set(copy.slug, copy.id)
      return { ...copy }
    },
    getOrgById(id: string): Organization | undefined {
      const rec = state.orgs.get(id)
      return rec ? { ...rec } : undefined
    },
    getOrgBySlug(slug: string): Organization | undefined {
      const id = state.orgsBySlug.get(slug.toLowerCase())
      if (id === undefined)
        return undefined
      const rec = state.orgs.get(id)
      return rec ? { ...rec } : undefined
    },
    deleteOrg(orgId: string): void {
      const rec = state.orgs.get(orgId)
      if (rec)
        state.orgsBySlug.delete(rec.slug)
      state.orgs.delete(orgId)
      for (const [k, m] of state.orgMembers) {
        if (m.orgId === orgId)
          state.orgMembers.delete(k)
      }
      for (const [k, inv] of state.orgInvites) {
        if (inv.orgId === orgId)
          state.orgInvites.delete(k)
      }
    },
    getOrgMember(orgId: string, userId: string): OrgMembership | undefined {
      const m = state.orgMembers.get(memberKey(orgId, userId))
      return m ? { ...m } : undefined
    },
    listOrgMembers(orgId: string): OrgMembership[] {
      const out: OrgMembership[] = []
      for (const m of state.orgMembers.values()) {
        if (m.orgId === orgId)
          out.push({ ...m })
      }
      out.sort((a, b) => a.createdAt - b.createdAt)
      return out
    },
    listUserOrgMemberships(userId: string): UserOrgSummary[] {
      const out: UserOrgSummary[] = []
      for (const m of state.orgMembers.values()) {
        if (m.userId !== userId)
          continue
        const org = state.orgs.get(m.orgId)
        if (org)
          out.push({ org: { ...org }, role: m.role, joinedAt: m.createdAt })
      }
      out.sort((a, b) => a.joinedAt - b.joinedAt)
      return out
    },
    addOrgMember(membership: OrgMembership): OrgMembership {
      if (!state.orgs.has(membership.orgId) || !userExists(membership.userId))
        throw missingParent()
      const copy: OrgMembership = { ...membership }
      state.orgMembers.set(memberKey(copy.orgId, copy.userId), copy)
      return { ...copy }
    },
    updateOrgMemberRole(orgId: string, userId: string, role: string): OrgMembership | undefined {
      const cur = state.orgMembers.get(memberKey(orgId, userId))
      if (!cur)
        return undefined
      cur.role = role
      return { ...cur }
    },
    updateOrgMemberRoleIfNotLastOwner(orgId: string, userId: string, role: string): UpdateOrgMemberRoleResult {
      const cur = state.orgMembers.get(memberKey(orgId, userId))
      if (!cur)
        return { status: 'not-found' }
      if (cur.role === 'owner' && role !== 'owner' && countMemoryOrgOwners(state, orgId) <= 1)
        return { status: 'last-owner' }
      cur.role = role
      return { status: 'updated', membership: { ...cur } }
    },
    removeOrgMember(orgId: string, userId: string): boolean {
      return state.orgMembers.delete(memberKey(orgId, userId))
    },
    removeOrgMemberIfNotLastOwner(orgId: string, userId: string): RemoveOrgMemberResult {
      const key = memberKey(orgId, userId)
      const cur = state.orgMembers.get(key)
      if (!cur)
        return 'not-found'
      if (cur.role === 'owner' && countMemoryOrgOwners(state, orgId) <= 1)
        return 'last-owner'
      return state.orgMembers.delete(key) ? 'removed' : 'not-found'
    },
    createOrgInvite(invite: OrgInvitation): OrgInvitation {
      const copy: OrgInvitation = { ...invite, email: invite.email.trim().toLowerCase() }
      assertNewMemoryInvite(state, copy)
      state.orgInvites.set(copy.tokenHash, copy)
      return { ...copy }
    },
    getOrgInviteByTokenHash(tokenHash: string): OrgInvitation | undefined {
      const inv = state.orgInvites.get(tokenHash)
      if (!inv)
        return undefined
      if (inv.expiresAt <= Date.now()) {
        state.orgInvites.delete(tokenHash)
        return undefined
      }
      return { ...inv }
    },
    listOrgInvites(orgId: string): OrgInvitation[] {
      const now = Date.now()
      const out: OrgInvitation[] = []
      for (const [k, inv] of state.orgInvites) {
        if (inv.expiresAt <= now) {
          state.orgInvites.delete(k)
          continue
        }
        if (inv.orgId === orgId)
          out.push({ ...inv })
      }
      out.sort((a, b) => a.createdAt - b.createdAt)
      return out
    },
    deleteOrgInvite(orgId: string, inviteId: string): boolean {
      for (const [k, inv] of state.orgInvites) {
        if (inv.orgId === orgId && inv.id === inviteId) {
          state.orgInvites.delete(k)
          return true
        }
      }
      return false
    },
    consumeOrgInvite(tokenHash: string): OrgInvitation | undefined {
      const inv = state.orgInvites.get(tokenHash)
      if (!inv)
        return undefined
      state.orgInvites.delete(tokenHash)
      if (inv.expiresAt <= Date.now())
        return undefined
      return { ...inv }
    },
  }
}

/** The in-memory extension tables; `userExists` stands for the foreign key the SQL stores' tables have on the users table. */
export function createMemoryStoreExt(userExists: (userId: string) => boolean): MemoryStoreExtHooks {
  const state: MemoryExtState = {
    totp: new Map(),
    recoveryCodes: new Map(),
    passkeys: new Map(),
    orgs: new Map(),
    orgsBySlug: new Map(),
    orgMembers: new Map(),
    orgInvites: new Map(),
  }
  const tp = buildMemoryTotpPasskeyMethods(state, userExists)
  const org = buildMemoryOrgMethods(state, userExists)

  return {
    methods: { ...tp, ...org },
    exportUserExt(userId, email, now) {
      const totpRec = state.totp.get(userId)
      const rcCount = tp.listRecoveryCodes(userId).length
      const userPasskeys = tp.listPasskeys(userId).map(toPasskeySummary)
      const organizations = org.listUserOrgMemberships(userId).map(item => ({
        orgId: item.org.id,
        slug: item.org.slug,
        name: item.org.name,
        role: item.role,
        joinedAt: item.joinedAt,
      }))
      const live: OrgInvitation[] = []
      for (const [k, inv] of state.orgInvites) {
        if (inv.expiresAt <= now)
          state.orgInvites.delete(k)
        else
          live.push(inv)
      }
      return {
        ...(totpRec ? { totp: { enabled: totpRec.enabled, createdAt: totpRec.createdAt, recoveryCodesRemaining: rcCount } } : {}),
        passkeys: userPasskeys,
        organizations,
        ...userInvitationsExport(live, email.trim().toLowerCase(), userId),
      }
    },
    prepareDeleteUserOrgs(userId) {
      const soloOrgIds: string[] = []
      for (const m of state.orgMembers.values()) {
        if (m.userId !== userId || m.role !== 'owner')
          continue
        const org = state.orgs.get(m.orgId)
        if (!org)
          continue
        let total = 0
        let owners = 0
        for (const member of state.orgMembers.values()) {
          if (member.orgId !== m.orgId)
            continue
          total++
          if (member.role === 'owner')
            owners++
        }
        if (total === 1)
          soloOrgIds.push(m.orgId)
        else if (owners <= 1)
          return { status: 'last-owner', orgName: org.name }
      }
      return { status: 'ok', soloOrgIds }
    },
    deleteUserExt(userId, email) {
      state.totp.delete(userId)
      tp.deleteRecoveryCodes(userId)
      tp.deleteUserPasskeys(userId)
      for (const [k, m] of state.orgMembers) {
        if (m.userId === userId)
          state.orgMembers.delete(k)
      }
      const normEmail = email?.trim().toLowerCase()
      for (const [k, inv] of state.orgInvites) {
        if (inv.invitedBy === userId || (normEmail !== undefined && inv.email === normEmail))
          state.orgInvites.delete(k)
      }
    },
    pruneExpiredExt(now) {
      for (const [k, inv] of state.orgInvites) {
        if (inv.expiresAt <= now)
          state.orgInvites.delete(k)
      }
    },
  }
}
