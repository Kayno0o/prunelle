// What a store answers a refused write with, in one wording for the memory, SQLite and Postgres stores: a row that already exists, or one that points at a user or an organization that does not.

/** A write a store refused because of a duplicate or a missing parent row. */
export class AuthStoreConflict extends Error {
  override name = 'AuthStoreConflict'
}

const DUPLICATES = {
  'users.id': 'prunelle: user id already exists',
  'users.email': 'prunelle: Email is already registered',
  'users.username_key': 'prunelle: Username is already taken',
  'passkeys.id': 'prunelle: Passkey is already registered',
  'orgs.id': 'prunelle: organization id already exists',
  'orgs.slug': 'prunelle: organization slug already exists',
  'org_invites.id': 'prunelle: invitation id already exists',
  'org_invites.token_hash': 'prunelle: invitation token already exists',
  'sessions.id': 'prunelle: session id already exists',
} as const

export type DuplicateKey = keyof typeof DUPLICATES

const MISSING_PARENT = 'prunelle: the row points at a user or an organization that does not exist'

export const duplicate = (key: DuplicateKey): AuthStoreConflict => new AuthStoreConflict(DUPLICATES[key])

export const missingParent = (): AuthStoreConflict => new AuthStoreConflict(MISSING_PARENT)

const SQLITE_UNIQUE = /UNIQUE constraint failed: prunelle_auth_(\w+)\.(\w+)/
const POSTGRES_UNIQUE = '23505'
const POSTGRES_FOREIGN_KEY = '23503'

function sqliteConflict(message: string): AuthStoreConflict | undefined {
  const unique = SQLITE_UNIQUE.exec(message)
  if (unique !== null)
    return Object.hasOwn(DUPLICATES, `${unique[1]}.${unique[2]}`) ? duplicate(`${unique[1]}.${unique[2]}` as DuplicateKey) : undefined
  return message.includes('FOREIGN KEY constraint failed') ? missingParent() : undefined
}

// Postgres names a unique constraint `<table>_<column>_key`, or `<table>_pkey` for a primary key.
function postgresConflict(err: object): AuthStoreConflict | undefined {
  const errno = 'errno' in err ? err.errno : undefined
  if (errno === POSTGRES_FOREIGN_KEY)
    return missingParent()
  if (errno !== POSTGRES_UNIQUE || !('constraint' in err) || typeof err.constraint !== 'string')
    return undefined
  const found = (Object.keys(DUPLICATES) as DuplicateKey[]).find((key) => {
    const [table, column] = key.split('.')
    return err.constraint === `prunelle_auth_${table}_${column}_key` || (column === 'id' && err.constraint === `prunelle_auth_${table}_pkey`)
  })
  return found === undefined ? undefined : duplicate(found)
}

/** The conflict a SQLite or Postgres error stands for, or undefined for any other failure. */
export function conflictOf(err: unknown): AuthStoreConflict | undefined {
  if (err instanceof AuthStoreConflict)
    return err
  if (typeof err !== 'object' || err === null)
    return undefined
  const conflict = err instanceof Error ? sqliteConflict(err.message) ?? postgresConflict(err) : postgresConflict(err)
  return conflict === undefined ? undefined : new AuthStoreConflict(conflict.message, { cause: err })
}

const rethrow = (err: unknown): never => {
  throw conflictOf(err) ?? err
}

const AsyncFunctionCtor = Object.getPrototypeOf(async () => {}).constructor

/** The store with each method answering a duplicate or a missing parent row as an `AuthStoreConflict`, whatever database refused it. */
export function withStoreConflicts<T extends object>(store: T): T {
  const descriptors = Object.getOwnPropertyDescriptors(store)
  for (const descriptor of Object.values(descriptors)) {
    const method: unknown = descriptor.value
    if (typeof method !== 'function')
      continue
    descriptor.value = method instanceof AsyncFunctionCtor
      ? async function (this: unknown, ...args: unknown[]): Promise<unknown> {
        try {
          return await Reflect.apply(method, this, args)
        }
        catch (err) {
          return rethrow(err)
        }
      }
      : function (this: unknown, ...args: unknown[]): unknown {
        try {
          const result: unknown = Reflect.apply(method, this, args)
          return result instanceof Promise ? result.catch(rethrow) : result
        }
        catch (err) {
          return rethrow(err)
        }
      }
  }
  return Object.defineProperties({}, descriptors) as T
}
