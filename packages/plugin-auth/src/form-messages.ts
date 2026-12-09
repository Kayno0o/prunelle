// The codes a form post carries back to its page in `?error=` or `?notice=`, and the message each one stands for.

import { REAUTH_REQUIRED } from './account'
import { USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH } from './username'

export type AuthFormCode =
  | 'signin.invalid-credentials'
  | 'signin.email-not-verified'
  | 'signin.password-too-long'
  | 'signin.oauth-cancelled'
  | 'signin.oauth-failed'
  | 'signin.refused'
  | 'signin.banned'
  | 'signup.invalid-email'
  | 'signup.password-too-short'
  | 'signup.password-too-long'
  | 'signup.email-taken'
  | 'signup.invalid-username'
  | 'signup.username-taken'
  | 'signup.verification-sent'
  | 'signup.refused'
  | 'totp.code-required'
  | 'totp.invalid-code'
  | 'account.reauth-required'
  | 'account.last-owner'
  | 'account.email-unchanged'
  | 'account.email-change-sent'
  | 'account.email-changed'
  | 'account.oauth-linked'
  | 'account.oauth-unlinked'
  | 'account.oauth-already-linked'
  | 'account.oauth-provider-linked'
  | 'account.oauth-not-linked'
  | 'account.last-signin-method'
  | 'password.exists'
  | 'password.invalid-email'
  | 'password.reset-sent'
  | 'password.invalid-token'
  | 'password.too-short'
  | 'password.too-long'
  | 'password.current-invalid'
  | 'password.changed'

export interface AuthFormMessage {
  code: AuthFormCode
  /** The form the message belongs to, for a page holding several. */
  form: 'signin' | 'signup' | 'totp' | 'account' | 'password'
  /** The field the message is about, to show it beside that field; absent for a message about the whole form. */
  field?: 'email' | 'username' | 'password' | 'code' | undefined
  tone: 'danger' | 'success'
  text: string
}

export type AuthFormMessages = Readonly<Record<AuthFormCode, AuthFormMessage>>

export function authFormMessages(minPasswordLength: number, maxPasswordLength: number): AuthFormMessages {
  const danger = (code: AuthFormCode, field: AuthFormMessage['field'], text: string): AuthFormMessage =>
    ({ code, form: code.slice(0, code.indexOf('.')) as AuthFormMessage['form'], field, tone: 'danger', text })
  return {
    'signin.invalid-credentials': danger('signin.invalid-credentials', undefined, 'Invalid email or password'),
    'signin.email-not-verified': danger('signin.email-not-verified', undefined, 'Email not verified'),
    'signin.password-too-long': danger('signin.password-too-long', 'password', `Password must be at most ${maxPasswordLength} characters`),
    'signin.oauth-cancelled': danger('signin.oauth-cancelled', undefined, 'Sign-in was cancelled'),
    'signin.oauth-failed': danger('signin.oauth-failed', undefined, 'Sign-in with the provider failed'),
    'signin.refused': danger('signin.refused', undefined, 'This account cannot sign in'),
    'signin.banned': danger('signin.banned', undefined, 'This account is banned'),
    'signup.refused': danger('signup.refused', undefined, 'This account cannot be created'),
    'signup.invalid-email': danger('signup.invalid-email', 'email', 'Please enter a valid email address'),
    'signup.password-too-short': danger('signup.password-too-short', 'password', `Password must be at least ${minPasswordLength} characters`),
    'signup.password-too-long': danger('signup.password-too-long', 'password', `Password must be at most ${maxPasswordLength} characters`),
    'signup.email-taken': danger('signup.email-taken', 'email', 'An account with this email already exists'),
    'signup.invalid-username': danger('signup.invalid-username', 'username', `A username is ${USERNAME_MIN_LENGTH} to ${USERNAME_MAX_LENGTH} letters or digits, with spaces, dots, hyphens or underscores between them`),
    'signup.username-taken': danger('signup.username-taken', 'username', 'This username is already taken'),
    'signup.verification-sent': { code: 'signup.verification-sent', form: 'signup', tone: 'success', text: 'If that address can be registered, a verification link has been sent.' },
    'totp.code-required': danger('totp.code-required', 'code', 'Verification code is required'),
    'totp.invalid-code': danger('totp.invalid-code', 'code', 'Invalid verification code'),
    'account.reauth-required': danger('account.reauth-required', undefined, REAUTH_REQUIRED),
    'account.last-owner': danger('account.last-owner', undefined, 'You are the last owner of an organization other members still use: make one of them owner, or delete the organization, before deleting your account'),
    'account.email-unchanged': danger('account.email-unchanged', 'email', 'This is already the email address of your account'),
    'account.email-change-sent': { code: 'account.email-change-sent', form: 'account', field: 'email', tone: 'success', text: 'If that address can be used, a confirmation link has been sent to it.' },
    'account.email-changed': { code: 'account.email-changed', form: 'account', tone: 'success', text: 'Your email address has been changed.' },
    'account.oauth-linked': { code: 'account.oauth-linked', form: 'account', tone: 'success', text: 'The provider is linked to your account.' },
    'account.oauth-unlinked': { code: 'account.oauth-unlinked', form: 'account', tone: 'success', text: 'The provider is no longer linked to your account.' },
    'account.oauth-already-linked': danger('account.oauth-already-linked', undefined, 'That provider account is already linked to another account'),
    'account.oauth-provider-linked': danger('account.oauth-provider-linked', undefined, 'Another account of this provider is already linked to your account: unlink it first'),
    'account.oauth-not-linked': danger('account.oauth-not-linked', undefined, 'That provider is not linked to your account'),
    'account.last-signin-method': danger('account.last-signin-method', undefined, 'This is the only way you can sign in: set a password or add another provider or a passkey first'),
    'password.exists': danger('password.exists', 'password', 'This account already has a password: change it instead'),
    'password.invalid-email': danger('password.invalid-email', 'email', 'Please enter a valid email address'),
    'password.reset-sent': { code: 'password.reset-sent', form: 'password', tone: 'success', text: 'If an account with that email exists, a password reset link has been sent.' },
    'password.invalid-token': danger('password.invalid-token', undefined, 'Invalid or expired password reset link'),
    'password.too-short': danger('password.too-short', 'password', `Password must be at least ${minPasswordLength} characters`),
    'password.too-long': danger('password.too-long', 'password', `Password must be at most ${maxPasswordLength} characters`),
    'password.current-invalid': danger('password.current-invalid', 'password', 'Current password is incorrect'),
    'password.changed': { code: 'password.changed', form: 'password', tone: 'success', text: 'Your password has been updated.' },
  }
}

/** The message a page's URL carries, read only from the codes above, so a crafted link cannot put its own words on the page. */
export function readFormMessage(messages: AuthFormMessages, url: URL): AuthFormMessage | undefined {
  const error = url.searchParams.get('error')
  const code = error ?? url.searchParams.get('notice')
  if (code === null || !Object.hasOwn(messages, code))
    return undefined
  const found = messages[code as AuthFormCode]
  return (found.tone === 'danger') === (error !== null) ? found : undefined
}
