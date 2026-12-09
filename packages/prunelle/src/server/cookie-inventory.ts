// The cookies `<CookieTable>` lists: prunelle's own, each plugin's and the app's, gathered once per server into its app context.

import type { BuildManifest } from '../build/manifest'
import type { AppRuntimeContext, CreateAppContextOptions } from '../plugins/context'
import type { PrunellePlugin } from '../plugins/types'
import type { NormalizedConsentConfig } from './consent'
import { createAppContext } from '../plugins/context'
import { serviceKey } from '../plugins/services'
import { ACTION_ERROR_COOKIE, ACTION_ERROR_MAX_AGE } from './action-flash'

/** One row of the table; a field left out could not be read from the app's source. */
export interface CookieRow {
  name?: string | undefined
  purpose?: string | Readonly<Record<string, string>> | undefined
  category?: string | undefined
  lifetime?: number | 'session' | undefined
}

export interface CookieInventory {
  readonly rows: readonly CookieRow[]
  /** The app's `lang`, which picks the language of the table. */
  readonly lang: string
  /** The consent categories' labels, shown in the category column. */
  readonly labels: Readonly<Record<string, string>>
}

export const COOKIE_INVENTORY = serviceKey<CookieInventory>('prunelle.cookies')

const CONSENT_PURPOSE = {
  en: 'Keeps your cookie choices, so you are not asked again on each page.',
  fr: 'Garde vos choix de cookies, pour ne pas vous les redemander à chaque page.',
}
const ACTION_ERROR_PURPOSE = {
  en: 'Shows the error of a form sent without JavaScript on the page it returns to.',
  fr: 'Affiche l\'erreur d\'un formulaire envoyé sans JavaScript sur la page où il revient.',
}

export interface CookieInventoryOptions {
  consent: NormalizedConsentConfig | undefined
  manifest: Pick<BuildManifest, 'actions' | 'cookies'>
  plugins: readonly PrunellePlugin[]
  site: string | undefined
  lang: string
}

export function cookieInventory({ consent, manifest, plugins, site, lang }: CookieInventoryOptions): CookieInventory {
  const rows: CookieRow[] = []
  if (consent !== undefined)
    rows.push({ name: consent.cookieName, purpose: CONSENT_PURPOSE, category: 'essential', lifetime: consent.maxAge })
  if (manifest.actions.length > 0)
    rows.push({ name: ACTION_ERROR_COOKIE, purpose: ACTION_ERROR_PURPOSE, category: 'essential', lifetime: ACTION_ERROR_MAX_AGE })
  for (const plugin of plugins) {
    const declared = typeof plugin.cookies === 'function' ? plugin.cookies({ site }) : plugin.cookies ?? []
    for (const cookie of declared)
      rows.push({ name: cookie.name, purpose: cookie.purpose, category: cookie.category, lifetime: cookie.maxAge ?? 'session' })
  }
  rows.push(...manifest.cookies ?? [])
  return { rows, lang, labels: consent?.labels ?? {} }
}

export interface ServerAppContextOptions extends Omit<CreateAppContextOptions, 'onRegisterPublicFile'>, Omit<CookieInventoryOptions, 'site'> {
  /** The build's context when the server runs inside one, told of each public file a plugin writes. */
  parent: AppRuntimeContext | undefined
  registerPublicFromDisk: (publicDir: string, rel: string) => void
}

/** The server's app context, holding the cookie inventory `<CookieTable>` renders. */
export function createServerAppContext({ parent, registerPublicFromDisk, consent, manifest, plugins, lang, ...options }: ServerAppContextOptions): AppRuntimeContext {
  const appCtx: AppRuntimeContext = {
    ...createAppContext({
      ...options,
      onRegisterPublicFile: (rel) => {
        parent?.registerPublicFile(rel)
        registerPublicFromDisk(options.publicDir, rel)
      },
    }),
    // The server's own services are server-scoped: the build's are the parent's.
    injectBuild: key => parent?.injectBuild(key),
  }
  appCtx.provide(COOKIE_INVENTORY, cookieInventory({ consent, manifest, plugins, site: options.site, lang }))
  return appCtx
}
