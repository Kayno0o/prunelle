// Lazy idempotent SQLite migrations and queries for TOTP 2FA, Passkeys, and Organizations.
// Tables are created on first use so databases that only use core auth keep their exact minimal schema.

import type { Database, Statement } from 'bun:sqlite'
import type {
  AuthStoreExt,
  DeleteUserOrgsPlan,
  Organization,
  OrgInvitation,
  OrgMembership,
  PasskeyRecord,
  RemoveOrgMemberResult,
  TotpRecord,
  UpdateOrgMemberRoleResult,
  UserExportExt,
  UserOrgSummary,
} from './store-ext'
import { toPasskeySummary, userInvitationsExport } from './store-ext'

interface TotpRow {
  user_id: string
  encrypted_secret: string
  enabled: number
  last_used_step: number | null
  created_at: number
  updated_at: number
}

interface RecoveryRow {
  id: string
  user_id: string
  code_hash: string
  salt: string
  created_at: number
}

interface PasskeyRow {
  id: string
  user_id: string
  public_key_jwk: string
  algorithm: number
  sign_count: number
  transports: string | null
  name: string | null
  aaguid: string | null
  created_at: number
  last_used_at: number | null
}

interface OrgRow {
  id: string
  slug: string
  name: string
  created_at: number
  updated_at: number
}

interface OrgMemberRow {
  org_id: string
  user_id: string
  role: string
  created_at: number
}

interface UserOrgJoinRow extends OrgRow {
  role: string
  joined_at: number
}

interface OrgInviteRow {
  id: string
  org_id: string
  email: string
  role: string
  invited_by: string
  token_hash: string
  expires_at: number
  created_at: number
}

function rowToTotp(row: TotpRow | null): TotpRecord | undefined {
  if (!row)
    return undefined
  return {
    userId: row.user_id,
    encryptedSecret: row.encrypted_secret,
    enabled: row.enabled === 1,
    ...(row.last_used_step !== null ? { lastUsedStep: row.last_used_step } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToPasskey(row: PasskeyRow | null): PasskeyRecord | undefined {
  if (!row)
    return undefined
  let transports: string[] | undefined
  if (row.transports !== null) {
    try {
      const parsed: unknown = JSON.parse(row.transports)
      if (Array.isArray(parsed))
        transports = parsed.filter((v): v is string => typeof v === 'string')
    }
    catch {
      transports = undefined
    }
  }
  return {
    id: row.id,
    userId: row.user_id,
    publicKeyJwk: row.public_key_jwk,
    algorithm: row.algorithm,
    signCount: row.sign_count,
    ...(transports !== undefined ? { transports } : {}),
    ...(row.name !== null ? { name: row.name } : {}),
    ...(row.aaguid !== null ? { aaguid: row.aaguid } : {}),
    createdAt: row.created_at,
    ...(row.last_used_at !== null ? { lastUsedAt: row.last_used_at } : {}),
  }
}

function rowToOrg(row: OrgRow | null): Organization | undefined {
  if (!row)
    return undefined
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToMember(row: OrgMemberRow | null): OrgMembership | undefined {
  if (!row)
    return undefined
  return {
    orgId: row.org_id,
    userId: row.user_id,
    role: row.role,
    createdAt: row.created_at,
  }
}

function rowToInvite(row: OrgInviteRow | null): OrgInvitation | undefined {
  if (!row)
    return undefined
  return {
    id: row.id,
    orgId: row.org_id,
    email: row.email,
    role: row.role,
    invitedBy: row.invited_by,
    tokenHash: row.token_hash,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  }
}

function createExtSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prunelle_auth_totp (
      user_id TEXT PRIMARY KEY REFERENCES prunelle_auth_users(id) ON DELETE CASCADE,
      encrypted_secret TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      last_used_step INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS prunelle_auth_recovery_codes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES prunelle_auth_users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prunelle_auth_recovery_user ON prunelle_auth_recovery_codes(user_id);

    CREATE TABLE IF NOT EXISTS prunelle_auth_passkeys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES prunelle_auth_users(id) ON DELETE CASCADE,
      public_key_jwk TEXT NOT NULL,
      algorithm INTEGER NOT NULL,
      sign_count INTEGER NOT NULL DEFAULT 0,
      transports TEXT,
      name TEXT,
      aaguid TEXT,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_prunelle_auth_passkeys_user ON prunelle_auth_passkeys(user_id);

    CREATE TABLE IF NOT EXISTS prunelle_auth_orgs (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS prunelle_auth_org_members (
      org_id TEXT NOT NULL REFERENCES prunelle_auth_orgs(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES prunelle_auth_users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_prunelle_auth_org_members_user ON prunelle_auth_org_members(user_id);

    CREATE TABLE IF NOT EXISTS prunelle_auth_org_invites (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES prunelle_auth_orgs(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      invited_by TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prunelle_auth_org_invites_org ON prunelle_auth_org_invites(org_id);
    CREATE INDEX IF NOT EXISTS idx_prunelle_auth_org_invites_exp ON prunelle_auth_org_invites(expires_at);
  `)
}

interface ExtQueries {
  getTotp: Statement<TotpRow, [string]>
  upsertTotp: Statement<null, [string, string, number, number | null, number, number]>
  advanceTotpStep: Statement<{ user_id: string }, [number, number, string, number]>
  delTotp: Statement<null, [string]>
  listRecovery: Statement<RecoveryRow, [string]>
  insertRecovery: Statement<null, [string, string, string, string, number]>
  consumeRecovery: Statement<RecoveryRow, [string]>
  delUserRecovery: Statement<null, [string]>
  getPasskey: Statement<PasskeyRow, [string]>
  listPasskeys: Statement<PasskeyRow, [string]>
  insertPasskey: Statement<null, [string, string, string, number, number, string | null, string | null, string | null, number, number | null]>
  updatePasskeyUsage: Statement<null, [number, number, string]>
  advancePasskeyUsage: Statement<{ id: string }, [number, number, string, number, number]>
  delPasskey: Statement<PasskeyRow, [string, string]>
  delUserPasskeys: Statement<null, [string]>
  insertOrg: Statement<null, [string, string, string, number, number]>
  getOrgById: Statement<OrgRow, [string]>
  getOrgBySlug: Statement<OrgRow, [string]>
  delOrg: Statement<null, [string]>
  getMember: Statement<OrgMemberRow, [string, string]>
  countOrgOwners: Statement<{ count: number }, [string]>
  countOrgMembers: Statement<{ total: number, owners: number }, [string]>
  listMembers: Statement<OrgMemberRow, [string]>
  listUserOrgs: Statement<UserOrgJoinRow, [string]>
  insertMember: Statement<null, [string, string, string, number]>
  updateMemberRole: Statement<OrgMemberRow, [string, string, string]>
  delMember: Statement<OrgMemberRow, [string, string]>
  delUserMembers: Statement<null, [string]>
  insertInvite: Statement<null, [string, string, string, string, string, string, number, number]>
  getInviteByHash: Statement<OrgInviteRow, [string]>
  listOrgInvites: Statement<OrgInviteRow, [string, number]>
  listUserInvites: Statement<OrgInviteRow, [string, string, number]>
  delInviteById: Statement<OrgInviteRow, [string, string]>
  consumeInvite: Statement<OrgInviteRow, [string]>
  delUserInvites: Statement<null, [string, string]>
  delExpiredInvites: Statement<null, [number]>
}

function prepareExtQueries(db: Database): ExtQueries {
  return {
    getTotp: db.query('SELECT * FROM prunelle_auth_totp WHERE user_id = ?'),
    upsertTotp: db.query('INSERT OR REPLACE INTO prunelle_auth_totp (user_id, encrypted_secret, enabled, last_used_step, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'),
    advanceTotpStep: db.query('UPDATE prunelle_auth_totp SET last_used_step = ?, updated_at = ? WHERE user_id = ? AND enabled = 1 AND (last_used_step IS NULL OR last_used_step < ?) RETURNING user_id'),
    delTotp: db.query('DELETE FROM prunelle_auth_totp WHERE user_id = ?'),
    listRecovery: db.query('SELECT * FROM prunelle_auth_recovery_codes WHERE user_id = ? ORDER BY created_at ASC'),
    insertRecovery: db.query('INSERT INTO prunelle_auth_recovery_codes (id, user_id, code_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)'),
    consumeRecovery: db.query('DELETE FROM prunelle_auth_recovery_codes WHERE id = ? RETURNING *'),
    delUserRecovery: db.query('DELETE FROM prunelle_auth_recovery_codes WHERE user_id = ?'),
    getPasskey: db.query('SELECT * FROM prunelle_auth_passkeys WHERE id = ?'),
    listPasskeys: db.query('SELECT * FROM prunelle_auth_passkeys WHERE user_id = ? ORDER BY created_at ASC'),
    insertPasskey: db.query('INSERT INTO prunelle_auth_passkeys (id, user_id, public_key_jwk, algorithm, sign_count, transports, name, aaguid, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    updatePasskeyUsage: db.query('UPDATE prunelle_auth_passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?'),
    advancePasskeyUsage: db.query('UPDATE prunelle_auth_passkeys SET sign_count = ?, last_used_at = ? WHERE id = ? AND ((sign_count = 0 AND ? >= 0) OR (sign_count > 0 AND sign_count < ?)) RETURNING id'),
    delPasskey: db.query('DELETE FROM prunelle_auth_passkeys WHERE user_id = ? AND id = ? RETURNING *'),
    delUserPasskeys: db.query('DELETE FROM prunelle_auth_passkeys WHERE user_id = ?'),
    insertOrg: db.query('INSERT INTO prunelle_auth_orgs (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'),
    getOrgById: db.query('SELECT * FROM prunelle_auth_orgs WHERE id = ?'),
    getOrgBySlug: db.query('SELECT * FROM prunelle_auth_orgs WHERE slug = ?'),
    delOrg: db.query('DELETE FROM prunelle_auth_orgs WHERE id = ?'),
    getMember: db.query('SELECT * FROM prunelle_auth_org_members WHERE org_id = ? AND user_id = ?'),
    countOrgOwners: db.query('SELECT COUNT(*) AS count FROM prunelle_auth_org_members WHERE org_id = ? AND role = \'owner\''),
    countOrgMembers: db.query('SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN role = \'owner\' THEN 1 ELSE 0 END), 0) AS owners FROM prunelle_auth_org_members WHERE org_id = ?'),
    listMembers: db.query('SELECT * FROM prunelle_auth_org_members WHERE org_id = ? ORDER BY created_at ASC'),
    listUserOrgs: db.query('SELECT o.id, o.slug, o.name, o.created_at, o.updated_at, m.role, m.created_at AS joined_at FROM prunelle_auth_org_members m JOIN prunelle_auth_orgs o ON o.id = m.org_id WHERE m.user_id = ? ORDER BY m.created_at ASC'),
    insertMember: db.query('INSERT OR REPLACE INTO prunelle_auth_org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'),
    updateMemberRole: db.query('UPDATE prunelle_auth_org_members SET role = ? WHERE org_id = ? AND user_id = ? RETURNING *'),
    delMember: db.query('DELETE FROM prunelle_auth_org_members WHERE org_id = ? AND user_id = ? RETURNING *'),
    delUserMembers: db.query('DELETE FROM prunelle_auth_org_members WHERE user_id = ?'),
    insertInvite: db.query('INSERT INTO prunelle_auth_org_invites (id, org_id, email, role, invited_by, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    getInviteByHash: db.query('SELECT * FROM prunelle_auth_org_invites WHERE token_hash = ?'),
    listOrgInvites: db.query('SELECT * FROM prunelle_auth_org_invites WHERE org_id = ? AND expires_at > ? ORDER BY created_at ASC'),
    listUserInvites: db.query('SELECT * FROM prunelle_auth_org_invites WHERE (email = ? OR invited_by = ?) AND expires_at > ? ORDER BY created_at ASC'),
    delInviteById: db.query('DELETE FROM prunelle_auth_org_invites WHERE org_id = ? AND id = ? RETURNING *'),
    consumeInvite: db.query('DELETE FROM prunelle_auth_org_invites WHERE token_hash = ? RETURNING *'),
    delUserInvites: db.query('DELETE FROM prunelle_auth_org_invites WHERE invited_by = ? OR email = ?'),
    delExpiredInvites: db.query('DELETE FROM prunelle_auth_org_invites WHERE expires_at <= ?'),
  }
}

export interface SqliteStoreExtHooks {
  methods: Required<AuthStoreExt>
  exportUserExt: (userId: string, email: string, now: number) => UserExportExt
  prepareDeleteUserOrgs: (userId: string) => DeleteUserOrgsPlan
  deleteSoloOrgs: (orgIds: readonly string[]) => void
  deleteUserExt: (userId: string, email: string | undefined) => void
  pruneExpiredExt: (now: number) => void
}

function hasExistingExtTable(db: Database): boolean {
  const row = db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'prunelle_auth_totp'`).get()
  return row !== null
}

function buildTotpAndPasskeyMethods(db: Database, ensure: () => ExtQueries): Pick<
  Required<AuthStoreExt>,
  'getTotp' | 'setTotp' | 'enableTotp' | 'advanceTotpStep' | 'deleteTotp' | 'listRecoveryCodes' | 'setRecoveryCodes' | 'consumeRecoveryCode' | 'deleteRecoveryCodes' | 'getPasskey' | 'listPasskeys' | 'createPasskey' | 'updatePasskeyUsage' | 'advancePasskeyUsage' | 'deletePasskey' | 'deleteUserPasskeys'
> {
  return {
    getTotp(userId) {
      return rowToTotp(ensure().getTotp.get(userId))
    },
    setTotp(record) {
      ensure().upsertTotp.run(record.userId, record.encryptedSecret, record.enabled ? 1 : 0, record.lastUsedStep ?? null, record.createdAt, record.updatedAt)
    },
    enableTotp(record, codes) {
      const q = ensure()
      db.transaction(() => {
        q.upsertTotp.run(record.userId, record.encryptedSecret, record.enabled ? 1 : 0, record.lastUsedStep ?? null, record.createdAt, record.updatedAt)
        q.delUserRecovery.run(record.userId)
        for (const c of codes)
          q.insertRecovery.run(c.id, c.userId, c.codeHash, c.salt, c.createdAt)
      })()
    },
    advanceTotpStep(userId, step, updatedAt) {
      return ensure().advanceTotpStep.get(step, updatedAt, userId, step) !== null
    },
    deleteTotp(userId) {
      ensure().delTotp.run(userId)
    },
    listRecoveryCodes(userId) {
      return ensure().listRecovery.all(userId).map(r => ({
        id: r.id,
        userId: r.user_id,
        codeHash: r.code_hash,
        salt: r.salt,
        createdAt: r.created_at,
      }))
    },
    setRecoveryCodes(userId, codes) {
      const q = ensure()
      db.transaction(() => {
        q.delUserRecovery.run(userId)
        for (const c of codes)
          q.insertRecovery.run(c.id, c.userId, c.codeHash, c.salt, c.createdAt)
      })()
    },
    consumeRecoveryCode(id) {
      return ensure().consumeRecovery.get(id) !== null
    },
    deleteRecoveryCodes(userId) {
      ensure().delUserRecovery.run(userId)
    },
    getPasskey(credentialId) {
      return rowToPasskey(ensure().getPasskey.get(credentialId))
    },
    listPasskeys(userId) {
      return ensure().listPasskeys.all(userId).map(r => rowToPasskey(r)!)
    },
    createPasskey(record) {
      ensure().insertPasskey.run(
        record.id,
        record.userId,
        record.publicKeyJwk,
        record.algorithm,
        record.signCount,
        record.transports ? JSON.stringify(record.transports) : null,
        record.name ?? null,
        record.aaguid ?? null,
        record.createdAt,
        record.lastUsedAt ?? null,
      )
    },
    updatePasskeyUsage(credentialId, signCount, lastUsedAt) {
      ensure().updatePasskeyUsage.run(signCount, lastUsedAt, credentialId)
    },
    advancePasskeyUsage(credentialId, signCount, lastUsedAt) {
      return ensure().advancePasskeyUsage.get(signCount, lastUsedAt, credentialId, signCount, signCount) !== null
    },
    deletePasskey(userId, credentialId) {
      return ensure().delPasskey.get(userId, credentialId) !== null
    },
    deleteUserPasskeys(userId) {
      ensure().delUserPasskeys.run(userId)
    },
  }
}

function buildOrgMethods(db: Database, ensure: () => ExtQueries): Pick<
  Required<AuthStoreExt>,
  'createOrg' | 'getOrgById' | 'getOrgBySlug' | 'deleteOrg' | 'getOrgMember' | 'listOrgMembers' | 'listUserOrgMemberships' | 'addOrgMember' | 'updateOrgMemberRole' | 'updateOrgMemberRoleIfNotLastOwner' | 'removeOrgMember' | 'removeOrgMemberIfNotLastOwner' | 'createOrgInvite' | 'getOrgInviteByTokenHash' | 'listOrgInvites' | 'deleteOrgInvite' | 'consumeOrgInvite'
> {
  const updateRoleGuarded = db.transaction((q: ExtQueries, orgId: string, userId: string, role: string): UpdateOrgMemberRoleResult => {
    const cur = rowToMember(q.getMember.get(orgId, userId))
    if (!cur)
      return { status: 'not-found' }
    if (cur.role === 'owner' && role !== 'owner' && q.countOrgOwners.get(orgId)!.count <= 1)
      return { status: 'last-owner' }
    const updated = rowToMember(q.updateMemberRole.get(role, orgId, userId))
    return updated ? { status: 'updated', membership: updated } : { status: 'not-found' }
  })

  const removeMemberGuarded = db.transaction((q: ExtQueries, orgId: string, userId: string): RemoveOrgMemberResult => {
    const cur = rowToMember(q.getMember.get(orgId, userId))
    if (!cur)
      return 'not-found'
    if (cur.role === 'owner' && q.countOrgOwners.get(orgId)!.count <= 1)
      return 'last-owner'
    return q.delMember.get(orgId, userId) !== null ? 'removed' : 'not-found'
  })

  return {
    createOrg(org) {
      const norm: Organization = { ...org, slug: org.slug.toLowerCase() }
      ensure().insertOrg.run(norm.id, norm.slug, norm.name, norm.createdAt, norm.updatedAt)
      return norm
    },
    getOrgById(id) {
      return rowToOrg(ensure().getOrgById.get(id))
    },
    getOrgBySlug(slug) {
      return rowToOrg(ensure().getOrgBySlug.get(slug.toLowerCase()))
    },
    deleteOrg(orgId) {
      ensure().delOrg.run(orgId)
    },
    getOrgMember(orgId, userId) {
      return rowToMember(ensure().getMember.get(orgId, userId))
    },
    listOrgMembers(orgId) {
      return ensure().listMembers.all(orgId).map(r => rowToMember(r)!)
    },
    listUserOrgMemberships(userId): UserOrgSummary[] {
      return ensure().listUserOrgs.all(userId).map(r => ({
        org: { id: r.id, slug: r.slug, name: r.name, createdAt: r.created_at, updatedAt: r.updated_at },
        role: r.role,
        joinedAt: r.joined_at,
      }))
    },
    addOrgMember(membership) {
      ensure().insertMember.run(membership.orgId, membership.userId, membership.role, membership.createdAt)
      return { ...membership }
    },
    updateOrgMemberRole(orgId, userId, role) {
      return rowToMember(ensure().updateMemberRole.get(role, orgId, userId))
    },
    updateOrgMemberRoleIfNotLastOwner(orgId, userId, role) {
      return updateRoleGuarded.immediate(ensure(), orgId, userId, role)
    },
    removeOrgMember(orgId, userId) {
      return ensure().delMember.get(orgId, userId) !== null
    },
    removeOrgMemberIfNotLastOwner(orgId, userId) {
      return removeMemberGuarded.immediate(ensure(), orgId, userId)
    },
    createOrgInvite(invite) {
      const norm: OrgInvitation = { ...invite, email: invite.email.trim().toLowerCase() }
      ensure().insertInvite.run(norm.id, norm.orgId, norm.email, norm.role, norm.invitedBy, norm.tokenHash, norm.expiresAt, norm.createdAt)
      return norm
    },
    getOrgInviteByTokenHash(tokenHash) {
      const inv = rowToInvite(ensure().getInviteByHash.get(tokenHash))
      if (!inv || inv.expiresAt <= Date.now())
        return undefined
      return inv
    },
    listOrgInvites(orgId) {
      return ensure().listOrgInvites.all(orgId, Date.now()).map(r => rowToInvite(r)!)
    },
    deleteOrgInvite(orgId, inviteId) {
      return ensure().delInviteById.get(orgId, inviteId) !== null
    },
    consumeOrgInvite(tokenHash) {
      const inv = rowToInvite(ensure().consumeInvite.get(tokenHash))
      if (!inv || inv.expiresAt <= Date.now())
        return undefined
      return inv
    },
  }
}

export function createSqliteStoreExt(db: Database): SqliteStoreExtHooks {
  let queries: ExtQueries | undefined

  function ensure(): ExtQueries {
    if (queries === undefined) {
      createExtSchema(db)
      queries = prepareExtQueries(db)
    }
    return queries
  }

  function ensureIfPresent(): ExtQueries | undefined {
    if (queries !== undefined)
      return queries
    if (!hasExistingExtTable(db))
      return undefined
    return ensure()
  }

  const methods: Required<AuthStoreExt> = {
    ...buildTotpAndPasskeyMethods(db, ensure),
    ...buildOrgMethods(db, ensure),
  }

  return {
    methods,
    exportUserExt(userId, email, now) {
      const q = ensureIfPresent()
      if (!q)
        return { passkeys: [], organizations: [], invitations: [], sentInvitations: [] }
      const totpRec = rowToTotp(q.getTotp.get(userId))
      const rcCount = q.listRecovery.all(userId).length
      const passkeys = q.listPasskeys.all(userId).map(r => toPasskeySummary(rowToPasskey(r)!))
      const organizations = q.listUserOrgs.all(userId).map(r => ({
        orgId: r.id,
        slug: r.slug,
        name: r.name,
        role: r.role,
        joinedAt: r.joined_at,
      }))
      const normEmail = email.trim().toLowerCase()
      const invites = q.listUserInvites.all(normEmail, userId, now).map(r => rowToInvite(r)!)
      return {
        ...(totpRec ? { totp: { enabled: totpRec.enabled, createdAt: totpRec.createdAt, recoveryCodesRemaining: rcCount } } : {}),
        passkeys,
        organizations,
        ...userInvitationsExport(invites, normEmail, userId),
      }
    },
    prepareDeleteUserOrgs(userId) {
      const q = ensureIfPresent()
      if (!q)
        return { status: 'ok', soloOrgIds: [] }
      const soloOrgIds: string[] = []
      for (const item of q.listUserOrgs.all(userId)) {
        if (item.role !== 'owner')
          continue
        const counts = q.countOrgMembers.get(item.id)!
        if (counts.total === 1)
          soloOrgIds.push(item.id)
        else if (counts.owners <= 1)
          return { status: 'last-owner', orgName: item.name }
      }
      return { status: 'ok', soloOrgIds }
    },
    deleteSoloOrgs(orgIds) {
      if (orgIds.length === 0)
        return
      const q = ensureIfPresent()
      if (!q)
        return
      for (const orgId of orgIds)
        q.delOrg.run(orgId)
    },
    deleteUserExt(userId, email) {
      const q = ensureIfPresent()
      if (!q)
        return
      q.delTotp.run(userId)
      q.delUserRecovery.run(userId)
      q.delUserPasskeys.run(userId)
      q.delUserMembers.run(userId)
      q.delUserInvites.run(userId, email?.trim().toLowerCase() ?? '')
    },
    pruneExpiredExt(now) {
      const q = ensureIfPresent()
      if (!q)
        return
      q.delExpiredInvites.run(now)
    },
  }
}
