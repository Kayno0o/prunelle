// A prunelle plugin serving /.well-known/security.txt (RFC 9116): where to report a vulnerability, and until when that address holds.

import type { PrunellePlugin } from 'prunelle/config'
import { definePlugin } from 'prunelle/config'

export interface SecurityTxtOptions {
  /** Where to report a vulnerability: a `mailto:` or `https://` URL. */
  contact: string
  /** When the file goes stale, as an ISO 8601 date such as `2027-06-30`: RFC 9116 asks for less than a year ahead. */
  expires: string
}

const CONTACT_RE = /^(?:mailto:|https:\/\/)\S+$/
const YEAR_MS = 365 * 24 * 60 * 60 * 1000

export function securityTxt(options: SecurityTxtOptions): PrunellePlugin {
  // A misuse throws as the config loads, the earliest a plugin can report it, naming the option and its fix.
  if (!CONTACT_RE.test(options.contact))
    throw new Error(`__APP_NAME__: contact "${options.contact}" is neither a mailto: nor an https:// URL: give the address reports go to, such as mailto:security@example.com.`)
  const expires = Date.parse(options.expires)
  if (Number.isNaN(expires))
    throw new Error(`__APP_NAME__: expires "${options.expires}" is not a date: give one such as 2027-06-30.`)
  const body = `Contact: ${options.contact}\nExpires: ${new Date(expires).toISOString()}\n`

  return definePlugin({
    name: '__APP_NAME__',
    server(api) {
      api.route('GET', '/.well-known/security.txt', () => new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } }))
    },
    // What may be intended: `prunelle check` warns, and fails only under --strict.
    check(ctx) {
      if (expires - Date.now() > YEAR_MS)
        ctx.warn(`__APP_NAME__: expires ${options.expires} is more than a year ahead, and RFC 9116 asks for less so a stale contact does not linger: set an earlier date.`)
    },
    // What production cannot run without: a production start refuses while any message is returned, and dev, tests and check warn, each after the plugin's name.
    requires() {
      return expires <= Date.now() ? [`security.txt expired on ${options.expires}, so reporters are told not to trust it: set \`expires\` to a date less than a year ahead.`] : []
    },
  })
}
