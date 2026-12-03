// The markup of <CookieTable>: one row per cookie the site sets, in the app's language, with no script.

import type { CookieTableProps } from '../context'
import type { CookieInventory, CookieRow } from '../server/cookie-inventory'
import { esc } from './index'

interface CookieTableTexts {
  caption: string
  name: string
  purpose: string
  category: string
  lifetime: string
  essential: string
  session: string
  /** A field the source does not give, such as `[to fill in: purpose]`. */
  missing: (field: string) => string
}

const ENGLISH: CookieTableTexts = {
  caption: 'Cookies this site sets',
  name: 'Name',
  purpose: 'Purpose',
  category: 'Category',
  lifetime: 'Lifetime',
  essential: 'Essential',
  session: 'Browser session',
  missing: field => `[to fill in: ${field}]`,
}

const FRENCH: CookieTableTexts = {
  caption: 'Cookies déposés par ce site',
  name: 'Nom',
  purpose: 'Finalité',
  category: 'Catégorie',
  lifetime: 'Durée de conservation',
  essential: 'Nécessaire',
  session: 'Session du navigateur',
  missing: field => `[à compléter : ${field}]`,
}

const FRENCH_FIELDS: Readonly<Record<string, string>> = { name: 'nom', purpose: 'finalité', category: 'catégorie', lifetime: 'durée' }

// The largest unit the lifetime is a whole number of, a month counted as 30 days and a year as 365; 30 days stays 30 days rather than 1 month.
const UNITS = [['year', 31_536_000, 1], ['month', 2_592_000, 2], ['day', 86_400, 1], ['hour', 3600, 1], ['minute', 60, 1]] as const

function formatLifetime(seconds: number, lang: string): string {
  const [unit, size] = UNITS.find(([, size, least]) => seconds >= size * least && seconds % size === 0) ?? ['second', 1]
  return new Intl.NumberFormat(lang, { style: 'unit', unit, unitDisplay: 'long' }).format(seconds / size)
}

function purposeIn(purpose: CookieRow['purpose'], lang: string): string | undefined {
  if (purpose === undefined || typeof purpose === 'string')
    return purpose
  return purpose[lang] ?? purpose[lang.split('-', 1)[0]!] ?? purpose.en ?? Object.values(purpose)[0]
}

export function renderCookieTable(inventory: CookieInventory | undefined, props: CookieTableProps, lang?: string): string {
  if (inventory === undefined)
    return ''
  const activeLang = lang ?? inventory.lang
  const french = activeLang.split('-', 1)[0]!.toLowerCase() === 'fr'
  const texts = french ? FRENCH : ENGLISH
  const missing = (field: string): string => esc(texts.missing(french ? FRENCH_FIELDS[field]! : field))
  const rows = inventory.rows.map((row) => {
    const purpose = purposeIn(row.purpose, activeLang)
    const category = row.category === 'essential' ? texts.essential : row.category === undefined ? undefined : inventory.labels[row.category] ?? row.category
    const lifetime = row.lifetime === 'session' ? texts.session : row.lifetime === undefined ? undefined : formatLifetime(row.lifetime, activeLang)
    return `<tr><td>${row.name === undefined ? missing('name') : `<code>${esc(row.name)}</code>`}</td>`
      + `<td>${purpose === undefined ? missing('purpose') : esc(purpose)}</td>`
      + `<td>${category === undefined ? missing('category') : esc(category)}</td>`
      + `<td>${lifetime === undefined ? missing('lifetime') : esc(lifetime)}</td></tr>`
  })
  const head = [texts.name, texts.purpose, texts.category, texts.lifetime].map(label => `<th scope="col">${esc(label)}</th>`).join('')
  return `<table data-ui="table"><caption>${esc(props.caption ?? texts.caption)}</caption><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table>`
}
