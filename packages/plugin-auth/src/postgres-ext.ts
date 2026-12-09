// TOTP 2FA, passkeys and organizations for `postgresAuthStore`.

import type { SQL } from 'bun'
import type {
  AuthStoreExt,
  DeleteUserOrgsPlan,
  Organization,
  OrgInvitation,
  OrgMembership,
  PasskeyRecord,
  RecoveryCodeRecord,
  RemoveOrgMemberResult,
  TotpRecord,
  UpdateOrgMemberRoleResult,
  UserExportExt,
} from './store-ext'
import { toPasskeySummary, userInvitationsExport } from './store-ext'
import type { Using } from './postgres-sessions'

type Num = number | string

interface TotpRow { user_id: string, encrypted_secret: string, enabled: boolean, last_used_step: Num | null, created_at: Num, updated_at: Num }
interface RecoveryRow { id: string, user_id: string, code_hash: string, salt: string, created_at: Num }
interface PasskeyRow { id: string, user_id: string, public_key_jwk: string, algorithm: number, sign_count: Num, transports: string | null, name: string | null, aaguid: string | null, created_at: Num, last_used_at: Num | null }
interface OrgRow { id: string, slug: string, name: string, created_at: Num, updated_at: Num }
interface MemberRow { org_id: string, user_id: string, role: string, created_at: Num }
interface InviteRow { id: string, org_id: string, email: string, role: string, invited_by: string, token_hash: string, expires_at: Num, created_at: Num }

export const POSTGRES_EXT_SCHEMA = [
  `create table if not exists prunelle_auth_totp (
    user_id text primary key references prunelle_auth_users (id) on delete cascade,
    encrypted_secret text not null,
    enabled boolean not null default false,
    last_used_step bigint,
    created_at bigint not null,
    updated_at bigint not null
  )`,
  `create table if not exists prunelle_auth_recovery_codes (
    id text primary key,
    user_id text not null references prunelle_auth_users (id) on delete cascade,
    code_hash text not null,
    salt text not null,
    created_at bigint not null
  )`,
  'create index if not exists idx_prunelle_auth_recovery_user on prunelle_auth_recovery_codes (user_id)',
  `create table if not exists prunelle_auth_passkeys (
    id text primary key,
    user_id text not null references prunelle_auth_users (id) on delete cascade,
    public_key_jwk text not null,
    algorithm integer not null,
    sign_count bigint not null default 0,
    transports text,
    name text,
    aaguid text,
    created_at bigint not null,
    last_used_at bigint
  )`,
  'create index if not exists idx_prunelle_auth_passkeys_user on prunelle_auth_passkeys (user_id)',
  `create table if not exists prunelle_auth_orgs (
    id text primary key,
    slug text not null unique,
    name text not null,
    created_at bigint not null,
    updated_at bigint not null
  )`,
  `create table if not exists prunelle_auth_org_members (
    org_id text not null references prunelle_auth_orgs (id) on delete cascade,
    user_id text not null references prunelle_auth_users (id) on delete cascade,
    role text not null default 'member',
    created_at bigint not null,
    primary key (org_id, user_id)
  )`,
  'create index if not exists idx_prunelle_auth_org_members_user on prunelle_auth_org_members (user_id)',
  `create table if not exists prunelle_auth_org_invites (
    id text primary key,
    org_id text not null references prunelle_auth_orgs (id) on delete cascade,
    email text not null,
    role text not null default 'member',
    invited_by text not null,
    token_hash text not null unique,
    expires_at bigint not null,
    created_at bigint not null
  )`,
  'create index if not exists idx_prunelle_auth_org_invites_org on prunelle_auth_org_invites (org_id)',
  'create index if not exists idx_prunelle_auth_org_invites_exp on prunelle_auth_org_invites (expires_at)',
]

const toTotp = (row: TotpRow): TotpRecord => ({
  userId: row.user_id,
  encryptedSecret: row.encrypted_secret,
  enabled: row.enabled,
  ...(row.last_used_step !== null ? { lastUsedStep: Number(row.last_used_step) } : {}),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
})

const toRecovery = (row: RecoveryRow): RecoveryCodeRecord => ({ id: row.id, userId: row.user_id, codeHash: row.code_hash, salt: row.salt, createdAt: Number(row.created_at) })

function toPasskey(row: PasskeyRow): PasskeyRecord {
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
    signCount: Number(row.sign_count),
    ...(transports !== undefined ? { transports } : {}),
    ...(row.name !== null ? { name: row.name } : {}),
    ...(row.aaguid !== null ? { aaguid: row.aaguid } : {}),
    createdAt: Number(row.created_at),
    ...(row.last_used_at !== null ? { lastUsedAt: Number(row.last_used_at) } : {}),
  }
}

const toOrg = (row: OrgRow): Organization => ({ id: row.id, slug: row.slug, name: row.name, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) })
const toMember = (row: MemberRow): OrgMembership => ({ orgId: row.org_id, userId: row.user_id, role: row.role, createdAt: Number(row.created_at) })
const toInvite = (row: InviteRow): OrgInvitation => ({
  id: row.id,
  orgId: row.org_id,
  email: row.email,
  role: row.role,
  invitedBy: row.invited_by,
  tokenHash: row.token_hash,
  expiresAt: Number(row.expires_at),
  createdAt: Number(row.created_at),
})

function totpAndPasskeys(using: Using): Required<Pick<AuthStoreExt, 'getTotp' | 'setTotp' | 'enableTotp' | 'advanceTotpStep' | 'deleteTotp' | 'listRecoveryCodes' | 'setRecoveryCodes' | 'consumeRecoveryCode' | 'deleteRecoveryCodes' | 'getPasskey' | 'listPasskeys' | 'createPasskey' | 'updatePasskeyUsage' | 'advancePasskeyUsage' | 'deletePasskey' | 'deleteUserPasskeys'>> {
  return {
    getTotp: async userId => using(async (sql) => {
      const [row]: TotpRow[] = await sql`select * from prunelle_auth_totp where user_id = ${userId}`
      return row && toTotp(row)
    }),
    setTotp: async record => using(async (sql) => {
      await sql`insert into prunelle_auth_totp (user_id, encrypted_secret, enabled, last_used_step, created_at, updated_at) values (${record.userId}, ${record.encryptedSecret}, ${record.enabled}, ${record.lastUsedStep ?? null}, ${record.createdAt}, ${record.updatedAt})
        on conflict (user_id) do update set encrypted_secret = excluded.encrypted_secret, enabled = excluded.enabled, last_used_step = excluded.last_used_step, created_at = excluded.created_at, updated_at = excluded.updated_at`
    }),
    enableTotp: async (record, codes) => using(async (sql) => {
      await sql.begin(async (tx) => {
        await tx`insert into prunelle_auth_totp (user_id, encrypted_secret, enabled, last_used_step, created_at, updated_at) values (${record.userId}, ${record.encryptedSecret}, ${record.enabled}, ${record.lastUsedStep ?? null}, ${record.createdAt}, ${record.updatedAt})
          on conflict (user_id) do update set encrypted_secret = excluded.encrypted_secret, enabled = excluded.enabled, last_used_step = excluded.last_used_step, created_at = excluded.created_at, updated_at = excluded.updated_at`
        await tx`delete from prunelle_auth_recovery_codes where user_id = ${record.userId}`
        for (const c of codes)
          await tx`insert into prunelle_auth_recovery_codes (id, user_id, code_hash, salt, created_at) values (${c.id}, ${c.userId}, ${c.codeHash}, ${c.salt}, ${c.createdAt})`
      })
    }),
    advanceTotpStep: async (userId, step, updatedAt) => using(async (sql) => {
      const rows: unknown[] = await sql`update prunelle_auth_totp set last_used_step = ${step}, updated_at = ${updatedAt} where user_id = ${userId} and enabled and (last_used_step is null or last_used_step < ${step}) returning user_id`
      return rows.length > 0
    }),
    deleteTotp: async userId => using(async (sql) => {
      await sql`delete from prunelle_auth_totp where user_id = ${userId}`
    }),
    listRecoveryCodes: async userId => using(async (sql) => {
      const rows: RecoveryRow[] = await sql`select * from prunelle_auth_recovery_codes where user_id = ${userId} order by created_at asc`
      return rows.map(toRecovery)
    }),
    setRecoveryCodes: async (userId, codes) => using(async (sql) => {
      await sql.begin(async (tx) => {
        await tx`delete from prunelle_auth_recovery_codes where user_id = ${userId}`
        for (const c of codes)
          await tx`insert into prunelle_auth_recovery_codes (id, user_id, code_hash, salt, created_at) values (${c.id}, ${c.userId}, ${c.codeHash}, ${c.salt}, ${c.createdAt})`
      })
    }),
    consumeRecoveryCode: async id => using(async (sql) => {
      const rows: unknown[] = await sql`delete from prunelle_auth_recovery_codes where id = ${id} returning id`
      return rows.length > 0
    }),
    deleteRecoveryCodes: async userId => using(async (sql) => {
      await sql`delete from prunelle_auth_recovery_codes where user_id = ${userId}`
    }),
    getPasskey: async credentialId => using(async (sql) => {
      const [row]: PasskeyRow[] = await sql`select * from prunelle_auth_passkeys where id = ${credentialId}`
      return row && toPasskey(row)
    }),
    listPasskeys: async userId => using(async (sql) => {
      const rows: PasskeyRow[] = await sql`select * from prunelle_auth_passkeys where user_id = ${userId} order by created_at asc`
      return rows.map(toPasskey)
    }),
    createPasskey: async record => using(async (sql) => {
      await sql`insert into prunelle_auth_passkeys (id, user_id, public_key_jwk, algorithm, sign_count, transports, name, aaguid, created_at, last_used_at) values (${record.id}, ${record.userId}, ${record.publicKeyJwk}, ${record.algorithm}, ${record.signCount}, ${record.transports ? JSON.stringify(record.transports) : null}, ${record.name ?? null}, ${record.aaguid ?? null}, ${record.createdAt}, ${record.lastUsedAt ?? null})`
    }),
    updatePasskeyUsage: async (credentialId, signCount, lastUsedAt) => using(async (sql) => {
      await sql`update prunelle_auth_passkeys set sign_count = ${signCount}, last_used_at = ${lastUsedAt} where id = ${credentialId}`
    }),
    advancePasskeyUsage: async (credentialId, signCount, lastUsedAt) => using(async (sql) => {
      const rows: unknown[] = await sql`update prunelle_auth_passkeys set sign_count = ${signCount}, last_used_at = ${lastUsedAt} where id = ${credentialId} and ((sign_count = 0 and ${signCount} >= 0) or (sign_count > 0 and sign_count < ${signCount})) returning id`
      return rows.length > 0
    }),
    deletePasskey: async (userId, credentialId) => using(async (sql) => {
      const rows: unknown[] = await sql`delete from prunelle_auth_passkeys where user_id = ${userId} and id = ${credentialId} returning id`
      return rows.length > 0
    }),
    deleteUserPasskeys: async userId => using(async (sql) => {
      await sql`delete from prunelle_auth_passkeys where user_id = ${userId}`
    }),
  }
}

// Both guarded writes lock the organization row first, so two owners leaving at once cannot both see the other still there.
async function lockedOwnerCount(tx: SQL, orgId: string): Promise<number> {
  await tx`select id from prunelle_auth_orgs where id = ${orgId} for update`
  const [row]: Array<{ count: Num }> = await tx`select count(*) as count from prunelle_auth_org_members where org_id = ${orgId} and role = 'owner'`
  return Number(row!.count)
}

function orgMembers(using: Using): Required<Pick<AuthStoreExt, 'getOrgMember' | 'listOrgMembers' | 'listUserOrgMemberships' | 'addOrgMember' | 'updateOrgMemberRole' | 'updateOrgMemberRoleIfNotLastOwner' | 'removeOrgMember' | 'removeOrgMemberIfNotLastOwner'>> {
  return {
    getOrgMember: async (orgId, userId) => using(async (sql) => {
      const [row]: MemberRow[] = await sql`select * from prunelle_auth_org_members where org_id = ${orgId} and user_id = ${userId}`
      return row && toMember(row)
    }),
    listOrgMembers: async orgId => using(async (sql) => {
      const rows: MemberRow[] = await sql`select * from prunelle_auth_org_members where org_id = ${orgId} order by created_at asc`
      return rows.map(toMember)
    }),
    listUserOrgMemberships: async userId => using(async (sql) => {
      const rows: Array<OrgRow & { role: string, joined_at: Num }> = await sql`select o.id, o.slug, o.name, o.created_at, o.updated_at, m.role, m.created_at as joined_at from prunelle_auth_org_members m join prunelle_auth_orgs o on o.id = m.org_id where m.user_id = ${userId} order by m.created_at asc`
      return rows.map(r => ({ org: toOrg(r), role: r.role, joinedAt: Number(r.joined_at) }))
    }),
    addOrgMember: async membership => using(async (sql) => {
      await sql`insert into prunelle_auth_org_members (org_id, user_id, role, created_at) values (${membership.orgId}, ${membership.userId}, ${membership.role}, ${membership.createdAt}) on conflict (org_id, user_id) do update set role = excluded.role, created_at = excluded.created_at`
      return { ...membership }
    }),
    updateOrgMemberRole: async (orgId, userId, role) => using(async (sql) => {
      const [row]: MemberRow[] = await sql`update prunelle_auth_org_members set role = ${role} where org_id = ${orgId} and user_id = ${userId} returning *`
      return row && toMember(row)
    }),
    updateOrgMemberRoleIfNotLastOwner: async (orgId, userId, role) => using(async sql => sql.begin(async (tx): Promise<UpdateOrgMemberRoleResult> => {
      const owners = await lockedOwnerCount(tx, orgId)
      const [cur]: MemberRow[] = await tx`select * from prunelle_auth_org_members where org_id = ${orgId} and user_id = ${userId}`
      if (!cur)
        return { status: 'not-found' }
      if (cur.role === 'owner' && role !== 'owner' && owners <= 1)
        return { status: 'last-owner' }
      const [updated]: MemberRow[] = await tx`update prunelle_auth_org_members set role = ${role} where org_id = ${orgId} and user_id = ${userId} returning *`
      return updated ? { status: 'updated', membership: toMember(updated) } : { status: 'not-found' }
    })),
    removeOrgMember: async (orgId, userId) => using(async (sql) => {
      const rows: unknown[] = await sql`delete from prunelle_auth_org_members where org_id = ${orgId} and user_id = ${userId} returning user_id`
      return rows.length > 0
    }),
    removeOrgMemberIfNotLastOwner: async (orgId, userId) => using(async sql => sql.begin(async (tx): Promise<RemoveOrgMemberResult> => {
      const owners = await lockedOwnerCount(tx, orgId)
      const [cur]: MemberRow[] = await tx`select * from prunelle_auth_org_members where org_id = ${orgId} and user_id = ${userId}`
      if (!cur)
        return 'not-found'
      if (cur.role === 'owner' && owners <= 1)
        return 'last-owner'
      const rows: unknown[] = await tx`delete from prunelle_auth_org_members where org_id = ${orgId} and user_id = ${userId} returning user_id`
      return rows.length > 0 ? 'removed' : 'not-found'
    })),
  }
}

function orgsAndInvites(using: Using): Required<Pick<AuthStoreExt, 'createOrg' | 'getOrgById' | 'getOrgBySlug' | 'deleteOrg' | 'createOrgInvite' | 'getOrgInviteByTokenHash' | 'listOrgInvites' | 'deleteOrgInvite' | 'consumeOrgInvite'>> {
  return {
    createOrg: async org => using(async (sql) => {
      const norm: Organization = { ...org, slug: org.slug.toLowerCase() }
      await sql`insert into prunelle_auth_orgs (id, slug, name, created_at, updated_at) values (${norm.id}, ${norm.slug}, ${norm.name}, ${norm.createdAt}, ${norm.updatedAt})`
      return norm
    }),
    getOrgById: async id => using(async (sql) => {
      const [row]: OrgRow[] = await sql`select * from prunelle_auth_orgs where id = ${id}`
      return row && toOrg(row)
    }),
    getOrgBySlug: async slug => using(async (sql) => {
      const [row]: OrgRow[] = await sql`select * from prunelle_auth_orgs where slug = ${slug.toLowerCase()}`
      return row && toOrg(row)
    }),
    deleteOrg: async orgId => using(async (sql) => {
      await sql`delete from prunelle_auth_orgs where id = ${orgId}`
    }),
    createOrgInvite: async invite => using(async (sql) => {
      const norm: OrgInvitation = { ...invite, email: invite.email.trim().toLowerCase() }
      await sql`insert into prunelle_auth_org_invites (id, org_id, email, role, invited_by, token_hash, expires_at, created_at) values (${norm.id}, ${norm.orgId}, ${norm.email}, ${norm.role}, ${norm.invitedBy}, ${norm.tokenHash}, ${norm.expiresAt}, ${norm.createdAt})`
      return norm
    }),
    getOrgInviteByTokenHash: async tokenHash => using(async (sql) => {
      const [row]: InviteRow[] = await sql`select * from prunelle_auth_org_invites where token_hash = ${tokenHash}`
      const invite = row && toInvite(row)
      return invite && invite.expiresAt > Date.now() ? invite : undefined
    }),
    listOrgInvites: async orgId => using(async (sql) => {
      const rows: InviteRow[] = await sql`select * from prunelle_auth_org_invites where org_id = ${orgId} and expires_at > ${Date.now()} order by created_at asc`
      return rows.map(toInvite)
    }),
    deleteOrgInvite: async (orgId, inviteId) => using(async (sql) => {
      const rows: unknown[] = await sql`delete from prunelle_auth_org_invites where org_id = ${orgId} and id = ${inviteId} returning id`
      return rows.length > 0
    }),
    consumeOrgInvite: async tokenHash => using(async (sql) => {
      const [row]: InviteRow[] = await sql`delete from prunelle_auth_org_invites where token_hash = ${tokenHash} returning *`
      const invite = row && toInvite(row)
      return invite && invite.expiresAt > Date.now() ? invite : undefined
    }),
  }
}

export interface PostgresStoreExt {
  methods: () => Required<AuthStoreExt>
  exportUserExt: (sql: SQL, userId: string, email: string, now: number) => Promise<UserExportExt>
  prepareDeleteUserOrgsIn: (tx: SQL, userId: string) => Promise<DeleteUserOrgsPlan>
  deleteUserExt: (tx: SQL, userId: string, email: string | undefined) => Promise<void>
  pruneExpiredExt: (sql: SQL, now: number) => Promise<void>
}

export function postgresStoreExt(using: Using): PostgresStoreExt {
  return {
    methods: () => ({ ...totpAndPasskeys(using), ...orgMembers(using), ...orgsAndInvites(using) }),
    async exportUserExt(sql, userId, email, now) {
      const normEmail = email.trim().toLowerCase()
      const [totp, recovery, passkeys, orgs, invites]: [TotpRow[], Array<{ count: Num }>, PasskeyRow[], Array<OrgRow & { role: string, joined_at: Num }>, InviteRow[]] = await Promise.all([
        sql`select * from prunelle_auth_totp where user_id = ${userId}`,
        sql`select count(*) as count from prunelle_auth_recovery_codes where user_id = ${userId}`,
        sql`select * from prunelle_auth_passkeys where user_id = ${userId} order by created_at asc`,
        sql`select o.id, o.slug, o.name, o.created_at, o.updated_at, m.role, m.created_at as joined_at from prunelle_auth_org_members m join prunelle_auth_orgs o on o.id = m.org_id where m.user_id = ${userId} order by m.created_at asc`,
        sql`select * from prunelle_auth_org_invites where (email = ${normEmail} or invited_by = ${userId}) and expires_at > ${now} order by created_at asc`,
      ])
      const totpRecord = totp[0] && toTotp(totp[0])
      return {
        ...(totpRecord ? { totp: { enabled: totpRecord.enabled, createdAt: totpRecord.createdAt, recoveryCodesRemaining: Number(recovery[0]!.count) } } : {}),
        passkeys: passkeys.map(r => toPasskeySummary(toPasskey(r))),
        organizations: orgs.map(r => ({ orgId: r.id, slug: r.slug, name: r.name, role: r.role, joinedAt: Number(r.joined_at) })),
        ...userInvitationsExport(invites.map(toInvite), normEmail, userId),
      }
    },
    async prepareDeleteUserOrgsIn(tx, userId) {
      const memberships: Array<{ org_id: string, name: string }> = await tx`select o.id as org_id, o.name from prunelle_auth_org_members m join prunelle_auth_orgs o on o.id = m.org_id where m.user_id = ${userId} order by o.id asc`
      const soloOrgIds: string[] = []
      for (const { org_id: orgId, name } of memberships) {
        const [locked]: Array<{ id: string }> = await tx`select id from prunelle_auth_orgs where id = ${orgId} for update`
        if (!locked)
          continue
        const [cur]: MemberRow[] = await tx`select * from prunelle_auth_org_members where org_id = ${orgId} and user_id = ${userId}`
        if (!cur || cur.role !== 'owner')
          continue
        const [counts]: Array<{ total: Num, owners: Num }> = await tx`select count(*) as total, count(*) filter (where role = 'owner') as owners from prunelle_auth_org_members where org_id = ${orgId}`
        if (Number(counts!.total) === 1)
          soloOrgIds.push(orgId)
        else if (Number(counts!.owners) <= 1)
          return { status: 'last-owner', orgName: name }
      }
      return { status: 'ok', soloOrgIds }
    },
    async deleteUserExt(tx, userId, email) {
      await tx`delete from prunelle_auth_totp where user_id = ${userId}`
      await tx`delete from prunelle_auth_recovery_codes where user_id = ${userId}`
      await tx`delete from prunelle_auth_passkeys where user_id = ${userId}`
      await tx`delete from prunelle_auth_org_members where user_id = ${userId}`
      await tx`delete from prunelle_auth_org_invites where invited_by = ${userId} or email = ${email?.trim().toLowerCase() ?? ''}`
    },
    async pruneExpiredExt(sql, now) {
      await sql`delete from prunelle_auth_org_invites where expires_at <= ${now}`
    },
  }
}
