// Account creation, shared by every sign-up path and `auth.createUser`: defaults, the app's `onSignUp`, then the store.

import type { InsertUser } from './hooks'
import type { AuthOptions, CreateUserInput } from './index'
import type { AuthStore, AuthUser, PublicUser } from './store'
import { hashPassword } from './crypto'
import { runAccountHook } from './hooks'
import { isValidEmail } from './http'
import { normalizeEmail, toPublicUser } from './store'
import { usernameProblem } from './username'

export async function registerUser<TUser extends AuthUser>(
  store: AuthStore<TUser>,
  observeAsync: <T>(value: T | Promise<T>) => T | Promise<T>,
  insertUser: InsertUser<TUser>,
  input: CreateUserInput<TUser>,
): Promise<PublicUser<TUser>> {
  const { email: rawEmail, password, name, avatarUrl, roles, emailVerified, username, ...extra } = input
  const email = normalizeEmail(rawEmail)
  if (!isValidEmail(email))
    throw new Error('Invalid email address')
  if (await observeAsync(store.getUserByEmail(email)))
    throw new Error('Email is already registered')
  if (username !== undefined && usernameProblem(username) !== undefined)
    throw new Error(`Invalid username: ${usernameProblem(username)}`)
  if (username !== undefined && await observeAsync(store.getUserByUsername(username)))
    throw new Error('Username is already taken')

  const passwordHash = password !== undefined ? await hashPassword(password) : undefined
  let created: TUser
  try {
    created = await insertUser({
      ...extra,
      email,
      ...(name !== undefined ? { name } : {}),
      ...(username !== undefined ? { username } : {}),
      ...(avatarUrl !== undefined ? { avatarUrl } : {}),
      ...(roles !== undefined ? { roles: [...roles] } : {}),
      emailVerified: emailVerified ?? false,
      ...(passwordHash !== undefined ? { passwordHash } : {}),
    } as Pick<AuthUser, 'email' | 'emailVerified'> & Partial<TUser>)
  }
  catch (err) {
    if (await observeAsync(store.getUserByEmail(email)))
      throw new Error('Email is already registered', { cause: err })
    throw err
  }
  return toPublicUser(created)
}

export function userInserter<TUser extends AuthUser>(
  store: AuthStore<TUser>,
  observeAsync: <T>(value: T | Promise<T>) => T | Promise<T>,
  defaultRoles: readonly string[],
  options: Pick<AuthOptions<TUser>, 'defaultUserFields' | 'onSignUp'>,
): InsertUser<TUser> {
  const { defaultUserFields, onSignUp } = options
  return async (fields, oauth) => {
    const now = Date.now()
    const defaults = typeof defaultUserFields === 'function'
      ? (defaultUserFields as () => Partial<TUser>)()
      : (defaultUserFields as Partial<TUser> | undefined)
    const draft = {
      id: crypto.randomUUID(),
      roles: [...defaultRoles],
      createdAt: now,
      updatedAt: now,
      ...defaults,
      ...fields,
    } as TUser
    const set = await runAccountHook(onSignUp, { user: toPublicUser(draft), ...oauth }, 'signup.refused')
    return observeAsync(store.createUser(set === undefined ? draft : { ...draft, ...set }))
  }
}

