// The RGAA 4.1 criteria each static rule partly covers, so `prunelle check` can say how little a clean run proves.

import type { ContrastRule } from './compliance-contrast'
import type { RgaaJsxRule } from './compliance-rgaa'
import type { RgaaPageRule } from './compliance-rgaa-pages'

/** The criteria of the RGAA 4.1. */
export const RGAA_CRITERIA_TOTAL = 106

// Every rule has an entry, so a new rule cannot ship without saying which criteria it touches. `rgaa/autofocus` maps to none: no criterion names it.
const CRITERIA_BY_RULE: Record<RgaaJsxRule | RgaaPageRule | ContrastRule | 'rgaa/document-lang', readonly string[]> = {
  'rgaa/img-alt': ['1.1', '1.2'],
  'rgaa/form-label': ['11.1'],
  'rgaa/accessible-name': ['1.1', '6.2', '11.9'],
  'rgaa/duplicate-id': ['8.2'],
  'rgaa/positive-tabindex': ['12.8'],
  'rgaa/nested-control': ['8.2'],
  'rgaa/link-as-button': ['7.1'],
  'rgaa/unknown-role': ['7.1'],
  'rgaa/unknown-aria': ['7.1'],
  'rgaa/invalid-aria-value': ['7.1'],
  'rgaa/skipped-heading': ['9.1'],
  'rgaa/table-without-header': ['5.6'],
  'rgaa/fieldset-without-legend': ['11.5', '11.6'],
  'rgaa/click-without-key': ['7.3'],
  'rgaa/autofocus': [],
  'rgaa/meta-refresh': ['13.1'],
  'rgaa/role-without-focus': ['7.3'],
  'rgaa/mouse-only': ['7.3'],
  'rgaa/frame-title': ['2.1'],
  'rgaa/empty-heading': ['9.1'],
  'rgaa/autocomplete': ['11.13'],
  'rgaa/generic-link-text': ['6.1'],
  'rgaa/video-captions': ['4.3'],
  'rgaa/table-caption': ['5.4'],
  'rgaa/document-lang': ['8.3'],
  'rgaa/skip-link': ['12.7'],
  'rgaa/page-title': ['8.5'],
  'rgaa/contrast': ['3.2'],
}

/** How many distinct RGAA criteria at least one rule of `prunelle check` partly covers. */
export function rgaaCriteriaCovered(): number {
  return new Set(Object.values(CRITERIA_BY_RULE).flat()).size
}
