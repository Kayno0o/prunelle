// The markup of <ConsentBanner> and <ConsentPreferences>: one form posting to the consent endpoint, with no script.

import type { ConsentBannerProps, ConsentTexts } from '../context'
import type { RequestConsent } from '../server/consent'
import type { ConsentDefaults } from './consent-texts'
import { consentDefaults } from './consent-texts'
import { esc, escAttr, ssrChild } from './index'

function requireCategories(consent: RequestConsent, tag: string): void {
  if (consent.categories.length === 0)
    throw new Error(`prunelle: <${tag}> has no consent category to ask about: declare them in prunelle.config.ts, such as consent: { categories: { analytics: 'Audience measurement' } }.`)
}

function checkboxes(consent: RequestConsent, legend: string): string {
  const boxes = consent.categories.map((category) => {
    const checked = consent.has(category) ? ' checked' : ''
    return `<label data-part="choice"><input type="checkbox" name="categories" value="${escAttr(category)}"${checked}> ${esc(consent.labels[category] ?? category)}</label>`
  })
  return `<fieldset data-part="choices"><legend>${esc(legend)}</legend>${boxes.join('')}</fieldset>`
}

// Refuse comes first and looks the same as Accept: the CNIL asks for a refusal as easy as a consent.
function decisionButtons(texts: ConsentTexts, defaults: ConsentDefaults): string {
  return `<button type="submit" name="action" value="reject-all" data-ui="button">${esc(texts.refuse ?? defaults.refuse)}</button>`
    + `<button type="submit" name="action" value="accept-all" data-ui="button">${esc(texts.accept ?? defaults.accept)}</button>`
}

function saveButton(texts: ConsentTexts, defaults: ConsentDefaults): string {
  return `<button type="submit" name="action" value="save" data-ui="button">${esc(texts.save ?? defaults.save)}</button>`
}

const bannersRendered = new WeakMap<RequestConsent, number>()

// The first banner of a request keeps the plain id, so a stylesheet or test that names it still finds it; a later one gets a number.
function nextTitleId(consent: RequestConsent): string {
  const count = (bannersRendered.get(consent) ?? 0) + 1
  bannersRendered.set(consent, count)
  return count === 1 ? 'pru-consent-title' : `pru-consent-title-${count}`
}

export function renderConsentBanner(consent: RequestConsent | undefined, props: ConsentBannerProps, lang?: string): string {
  if (consent === undefined)
    return ''
  requireCategories(consent, 'ConsentBanner')
  if (consent.decided)
    return ''
  const defaults = consentDefaults(lang ?? consent.lang)
  const labels = consent.categories.map(category => consent.labels[category] ?? category).join(', ')
  const body = props.children !== undefined
    ? ssrChild(props.children)
    : `<p>${defaults.body(esc(labels))}</p>`
  const policy = props.policyHref !== undefined
    ? `<p><a href="${escAttr(props.policyHref)}">${esc(props.policyLabel ?? defaults.policy)}</a></p>`
    : ''
  const titleId = nextTitleId(consent)
  return `<section data-ui="consent" aria-labelledby="${titleId}">`
    + `<h2 id="${titleId}" data-part="title">${esc(props.title ?? defaults.title)}</h2>`
    + `<div data-part="body">${body}${policy}</div>`
    + `<form method="post" action="${escAttr(consent.endpoint)}" data-part="form">`
    + `<div data-part="actions">${decisionButtons(props, defaults)}</div>`
    + `<details data-part="details"><summary>${esc(props.choose ?? defaults.choose)}</summary>${checkboxes(consent, props.legend ?? defaults.legend)}${saveButton(props, defaults)}</details>`
    + `</form></section>`
}

export function renderConsentPreferences(consent: RequestConsent | undefined, texts: ConsentTexts, lang?: string): string {
  if (consent === undefined)
    return ''
  requireCategories(consent, 'ConsentPreferences')
  const defaults = consentDefaults(lang ?? consent.lang)
  return `<form method="post" action="${escAttr(consent.endpoint)}" data-ui="consent" data-part="preferences">`
    + `${checkboxes(consent, texts.legend ?? defaults.legend)}`
    + `<div data-part="actions">${saveButton(texts, defaults)}${decisionButtons(texts, defaults)}</div>`
    + `</form>`
}
