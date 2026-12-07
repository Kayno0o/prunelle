// Usernames: the form one is stored and shown in, the key it is unique and looked up by, and what makes one unusable.

export const USERNAME_MIN_LENGTH = 2
export const USERNAME_MAX_LENGTH = 32

export type UsernameProblem = 'length' | 'characters' | 'mixed-scripts'

// Letters and digits in any script, with spaces, dots, hyphens and underscores inside only, so a username never holds the `@` that tells it from an email.
const USERNAME_RE = /^[\p{L}\p{N}](?:[\p{L}\p{N} ._-]*[\p{L}\p{N}])?$/u
const WHITESPACE_RE = /\s+/g
// The scripts a look-alike name reaches for: Latin, and the two that mimic it most.
const CONFUSABLE_SCRIPTS = [/\p{Script=Latin}/u, /\p{Script=Cyrillic}/u, /\p{Script=Greek}/u]

/** The form a username is stored and shown in: NFKC, trimmed, inner whitespace one space. */
export function normalizeUsername(username: string): string {
  return username.normalize('NFKC').trim().replace(WHITESPACE_RE, ' ')
}

/** The case-folded key a username is unique and looked up by, so `Alice` and `alice` are one account. */
export function usernameKey(username: string): string {
  return normalizeUsername(username).toLowerCase()
}

/** Why a username cannot be used, or `undefined` when it can: its length, a character outside letters, digits, space, `.`, `_` and `-`, or Latin mixed with Cyrillic or Greek (a Cyrillic `а` in `аlice`). */
export function usernameProblem(username: string): UsernameProblem | undefined {
  const name = normalizeUsername(username)
  if (name.length < USERNAME_MIN_LENGTH || name.length > USERNAME_MAX_LENGTH)
    return 'length'
  if (!USERNAME_RE.test(name))
    return 'characters'
  return CONFUSABLE_SCRIPTS.filter(script => script.test(name)).length > 1 ? 'mixed-scripts' : undefined
}
