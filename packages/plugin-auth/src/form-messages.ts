// The codes a form post carries back to its page in `?error=` or `?notice=`, and the message each one stands for.

import { REAUTH_REQUIRED } from './account'

export type AuthFormCode =
  | 'signin.invalid-credentials'
  | 'signin.email-not-verified'
  | 'signin.password-too-long'
  | 'signup.invalid-email'
  | 'signup.password-too-short'
  | 'signup.password-too-long'
  | 'signup.email-taken'
  | 'signup.verification-sent'
  | 'totp.code-required'
  | 'totp.invalid-code'
  | 'account.reauth-required'
  | 'account.last-owner'

export interface AuthFormMessage {
  code: AuthFormCode
  /** The form the message belongs to, for a page holding several. */
  form: 'signin' | 'signup' | 'totp' | 'account'
  /** The field the message is about, to show it beside that field; absent for a message about the whole form. */
  field?: 'email' | 'password' | 'code' | undefined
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
    'signup.invalid-email': danger('signup.invalid-email', 'email', 'Please enter a valid email address'),
    'signup.password-too-short': danger('signup.password-too-short', 'password', `Password must be at least ${minPasswordLength} characters`),
    'signup.password-too-long': danger('signup.password-too-long', 'password', `Password must be at most ${maxPasswordLength} characters`),
    'signup.email-taken': danger('signup.email-taken', 'email', 'An account with this email already exists'),
    'signup.verification-sent': { code: 'signup.verification-sent', form: 'signup', tone: 'success', text: 'If that address can be registered, a verification link has been sent.' },
    'totp.code-required': danger('totp.code-required', 'code', 'Verification code is required'),
    'totp.invalid-code': danger('totp.invalid-code', 'code', 'Invalid verification code'),
    'account.reauth-required': danger('account.reauth-required', undefined, REAUTH_REQUIRED),
    'account.last-owner': danger('account.last-owner', undefined, 'You are the last owner of an organization other members still use: make one of them owner, or delete the organization, before deleting your account'),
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
