// The app's sign-up and OAuth sign-in hooks: the fields a hook returns are written to the account, and a throw refuses the attempt.

import type { AuthFormCode } from './form-messages'
import type { OAuthProfile } from './oauth'
import type { AuthUser, PublicUser } from './store'

/** The fields a hook may set on an account: all but its id, email, password hash and timestamps. */
export type AccountFields<TUser extends AuthUser = AuthUser> = Partial<Omit<TUser, 'id' | 'email' | 'passwordHash' | 'createdAt' | 'updatedAt'>>

/** The provider and its profile behind an OAuth sign-up or sign-in. */
export interface OAuthOrigin {
  provider: string
  profile: OAuthProfile
}

/** What `onSignUp` receives: the account about to be stored, with `provider` and `profile` on an OAuth sign-up. */
export interface SignUpEvent<TUser extends AuthUser = AuthUser> extends Partial<OAuthOrigin> {
  user: PublicUser<TUser>
}

/** What `onOAuthSignIn` receives: the account signing in, with the provider's profile. */
export interface OAuthSignInEvent<TUser extends AuthUser = AuthUser> extends OAuthOrigin {
  user: PublicUser<TUser>
}

export type AccountHook<TEvent, TUser extends AuthUser = AuthUser> = (event: TEvent) => AccountFields<TUser> | void | Promise<AccountFields<TUser> | void>

export type InsertUser<TUser extends AuthUser = AuthUser> = (fields: Pick<AuthUser, 'email' | 'emailVerified'> & Partial<TUser>, oauth?: OAuthOrigin) => Promise<TUser>

type RefusalCode = Extract<AuthFormCode, 'signup.refused' | 'signin.refused'>

/** An app hook refused a sign-up or a sign-in: the auth routes answer it with `code`, which `auth.formMessage(url)` reads. */
export class AuthRefusal extends Error {
  readonly code: RefusalCode

  constructor(code: RefusalCode, cause: unknown) {
    super(`prunelle: the app's ${code === 'signup.refused' ? 'onSignUp' : 'onOAuthSignIn'} hook refused this ${code === 'signup.refused' ? 'sign-up' : 'sign-in'}`, { cause })
    this.name = 'AuthRefusal'
    this.code = code
  }
}

export async function runAccountHook<TEvent, TUser extends AuthUser>(
  hook: AccountHook<TEvent, TUser> | undefined,
  event: TEvent,
  code: RefusalCode,
): Promise<AccountFields<TUser> | undefined> {
  if (hook === undefined)
    return undefined
  try {
    return (await hook(event)) ?? undefined
  }
  catch (err) {
    const refusal = new AuthRefusal(code, err)
    console.error(`[prunelle/auth] ${refusal.message}:`, err)
    throw refusal
  }
}
