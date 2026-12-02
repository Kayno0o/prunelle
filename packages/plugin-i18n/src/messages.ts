// Messages: a text per key, or one per plural category that `Intl.PluralRules` picks from a count, with `{name}` placeholders filled in.

import { writeKeyTypes } from 'prunelle/config'

/** The forms of a message that varies by count; `other` is the one every language has. `zero`, when given, wins for a count of 0 in any language. */
export interface PluralMessage {
  zero?: string | undefined
  one?: string | undefined
  two?: string | undefined
  few?: string | undefined
  many?: string | undefined
  other: string
}

export type Message = string | PluralMessage
export type Messages = Record<string, Record<string, Message>>

/** The keys of the default locale's messages, filled in by the `prunelle-i18n.d.ts` that `prunelle dev`, `build` and `check` write beside the routes folder. */
export interface I18nKeys {}

/** A key of the default locale's messages, or any string until prunelle has written `prunelle-i18n.d.ts`. */
export type I18nKey = [keyof I18nKeys] extends [never] ? string : Extract<keyof I18nKeys, string>

/** Values for a message's `{name}` placeholders; `count` also picks the plural form. */
export type I18nVars = Readonly<Record<string, string | number>>

const PLACEHOLDER_RE = /\{(\w+)\}/g
const PLURAL_CATEGORIES = ['zero', 'one', 'two', 'few', 'many', 'other'] as const

function pluralForm(locale: string, forms: PluralMessage, count: unknown): string {
  if (typeof count !== 'number')
    return forms.other
  if (count === 0 && forms.zero !== undefined)
    return forms.zero
  return forms[new Intl.PluralRules(locale).select(count)] ?? forms.other
}

/** The text of `key` in `locale`, else in `defaultLocale`, else the key itself; a plural message takes its form from `vars.count`. */
export function translate(messages: Messages, locale: string, defaultLocale: string, key: string, vars?: I18nVars): string {
  const own = messages[locale]?.[key]
  const message = own ?? messages[defaultLocale]?.[key]
  if (message === undefined)
    return key
  const textLocale = own === undefined ? defaultLocale : locale
  const text = typeof message === 'string' ? message : pluralForm(textLocale, message, vars?.count)
  if (vars === undefined)
    return text
  return text.replace(PLACEHOLDER_RE, (whole, name: string) => {
    const value = vars[name]
    if (value === undefined)
      return whole
    return typeof value === 'number' ? new Intl.NumberFormat(textLocale).format(value) : value
  })
}

export interface PluralProblem {
  /** `error` for a form no language has, `warn` for a form the locale uses that falls back to `other`. */
  level: 'error' | 'warn'
  text: string
}

/** The plural forms a message lacks for its locale, a form no language has, and a key plural in the default locale but plain text in another. */
export function* pluralProblems(messages: Messages, locales: readonly string[], defaultLocale: string): Generator<PluralProblem> {
  const base = messages[defaultLocale] ?? {}
  for (const locale of locales) {
    const needed = new Intl.PluralRules(locale).resolvedOptions().pluralCategories
    for (const [key, message] of Object.entries(messages[locale] ?? {})) {
      const baseMessage = base[key]
      if (typeof message === 'string') {
        if (baseMessage !== undefined && typeof baseMessage !== 'string')
          yield { level: 'warn', text: `${locale}: "${key}" is plain text where ${defaultLocale} varies it by count: give it the forms ${needed.join(', ')}` }
        continue
      }
      const missing = needed.filter(category => message[category] === undefined)
      if (missing.length > 0)
        yield { level: 'warn', text: `${locale}: "${key}" lacks the plural forms ${missing.join(', ')} that ${locale} uses: add them, or every count falling there reads the "other" form` }
      const unknown = Object.keys(message).filter(category => !(PLURAL_CATEGORIES as readonly string[]).includes(category))
      if (unknown.length > 0)
        yield { level: 'error', text: `${locale}: "${key}" has ${unknown.map(c => `"${c}"`).join(', ')}, which no language uses: name each form zero, one, two, few, many or other` }
    }
  }
}

export const KEY_TYPES_FILE = 'prunelle-i18n.d.ts'

/** Writes `prunelle-i18n.d.ts` beside the routes folder, so `t()` refuses a key the default locale does not have. */
export function writeMessageKeyTypes(root: string, routesDir: string, keys: readonly string[]): void {
  writeKeyTypes(root, routesDir, { file: KEY_TYPES_FILE, header: 'Written by @prunellejs/i18n from the default locale\'s messages: the keys t() accepts.', module: '@prunellejs/i18n', interface: 'I18nKeys', keys })
}
