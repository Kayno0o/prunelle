// The rule ids `compliance.ignore` and `prunelle-ignore` comments name, and the config that silences them.

import type { ContrastRule } from './compliance-contrast'
import type { EcoJsxRule } from './compliance-eco'
import type { RgaaJsxRule } from './compliance-rgaa'
import type { RgaaPageRule } from './compliance-rgaa-pages'
import type { PrunellePluginRules } from '../plugins/public'
import { ECO_JSX_RULES } from './compliance-eco'
import { RGAA_JSX_RULES } from './compliance-rgaa'

export type ComplianceRule =
  | RgaaJsxRule
  | RgaaPageRule
  | ContrastRule
  | EcoJsxRule
  | 'rgesn/large-public-file'
  | 'rgesn/declaration'
  | 'rgesn/island-by-value'
  | 'rgesn/island-schema-weight'
  | 'rgpd/third-party-url'
  | 'rgpd/consent-retention'
  | 'rgpd/consent-preferences'
  | 'rgpd/cookie-category'
  | 'rgpd/cookie-purpose'
  | 'rgpd/privacy-notice'
  | 'lcen/legal-notice'
  | 'rgaa/document-lang'
  | 'rgaa/accessibility-statement'
  | 'security/csrf-off'
  | 'security/proxy-no-site'
  | 'security/html-sink'
  | FormWarningRule

/** The warnings of the form-vs-action check (`cli/check-forms.ts`), silenced like the compliance rules. */
export type FormWarningRule = 'action/unguarded-public-form' | 'form/invalid-option' | 'form/schema-unsupported' | 'form/unchecked'

export interface ComplianceConfig {
  /** Compliance rules to silence across the app, the warning rules of the plugins it uses included. */
  ignore?: readonly (ComplianceRule | keyof PrunellePluginRules)[] | undefined
  /** Set `true` for French public-sector sites (RGAA requires an accessibility statement page). */
  publicBody?: boolean | undefined
  /** Custom route path for the legal notice page, or `false` to silence `lcen/legal-notice`. */
  legalNotice?: string | false | undefined
  /** Custom route path for the privacy notice page, or `false` to silence `rgpd/privacy-notice`. */
  privacyNotice?: string | false | undefined
}

export const STATEMENT_PLACEHOLDER = '[à compléter'

export const COMPLIANCE_RULES = new Set<ComplianceRule>([
  ...RGAA_JSX_RULES,
  ...ECO_JSX_RULES,
  'rgesn/large-public-file',
  'rgesn/declaration',
  'rgesn/island-by-value',
  'rgesn/island-schema-weight',
  'rgpd/third-party-url',
  'rgpd/consent-retention',
  'rgpd/consent-preferences',
  'rgpd/cookie-category',
  'rgpd/cookie-purpose',
  'rgpd/privacy-notice',
  'lcen/legal-notice',
  'rgaa/document-lang',
  'rgaa/accessibility-statement',
  'rgaa/skip-link',
  'rgaa/page-title',
  'rgaa/contrast',
  'security/csrf-off',
  'security/proxy-no-site',
  'security/html-sink',
  'action/unguarded-public-form',
  'form/invalid-option',
  'form/schema-unsupported',
  'form/unchecked',
])
