// Per-request SSR and browser locale check for multi-locale apps (bundled only when @prunellejs/i18n is active).

const FRENCH_RE = /^fr(?:-|$)/i

interface LocaleBridge {
  requestLocale?: () => string | undefined
}

export function isFrenchLocale(fallback = ''): boolean {
  if (typeof document !== 'undefined')
    return FRENCH_RE.test(document.documentElement.lang || fallback)
  const bridge = (globalThis as { __pruServerContextBridge?: LocaleBridge }).__pruServerContextBridge
  return FRENCH_RE.test(bridge?.requestLocale?.() ?? fallback)
}
