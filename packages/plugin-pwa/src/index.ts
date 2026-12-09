// @prunellejs/pwa — Zero-dependency offline Service Worker, Web Push (VAPID + aes128gcm), and manifest installability check plugin for Prunelle.
// Built strictly on the public PrunellePlugin API. NEVER sets `clientEntry`: a page gains no JS bundle.

import type { BuildPluginContext, FinalizeBuildContext, WebManifestInfo } from 'prunelle/config'
import type {
  PushPayload,
  PushSendOptions,
  PushSendResult,
  PushSubscriptionData,
  Pwa,
  PwaOptions,
  PwaPushOptions,
  WebManifestConfig,
} from './types'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { definePlugin, I18N_CONFIG_SERVICE, WEB_MANIFEST_SERVICE } from 'prunelle/config'
import { escAttr } from 'prunelle/server'
import { checkPwaManifest, checkPwaPrecacheRoutes } from './check'
import { sendWebPush } from './push'
import {
  buildSwRegistrationScript,
  collectPrecacheAndHash,
  generateServiceWorker,
  normalizeUrlPath,
  resolveOfflinePageForBuild,
} from './sw'
import { generateVapidKeys } from './vapid'

export { checkPwaManifest, hasInstallableIcons } from './check'
export { decryptWebPushPayload, encryptWebPushPayload, sendWebPush, validatePushEndpoint } from './push'
export type { EncryptWebPushOptions } from './push'
export { buildDefaultOfflineHtml, buildSwRegistrationScript, generateServiceWorker } from './sw'
export type { GenerateServiceWorkerInput } from './sw'
export { base64UrlDecode, base64UrlEncode, createVapidAuthorizationHeader, generateVapidKeys } from './vapid'
export type { ResolvedVapidConfig, VapidHeaderResult } from './vapid'
export type {
  FetchLike,
  PushNotificationAction,
  PushPayload,
  PushSendOptions,
  PushSendResult,
  PushSubscriptionData,
  PushSubscriptionKeys,
  PushUrgency,
  Pwa,
  PwaOptions,
  PwaPushOptions,
  PwaSwStrategy,
  VapidConfig,
  VapidKeyPair,
  WebManifestConfig,
} from './types'

export const DEFAULT_SW_PATH = '/sw.js'
export const DEFAULT_VAPID_PUBLIC_KEY_PATH = '/_pru/pwa/vapid'

const DEFAULT_CLI_SUBJECT = 'mailto:admin@example.com'

// `prunelle dev` builds no worker, but the page still registers one: this stub answers it and drops the caches an earlier build left on this origin, so dev pages are never served stale.
const DEV_SW = `// @prunellejs/pwa dev stub: caches nothing.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('pru-pwa-')).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
`

interface PwaBuildData {
  swCode?: string | undefined
  swPath?: string | undefined
}

function parseSubjectArg(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--subject' && args[i + 1] !== undefined)
      return args[i + 1]!
    if (arg.startsWith('--subject='))
      return arg.slice('--subject='.length)
  }
  return DEFAULT_CLI_SUBJECT
}

async function runVapidCliCommand(args: string[]): Promise<void> {
  const keys = await generateVapidKeys()
  const subject = parseSubjectArg(args)
  if (args.includes('--json')) {
    console.log(JSON.stringify({ publicKey: keys.publicKey, privateKey: keys.privateKey, subject }, null, 2))
    return
  }
  console.log(`VAPID_PUBLIC_KEY=${keys.publicKey}`)
  console.log(`VAPID_PRIVATE_KEY=${keys.privateKey}`)
  console.log(`VAPID_SUBJECT=${subject}`)
}

function normalizePushOptions(push: PwaOptions['push']): {
  enabled: boolean
  config: PwaPushOptions
  publicKeyPath: string | false
} {
  if (push === false)
    return { enabled: false, config: {}, publicKeyPath: false }
  const config: PwaPushOptions = typeof push === 'object' ? push : {}
  const publicKeyPath = config.publicKeyPath === false
    ? false
    : normalizeUrlPath(config.publicKeyPath ?? DEFAULT_VAPID_PUBLIC_KEY_PATH, 'push.publicKeyPath')
  return { enabled: true, config, publicKeyPath }
}

function buildExcludedPrefixes(extra: readonly string[] | undefined, publicKeyPath: string | false): string[] {
  const set = new Set<string>(['/auth', '/_pru/pwa'])
  if (publicKeyPath !== false)
    set.add(publicKeyPath)
  if (extra !== undefined) {
    for (const prefix of extra)
      set.add(normalizeUrlPath(prefix, 'exclude prefix'))
  }
  return [...set].sort()
}

function buildPwaManifestInfo(manifest: WebManifestConfig): WebManifestInfo {
  const name = manifest.name ?? ''
  return {
    name,
    shortName: manifest.shortName ?? name,
    startUrl: manifest.startUrl ?? '/',
    display: manifest.display ?? 'standalone',
    ...(manifest.icons !== undefined ? { icons: manifest.icons } : {}),
    source: '@prunellejs/pwa',
  }
}

function manifestConflictFix(source: string | undefined): string {
  return source === '@prunellejs/seo'
    ? 'remove `manifest` from either `seo()` or `pwa()`'
    : `remove \`manifest\` from either ${source ?? 'the other plugin'} or \`pwa()\``
}

function emitPwaManifest(ctx: BuildPluginContext, manifest: WebManifestConfig): void {
  const existing = ctx.inject(WEB_MANIFEST_SERVICE)
  if (existing !== undefined) {
    const provider = existing.source ?? 'another plugin'
    throw new Error(`prunelle: @prunellejs/pwa cannot emit manifest.webmanifest because ${provider} already configured one: ${manifestConflictFix(existing.source)}.`)
  }
  const info = buildPwaManifestInfo(manifest)
  const payload: Record<string, unknown> = {
    name: info.name,
    short_name: info.shortName,
    description: manifest.description,
    start_url: info.startUrl,
    display: info.display,
    theme_color: manifest.themeColor,
    background_color: manifest.backgroundColor,
  }
  if (info.icons !== undefined && info.icons.length > 0)
    payload.icons = info.icons
  const href = ctx.emitPublic('manifest.webmanifest', JSON.stringify(payload, null, 2))
  ctx.addHead(`<link rel="manifest" href="${escAttr(href)}">`)
  if (manifest.themeColor)
    ctx.addHead(`<meta name="theme-color" content="${escAttr(manifest.themeColor)}">`)
  ctx.provide(WEB_MANIFEST_SERVICE, info)
}

function emitServiceWorker(
  ctx: FinalizeBuildContext,
  cfg: {
    swPath: string
    pages: readonly string[]
    offlinePageOption: string | false | undefined
    offlineHtml: string | undefined
    lang: string | undefined
    strategy: 'network-first' | 'stale-while-revalidate'
    excludePrefixes: readonly string[]
    skipWaiting: boolean
    pushEnabled: boolean
  },
): string {
  const offline = resolveOfflinePageForBuild(ctx, cfg.offlinePageOption, cfg.offlineHtml, cfg.lang)
  const { precacheUrls, assetUrls, publicUrls, buildHash } = collectPrecacheAndHash({
    ctx,
    swPath: cfg.swPath,
    pages: cfg.pages,
    offlinePage: offline.url,
    offlineEmittedContent: offline.emittedContent,
    strategy: cfg.strategy,
    excludePrefixes: cfg.excludePrefixes,
    pushEnabled: cfg.pushEnabled,
    skipWaiting: cfg.skipWaiting,
  })
  const swCode = generateServiceWorker({
    swPath: cfg.swPath,
    assetPrefix: ctx.assetPrefix,
    precacheUrls,
    assetUrls,
    publicUrls,
    offlinePage: offline.url,
    strategy: cfg.strategy,
    excludePrefixes: cfg.excludePrefixes,
    skipWaiting: cfg.skipWaiting,
    pushEnabled: cfg.pushEnabled,
    buildHash,
  })
  ctx.emitPublic(cfg.swPath.slice(1), swCode)
  ctx.setData({ swPath: cfg.swPath, swCode })
  return swCode
}

/**
 * Progressive Web App plugin for Prunelle:
 *
 * - Generates a versioned offline Service Worker in `afterPrerender` precaching hashed assets, listed pages, and an offline fallback.
 * - Registers the worker via a 213-byte constant inline `<script>` hashed into strict CSP, with no JS bundle.
 * - Optionally emits `/manifest.webmanifest` directly via `pwa({ manifest })` without requiring `@prunellejs/seo`.
 * - Implements zero-dependency RFC 8292 VAPID + RFC 8291 `aes128gcm` Web Push delivery via `pwa.push()`.
 * - Audits Web App Manifest installability during `prunelle check`.
 * - Provides `prunelle pwa-vapid` CLI command to generate VAPID keys.
 */
export function pwa(options: PwaOptions = {}): Pwa {
  const swPath = normalizeUrlPath(options.swPath ?? DEFAULT_SW_PATH, 'swPath')
  const scope = options.scope !== undefined ? normalizeUrlPath(options.scope, 'scope') : undefined
  const strategy = options.strategy ?? 'network-first'
  if (strategy !== 'network-first' && strategy !== 'stale-while-revalidate')
    throw new Error(`prunelle: @prunellejs/pwa invalid strategy "${String(strategy)}" (expected "network-first" or "stale-while-revalidate")`)

  const skipWaiting = options.skipWaiting ?? true
  const pages = (options.pages ?? []).map(p => normalizeUrlPath(p, 'pages entry'))
  const push = normalizePushOptions(options.push)
  const excludePrefixes = buildExcludedPrefixes(options.exclude, push.publicKeyPath)
  const registrationScript = buildSwRegistrationScript(swPath, scope)
  const swRel = swPath.slice(1)
  let buildLang: string | undefined

  const plugin = definePlugin({
    name: '@prunellejs/pwa',
    after: ['@prunellejs/seo', '@prunellejs/i18n'],
    inlineScripts: [registrationScript],

    bunPlugins: ({ lang }) => {
      buildLang = lang
      return []
    },

    build(ctx) {
      ctx.addHead(`<script>${registrationScript}</script>`)
      if (options.manifest !== undefined)
        emitPwaManifest(ctx, options.manifest)
    },

    afterPrerender(ctx) {
      const lang = buildLang ?? ctx.inject(I18N_CONFIG_SERVICE)?.defaultLocale
      emitServiceWorker(ctx, {
        swPath,
        pages,
        offlinePageOption: options.offlinePage,
        offlineHtml: options.offlineHtml,
        lang,
        strategy,
        excludePrefixes,
        skipWaiting,
        pushEnabled: push.enabled,
      })
    },

    server(api) {
      if (api.config?.prerender === true)
        return

      const buildData = api.getBuildData<PwaBuildData>()
      const swPublicAbs = join(api.outDir, 'public', swRel)

      // Explicit plugin route takes precedence over `public/` so `sw.js` always ships with `Cache-Control: no-cache`.
      api.route('GET', swPath, () => {
        const body = buildData?.swCode ?? (existsSync(swPublicAbs) ? readFileSync(swPublicAbs, 'utf8') : api.dev ? DEV_SW : undefined)
        if (body === undefined)
          return new Response('Service worker not built', { status: 404, headers: { 'cache-control': 'no-store' } })
        const headers: Record<string, string> = {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-cache',
        }
        if (scope !== undefined)
          headers['service-worker-allowed'] = scope
        return new Response(body, { status: 200, headers })
      })

      if (push.enabled && push.publicKeyPath !== false) {
        api.route('GET', push.publicKeyPath, () => {
          const publicKey = (push.config.publicKey ?? process.env.VAPID_PUBLIC_KEY ?? '').trim()
          if (publicKey === '') {
            return new Response(JSON.stringify({ error: 'VAPID public key is not configured' }), {
              status: 404,
              headers: {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
              },
            })
          }
          return new Response(JSON.stringify({ publicKey }), {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-cache',
            },
          })
        })
      }
    },

    check(ctx) {
      checkPwaPrecacheRoutes(ctx, pages, options.offlinePage)
      if (options.manifest !== undefined) {
        const existing = ctx.inject?.(WEB_MANIFEST_SERVICE)
        if (existing !== undefined) {
          const provider = existing.source ?? 'another plugin'
          ctx.error(`prunelle.config.ts:1:1: error: [pwa/manifest-conflict] Web App Manifest is configured in both ${provider} and @prunellejs/pwa: ${manifestConflictFix(existing.source)}.`)
          return
        }
        const info = buildPwaManifestInfo(options.manifest)
        ctx.provide?.(WEB_MANIFEST_SERVICE, info)
        checkPwaManifest(ctx, info)
        return
      }
      checkPwaManifest(ctx)
    },

    commands: {
      'pwa-vapid': async (args) => {
        await runVapidCliCommand(args)
      },
    },
  })

  return {
    ...plugin,
    swPath,
    publicKeyPath: push.publicKeyPath,
    push(
      subscription: PushSubscriptionData,
      payload: PushPayload | string,
      callOptions?: PushSendOptions,
    ): Promise<PushSendResult> {
      return sendWebPush(subscription, payload, push.config, callOptions)
    },
  }
}
