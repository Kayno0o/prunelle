// Compile-time runtime shim for `prunelle/server`: omits disk-loading `createServer` so Bun AOT `--trim` sees zero dynamic `import(path)`.

export { action, getActionError } from './action'
export { deriveKey, safeEqual, signPayload, startSecret, verifyPayload } from './app-secret'
export { invalidateCache } from './cache-invalidation'
export { defineEnv, devFromEnv, nodeEnv } from './env'
export { notFound, wantsJson } from './http'
export { getAppContext } from '../plugins/context'
export { createRateLimitStore, rateLimitAddress, rateLimitKey } from './rate-limit'
export { readStringFields } from './request-body'
export { currentRequest, perRequest } from './request-scope'
export { route } from './route-contract'
export { sanitizeMarkdownHtml } from './sanitize-html'
export { DEFAULT_CSP, extendCsp, getClientIp, isHttpsRequest, isLoopbackHost, isTrustedOrigin, safeRedirect, verifyOrigin } from './security'
export { CSRF_FIELD, CSRF_HEADER, createCsrfToken, readCsrfToken, verifyCsrfToken } from './csrf'
export { serveFile } from './serve-file'
export { exportUserDataZip, userDataZipResponse } from './user-data-export'
export { parseStoreSpec } from './shared-store'
export { SHARED_STORE } from './shared-store-key'
export { formatIssuePath, formatSchemaIssues, validateSchema, validateSchemaSync } from './standard-schema'
export { esc, escAttr, escJson, escXml, raw } from '../ssr/index'
export { verifyWebhook } from './webhook'

export async function createServer(): Promise<never> {
  throw new Error('prunelle: createServer() loads built routes from disk and is unavailable inside a compiled binary.')
}
