import { serviceKey } from 'prunelle/config'

/** The key `@prunellejs/spa` reads: it names the prefixes spa leaves to a full page load. */
export const SPA_SKIP_PATHS_SERVICE = serviceKey<readonly string[]>('prunelle.spa.skipPaths')

/** The OAuth redirects and the one-time links reach the server through a full load, so a token is used once and a redirect is followed by the browser. */
export const spaSkipPaths = (basePath: string): readonly string[] => [`${basePath}/oauth`, `${basePath}/verify-email`, `${basePath}/magic-link/verify`]
