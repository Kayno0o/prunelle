// Per-request SSR and browser locale check for multi-locale apps (bundled only when @prunellejs/i18n is active).

const FRENCH_RE = /^fr(?:-|$)/i
const BRIDGE_KEY = Symbol.for('pru.server.context.bridge')

interface LocaleBridge {
  requestLocale?: () => string | undefined
}

export function isFrenchLocale(fallback = ''): boolean {
  if (typeof document !== 'undefined')
    return FRENCH_RE.test(document.documentElement.lang || fallback)
  const bridge = (globalThis as Record<symbol, LocaleBridge | undefined>)[BRIDGE_KEY]
  return FRENCH_RE.test(bridge?.requestLocale?.() ?? fallback)
}
