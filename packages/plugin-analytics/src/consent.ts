// Whether counting waits for consent, and for which category: the app's options and where the provider's collector lives decide.

import type { AnalyticsOptions } from './types'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

// A collector the publisher runs for itself: loopback, the site's own host, or a subdomain of it (`www.` ignored).
export function isOwnHost(host: string | undefined, site: string | undefined): boolean {
  if (host === undefined)
    return false
  const normalizedHost = host.toLowerCase()
  if (LOOPBACK_HOSTS.has(normalizedHost))
    return true
  if (site === undefined || !URL.canParse(site))
    return false
  const base = new URL(site).hostname.toLowerCase().replace(/^www\./, '')
  return normalizedHost === base || normalizedHost === `www.${base}` || normalizedHost.endsWith(`.${base}`)
}

export function resolveConsentCategory(options: AnalyticsOptions, site: string | undefined): string | undefined {
  if (options.consentCategory === false)
    return undefined
  if (typeof options.consentCategory === 'string') {
    const trimmed = options.consentCategory.trim()
    if (trimmed.toLowerCase() === 'essential')
      throw new Error('prunelle: @prunellejs/analytics consentCategory cannot be "essential" (essential is always granted and cannot be declared in consent.categories): set requiresConsent: false to count without consent.')
    if (options.requiresConsent === false)
      return undefined
    return trimmed !== '' ? trimmed : 'analytics'
  }
  const { provider } = options
  const needsConsent = options.requiresConsent ?? (options.sendIp === true || (provider.requiresConsent ?? !isOwnHost(provider.host, site)))
  return needsConsent ? 'analytics' : undefined
}
