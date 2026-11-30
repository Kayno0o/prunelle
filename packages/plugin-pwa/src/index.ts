// @prunellejs/pwa — Zero-dependency offline Service Worker, Web Push (VAPID + aes128gcm), and manifest installability check plugin for Prunelle.
// Built strictly on the public PrunellePlugin API. NEVER sets `clientEntry`: a page gains no JS bundle.

import type { FinalizeBuildContext } from 'prunelle/config'
import type {
  PushPayload,
  PushSendOptions,
  PushSendResult,
  PushSubscriptionData,
  Pwa,
  PwaOptions,
  PwaPushOptions,
} from './types'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { definePlugin } from 'prunelle/config'
import { checkPwaManifest } from './check'
import { sendWebPush } from './push'
import {
  buildSwRegistrationScript,
  collectPrecacheAndHash,
  generateServiceWorker,
  normalizeUrlPath,
  resolveOfflinePageForBuild,
} from './sw'
import { generateVapidKeys } from './vapid'

export { checkPwaManifest } from './check'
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
} from './types'

export const DEFAULT_SW_PATH = '/sw.js'
export const DEFAULT_VAPID_PUBLIC_KEY_PATH = '/_pru/pwa/vapid'

const DEFAULT_CLI_SUBJECT = 'mailto:admin@example.com'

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

function emitServiceWorker(
  ctx: FinalizeBuildContext,
  cfg: {
    swPath: string
    pages: readonly string[]
    offlinePageOption: string | false | undefined
    offlineHtml: string | undefined
    strategy: 'network-first' | 'stale-while-revalidate'
    excludePrefixes: readonly string[]
    skipWaiting: boolean
    pushEnabled: boolean
  },
): string {
  const offline = resolveOfflinePageForBuild(ctx, cfg.offlinePageOption, cfg.offlineHtml)
  const { precacheUrls, assetUrls, buildHash } = collectPrecacheAndHash({
    ctx,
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
 * - Registers the worker via a 104-byte constant inline `<script>` hashed into strict CSP, with no JS bundle.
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

  const plugin = definePlugin({
    name: '@prunellejs/pwa',
    after: ['@prunellejs/seo'],
    inlineScripts: [registrationScript],

    build(ctx) {
      ctx.addHead(`<script>${registrationScript}</script>`)
    },

    afterPrerender(ctx) {
      emitServiceWorker(ctx, {
        swPath,
        pages,
        offlinePageOption: options.offlinePage,
        offlineHtml: options.offlineHtml,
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
        const body = buildData?.swCode ?? (existsSync(swPublicAbs) ? readFileSync(swPublicAbs, 'utf8') : undefined)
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
