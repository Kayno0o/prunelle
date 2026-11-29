// The markup of <ConsentBanner> and <ConsentPreferences>: one form posting to the consent endpoint, with no script.

import type { ConsentBannerProps, ConsentTexts } from '../context'
import type { RequestConsent } from '../server/consent'
import { esc, escAttr, ssrChild } from './index'

function requireCategories(consent: RequestConsent, tag: string): void {
  if (consent.categories.length === 0)
    throw new Error(`prunelle: <${tag}> has no consent category to ask about: declare them in prunelle.config.ts, such as consent: { categories: { analytics: 'Audience measurement' } }.`)
}

function checkboxes(consent: RequestConsent, legend: string | undefined): string {
  const boxes = consent.categories.map((category) => {
    const checked = consent.has(category) ? ' checked' : ''
    return `<label data-part="choice"><input type="checkbox" name="categories" value="${escAttr(category)}"${checked}> ${esc(consent.labels[category] ?? category)}</label>`
  })
  return `<fieldset data-part="choices"><legend>${esc(legend ?? 'Cookies by purpose')}</legend>${boxes.join('')}</fieldset>`
}

// Refuse comes first and looks the same as Accept: the CNIL asks for a refusal as easy as a consent.
function decisionButtons(texts: ConsentTexts): string {
  return `<button type="submit" name="action" value="reject-all" data-ui="button">${esc(texts.refuse ?? 'Refuse all')}</button>`
    + `<button type="submit" name="action" value="accept-all" data-ui="button">${esc(texts.accept ?? 'Accept all')}</button>`
}

function saveButton(texts: ConsentTexts): string {
  return `<button type="submit" name="action" value="save" data-ui="button">${esc(texts.save ?? 'Save my choices')}</button>`
}

export function renderConsentBanner(consent: RequestConsent | undefined, props: ConsentBannerProps): string {
  if (consent === undefined)
    return ''
  requireCategories(consent, 'ConsentBanner')
  if (consent.decided)
    return ''
  const labels = consent.categories.map(category => consent.labels[category] ?? category).join(', ')
  const body = props.children !== undefined
    ? ssrChild(props.children)
    : `<p>This site would like to set cookies for: ${esc(labels)}. You can accept or refuse them, and change your mind at any time.</p>`
  const policy = props.policyHref !== undefined
    ? `<p><a href="${escAttr(props.policyHref)}">${esc(props.policyLabel ?? 'Cookie policy')}</a></p>`
    : ''
  return `<section data-ui="consent" aria-labelledby="pru-consent-title">`
    + `<h2 id="pru-consent-title" data-part="title">${esc(props.title ?? 'Cookies')}</h2>`
    + `<div data-part="body">${body}${policy}</div>`
    + `<form method="post" action="${escAttr(consent.endpoint)}" data-part="form">`
    + `<div data-part="actions">${decisionButtons(props)}</div>`
    + `<details data-part="details"><summary>${esc(props.choose ?? 'Choose')}</summary>${checkboxes(consent, props.legend)}${saveButton(props)}</details>`
    + `</form></section>`
}

export function renderConsentPreferences(consent: RequestConsent | undefined, texts: ConsentTexts): string {
  if (consent === undefined)
    return ''
  requireCategories(consent, 'ConsentPreferences')
  return `<form method="post" action="${escAttr(consent.endpoint)}" data-ui="consent" data-part="preferences">`
    + `${checkboxes(consent, texts.legend)}`
    + `<div data-part="actions">${saveButton(texts)}${decisionButtons(texts)}</div>`
    + `</form>`
}
