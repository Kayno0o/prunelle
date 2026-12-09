// The personal data auth processes, as `prunelle rgpd --draft` writes it into the privacy notice and the record of processing.

import type { ProcessingDeclaration } from 'prunelle/config'
import type { InactivityPeriod } from './inactivity'

export interface AuthProcessingOptions {
  basePath: string
  sessionTtlSeconds: number
  /** Left out when sessions have no cap past their idle lifetime. */
  absoluteTtlSeconds: number | undefined
  /** Left out when unconfirmed accounts are kept. */
  unverifiedTtlSeconds: number | undefined
  storeIp: boolean | 'truncate'
  storeUserAgent: boolean
  storeOAuthProfile: boolean
  /** The ids of the OAuth providers, such as `github`. */
  providers: readonly string[]
  sendsMail: boolean
  /** Left out when accounts are kept until their owner deletes them. */
  inactivity: InactivityPeriod | undefined
  /** Days the activity log keeps an event; left out when there is no log. */
  activityRetentionDays: number | undefined
}

const PROVIDER_NAMES: Readonly<Record<string, string>> = { github: 'GitHub', google: 'Google', discord: 'Discord' }
const UNITS = [['day', 86_400], ['hour', 3600], ['minute', 60]] as const

function duration(seconds: number): string {
  const [unit, size] = UNITS.find(([, size]) => seconds % size === 0) ?? ['second', 1]
  return new Intl.NumberFormat('fr', { style: 'unit', unit, unitDisplay: 'long' }).format(seconds / size)
}

function sessionData({ storeIp, storeUserAgent }: AuthProcessingOptions): string[] {
  const data: string[] = []
  if (storeUserAgent)
    data.push('pour chaque session, le nom du navigateur')
  if (storeIp !== false)
    data.push(storeIp === 'truncate' ? 'pour chaque session, l\'adresse IP sans sa dernière partie' : 'pour chaque session, l\'adresse IP')
  return data
}

export function authProcessingList(options: AuthProcessingOptions): ProcessingDeclaration[] {
  const providers = options.providers.map(id => PROVIDER_NAMES[id] ?? id)
  const oauth = providers.length === 0 ? [] : [`l'identifiant de votre compte ${providers.join(', ')}`, ...options.storeOAuthProfile ? [`le nom et la photo de profil de ce compte`] : []]
  const absolute = options.absoluteTtlSeconds === undefined ? '' : `, et au plus tard ${duration(options.absoluteTtlSeconds)} après la connexion`
  const unverified = options.unverifiedTtlSeconds === undefined ? '' : ` Un compte dont l'adresse n'est pas confirmée sous ${duration(options.unverifiedTtlSeconds)} est supprimé.`
  const idle = options.inactivity === undefined ? '.' : `, ou jusqu'à ${duration(options.inactivity.days * 86_400)} sans connexion : un e-mail vous prévient ${duration(options.inactivity.warnDays * 86_400)} avant sa suppression.`
  return [{
    name: 'Comptes et connexion',
    purpose: 'Créer votre compte, vous connecter et protéger votre compte.',
    people: 'les personnes qui créent un compte',
    data: [
      'adresse e-mail',
      'empreinte du mot de passe, jamais le mot de passe lui-même',
      ...oauth,
      ...sessionData(options),
      ...options.activityRetentionDays === undefined ? [] : ['l\'historique de l\'activité du compte : connexions, changements de mot de passe ou de moyen de connexion, avec la date et, comme pour les sessions, le navigateur et l\'adresse IP'],
      'si vous les activez, le secret de la double authentification et les clés publiques de vos clés d\'accès',
    ],
    legalBasis: 'Exécution du contrat (RGPD art. 6.1.b) : le compte est le service que vous demandez.',
    retention: `Une session prend fin ${duration(options.sessionTtlSeconds)} après votre dernière visite${absolute}, ou quand vous vous déconnectez.${unverified}${options.activityRetentionDays === undefined ? '' : ` Une ligne de l'historique d'activité est effacée ${duration(options.activityRetentionDays * 86_400)} après sa date.`} Le compte est gardé jusqu'à ce que vous le supprimiez${idle}`,
    recipients: [
      ...providers.length === 0 ? [] : [`${providers.join(', ')}, si vous vous connectez par ce service`],
      ...options.sendsMail ? ['le service d\'envoi d\'e-mails, pour les liens de confirmation et de connexion'] : [],
    ],
    security: [
      'mots de passe hachés avec Argon2id',
      'jetons de session gardés sous forme d\'empreinte SHA-256',
      'cookies HttpOnly et SameSite=Lax, Secure en https',
      'secrets de double authentification chiffrés en AES-256-GCM',
      'tentatives de connexion limitées par compte',
    ],
    formActions: [`${options.basePath}/`],
  }]
}
