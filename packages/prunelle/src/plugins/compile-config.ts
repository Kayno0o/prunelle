// Compile-time runtime shim for `prunelle/config`: omits build/a11y helpers so Bun AOT `--trim` never traces `playwright-core` or `oxc-parser`.

export { isInside } from '../build/is-inside'
export { defineConfig, definePlugin } from './config'
export { scheduleDaily } from './daily'
export { CONTENT_COLLECTIONS_SERVICE, CONTENT_IMAGE_RESOLVER_SERVICE, I18N_CONFIG_SERVICE, JOBS_SERVICE, PUBLIC_FILES_SERVICE, registerUserDataService, serviceKey, UI_LAYER_SERVICE, USER_DATA_SERVICE, WEB_MANIFEST_SERVICE } from './services'

function buildTimeOnly(name: string): never {
  throw new Error(`prunelle: ${name}() is build-time only and unavailable inside a compiled binary.`)
}

export async function auditAccessibility(): Promise<never> {
  return buildTimeOnly('auditAccessibility')
}
export function draftAccessibilityStatement(): never {
  return buildTimeOnly('draftAccessibilityStatement')
}
export function formatA11yReport(): never {
  return buildTimeOnly('formatA11yReport')
}
export function rgaaCriteriaForAxeRule(): never {
  return buildTimeOnly('rgaaCriteriaForAxeRule')
}
export function distLocator(): never {
  return buildTimeOnly('distLocator')
}
export function firstLoadUrls(): never {
  return buildTimeOnly('firstLoadUrls')
}
export function measureFirstLoad(): never {
  return buildTimeOnly('measureFirstLoad')
}
export async function brotliSize(): Promise<never> {
  return buildTimeOnly('brotliSize')
}
export function writeKeyTypes(): never {
  return buildTimeOnly('writeKeyTypes')
}
export function minifyCss(): never {
  return buildTimeOnly('minifyCss')
}
