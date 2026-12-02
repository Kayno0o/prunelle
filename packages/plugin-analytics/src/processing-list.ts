// The personal data analytics sends to its provider, as `prunelle rgpd --draft` writes it into the privacy notice and the record of processing.

import type { ProcessingDeclaration } from 'prunelle/config'

export interface AnalyticsProcessingOptions {
  /** The provider's host, such as `plausible.io`. */
  host: string | undefined
  /** The consent category counting waits for, or `undefined` when it counts without consent. */
  consentCategory: string | undefined
  sendIp: boolean
  webVitals: boolean
  includeQueryParams: readonly string[]
}

export function analyticsProcessingList(options: AnalyticsProcessingOptions): ProcessingDeclaration[] {
  const params = options.includeQueryParams.length === 0 ? 'sans ses paramètres' : `avec ses seuls paramètres ${options.includeQueryParams.join(', ')}`
  return [{
    name: 'Mesure d\'audience',
    purpose: 'Compter les visites et les pages vues, pour améliorer le site.',
    people: 'les visiteurs du site',
    data: [
      `adresse de la page vue, ${params}, et de la page de provenance`,
      'navigateur, réduit à sa version principale, et langue',
      'identifiant de visite calculé sans cookie à partir de l\'adresse IP et du navigateur, renouvelé chaque jour',
      ...options.sendIp ? ['adresse IP'] : [],
      ...options.webVitals ? ['mesures de la vitesse d\'affichage des pages'] : [],
    ],
    legalBasis: options.consentCategory === undefined ? undefined : `Consentement (RGPD art. 6.1.a), demandé dans la catégorie « ${options.consentCategory} » du bandeau cookies.`,
    recipients: options.host === undefined ? [] : [`le service de mesure d'audience, ${options.host}`],
  }]
}
