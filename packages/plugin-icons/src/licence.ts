// What an installed Iconify set's licence asks of an app that inlines its icons: nothing for MIT, Apache, ISC, BSD, OFL, MPL, CC0 or the Unlicense, a credit or more for the others.

import type { SetInfo } from './sets'

const NON_COMMERCIAL_RE = /(?:^|[- ])NC(?:-|$| )/i
const COPYLEFT_RE = /^(?:A?GPL|LGPL)(?:-|\s|$)|(?:^|[- ])SA(?:-|$| )/i
const ATTRIBUTION_RE = /^CC[- ]BY(?:[- ]|$)/i
const PERMISSIVE_SPDX_RE = /^(?:MIT(?:-0)?|Apache-2\.0|ISC|0BSD|BSD-[A-Za-z0-9.-]+|OFL-[A-Za-z0-9.-]+|MPL-[A-Za-z0-9.-]+|CC0-[A-Za-z0-9.-]+|Unlicense)$/i
const FREE_ALTERNATIVE = 'or use a set under MIT or Apache-2.0'

/** Why the set `prefix` needs a look before its icons ship, as the detail and the fix of a warning; undefined when its licence asks nothing. */
export function licenceProblem(prefix: string, info: SetInfo | undefined): { detail: string, fix: string } | undefined {
  const spdx = info?.license?.spdx?.trim() ?? ''
  const named = `the icon set "${prefix}"${info?.name === undefined ? '' : ` (${info.name})`}`
  if (spdx === '')
    return { detail: `${named} names no licence, so nothing grants the app the use of its icons`, fix: `ask its author for terms, ${FREE_ALTERNATIVE}` }
  const licence = `${named} is under ${info?.license?.title ?? spdx}${info?.license?.url === undefined ? '' : ` (${info.license.url})`}`
  const author = info?.author?.name === undefined ? 'its author' : `${info.author.name}${info.author.url === undefined ? '' : ` (${info.author.url})`}`
  if (NON_COMMERCIAL_RE.test(spdx))
    return { detail: `${licence}, which forbids commercial use`, fix: `use it on a non-commercial site only, ${FREE_ALTERNATIVE}` }
  if (COPYLEFT_RE.test(spdx))
    return { detail: `${licence}, which asks that a work including its icons be shared under the same licence${ATTRIBUTION_RE.test(spdx) ? `, crediting ${author}` : ''}`, fix: `check the app may be, ${FREE_ALTERNATIVE}` }
  if (ATTRIBUTION_RE.test(spdx))
    return { detail: `${licence}, which asks for credit to ${author} wherever its icons show`, fix: `credit it (for instance on the legal notice page) and list "${prefix}" in icons({ credited: [...] }), ${FREE_ALTERNATIVE}` }
  if (PERMISSIVE_SPDX_RE.test(spdx))
    return undefined
  return { detail: `${licence}, which is not a known permissive licence`, fix: `check its terms and list "${prefix}" in icons({ credited: [...] }) once cleared, ${FREE_ALTERNATIVE}` }
}
