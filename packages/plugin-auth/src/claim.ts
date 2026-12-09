// What an unverified account's squatter keeps once the mailbox owner proves the address.

import type { SessionManager } from './session'
import type { AuthStore, AuthUser } from './store'

/**
 * Ends everything a squatter signed in or enrolled on an unverified account: sessions, provider links, TOTP, recovery codes and passkeys.
 * Every path that hands the account to the mailbox owner (a link, a provider, a reset, a second sign-up) goes through here, so a new kind of credential is added in one place.
 */
export async function revokeSquatterAccess<TUser extends AuthUser>(store: AuthStore<TUser>, sessions: SessionManager<TUser>, userId: string): Promise<void> {
  const { observeAsync } = sessions
  await observeAsync(store.deleteUserSessions(userId))
  await observeAsync(store.deleteUserOAuthAccounts(userId))
  await observeAsync(store.deleteTotp?.(userId))
  await observeAsync(store.deleteRecoveryCodes?.(userId))
  await observeAsync(store.deleteUserPasskeys?.(userId))
}

// The password goes first, so a squatter cannot sign in again during the purge, and the account is marked verified last: a purge that throws leaves it unverified, for the next claim to finish.
export function unverifiedClaimer<TUser extends AuthUser>(store: AuthStore<TUser>, sessions: SessionManager<TUser>): (user: TUser) => Promise<TUser> {
  return async (user) => {
    await sessions.observeAsync(store.updateUser(user.id, { passwordHash: undefined } as Partial<Omit<TUser, 'id' | 'createdAt'>>))
    await revokeSquatterAccess(store, sessions, user.id)
    return (await sessions.observeAsync(store.updateUser(user.id, { emailVerified: true } as Partial<Omit<TUser, 'id' | 'createdAt'>>))) ?? { ...user, passwordHash: undefined, emailVerified: true }
  }
}
