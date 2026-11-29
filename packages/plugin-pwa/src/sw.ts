// Service Worker code generator, inline registration script builder, and default offline fallback page.

import type { FinalizeBuildContext } from 'prunelle/config'
import type { PwaSwStrategy } from './types'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const DEFAULT_OFFLINE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Offline</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Noto Sans','Helvetica Neue',Arial,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.25rem;line-height:1.6;color:#111;background:#fff}h1{font-size:1.5rem;margin:0 0 .5rem}p{color:#444}a{display:inline-block;margin-top:1rem;padding:.5rem 1rem;border:1px solid currentColor;border-radius:.375rem;color:inherit;text-decoration:none}@media(prefers-color-scheme:dark){body{color:#f3f4f6;background:#111827}p{color:#9ca3af}}</style>
</head>
<body>
<main>
<h1>You are offline</h1>
<p>Check your internet connection and try again.</p>
<a href="">Retry</a>
</main>
</body>
</html>
`

const UNSAFE_PATH_CHARS_RE = /[<>\r\n\0]/
const SKIPPED_ASSET_EXT_RE = /\.(?:br|gz|map)$/i

/** Normalizes a URL pathname to start with `/` and trims trailing slashes (except root `/`). */
export function normalizeUrlPath(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (trimmed === '' || UNSAFE_PATH_CHARS_RE.test(trimmed))
    throw new Error(`prunelle: @prunellejs/pwa invalid ${label} "${raw}"`)
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, '') || '/' : withSlash
}

function safeJsonLiteral(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

/** Builds the tiny constant inline script injected into `<head>` and hashed into strict CSP `script-src`. */
export function buildSwRegistrationScript(swPath: string, scope?: string): string {
  const pathLit = safeJsonLiteral(swPath)
  if (scope !== undefined) {
    const scopeLit = safeJsonLiteral(scope)
    return `if('serviceWorker'in navigator)addEventListener('load',()=>{navigator.serviceWorker.register(${pathLit},{scope:${scopeLit}})})`
  }
  return `if('serviceWorker'in navigator)addEventListener('load',()=>{navigator.serviceWorker.register(${pathLit})})`
}

/** Returns the built-in accessible, zero-JS offline fallback HTML document. */
export function buildDefaultOfflineHtml(): string {
  return DEFAULT_OFFLINE_HTML
}

export interface GenerateServiceWorkerInput {
  readonly swPath: string
  readonly assetPrefix: string
  readonly precacheUrls: readonly string[]
  readonly offlinePage: string | null
  readonly strategy: PwaSwStrategy
  readonly excludePrefixes: readonly string[]
  readonly skipWaiting: boolean
  readonly pushEnabled: boolean
  readonly buildHash: string
}

function buildPushListeners(): string {
  return `
self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try { data = event.data.json(); }
    catch { data = { title: 'Notification', body: event.data.text() }; }
  }
  const title = typeof data.title === 'string' && data.title ? data.title : 'Notification';
  const opts = {
    body: typeof data.body === 'string' ? data.body : '',
    data: { url: typeof data.url === 'string' ? data.url : '/' },
  };
  if (typeof data.icon === 'string') opts.icon = data.icon;
  if (typeof data.badge === 'string') opts.badge = data.badge;
  if (typeof data.tag === 'string') opts.tag = data.tag;
  if (Array.isArray(data.actions)) opts.actions = data.actions;
  if (data.data && typeof data.data === 'object') opts.data = Object.assign({}, data.data, { url: opts.data.url });
  event.waitUntil(self.registration.showNotification(title, opts));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = event.notification.data && typeof event.notification.data.url === 'string' ? event.notification.data.url : '/';
  let targetUrl = self.location.origin + '/';
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') targetUrl = parsed.href;
  } catch {}
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url === targetUrl && 'focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
`
}

/** Generates the standalone Service Worker JavaScript source. */
export function generateServiceWorker(input: GenerateServiceWorkerInput): string {
  const cacheName = `pru-pwa-${input.buildHash}`
  const normalizedAssetPrefix = input.assetPrefix.replace(/\/+$/, '')

  const navigationHandler = input.strategy === 'stale-while-revalidate'
    ? `async function handleNavigate(req) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);
  const networkPromise = fetch(req).then((res) => {
    if (isCacheableHtml(res)) cache.put(req, res.clone());
    return res;
  }).catch(() => undefined);
  if (cached) return cached;
  const fresh = await networkPromise;
  if (fresh) return fresh;
  return offlineFallback(cache);
}`
    : `async function handleNavigate(req) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const res = await fetch(req);
    if (isCacheableHtml(res)) cache.put(req, res.clone());
    return res;
  } catch {
    const cached = await cache.match(req);
    if (cached) return cached;
    return offlineFallback(cache);
  }
}`

  const installWait = input.skipWaiting
    ? `event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).then(() => self.skipWaiting()));`
    : `event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)));`

  return `// Generated by @prunellejs/pwa — do not edit manually.
const CACHE_PREFIX = 'pru-pwa-';
const CACHE_NAME = ${JSON.stringify(cacheName)};
const SW_PATH = ${JSON.stringify(input.swPath)};
const ASSET_PREFIX = ${JSON.stringify(normalizedAssetPrefix)};
const OFFLINE_PAGE = ${JSON.stringify(input.offlinePage)};
const PRECACHE_URLS = ${JSON.stringify(input.precacheUrls)};
const EXCLUDED_PREFIXES = ${JSON.stringify(input.excludePrefixes)};

function isExcludedPath(pathname) {
  if (pathname === SW_PATH) return true;
  for (let i = 0; i < EXCLUDED_PREFIXES.length; i++) {
    const prefix = EXCLUDED_PREFIXES[i];
    if (pathname === prefix || pathname.startsWith(prefix + '/')) return true;
  }
  return false;
}

function isCacheableResponse(res) {
  if (!res || !res.ok) return false;
  if (res.type && res.type !== 'basic' && res.type !== 'default') return false;
  const cc = (res.headers.get('cache-control') || '').toLowerCase();
  return !cc.includes('no-store');
}

function isCacheableHtml(res) {
  if (!isCacheableResponse(res)) return false;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  return ct.includes('text/html');
}

async function offlineFallback(cache) {
  if (OFFLINE_PAGE) {
    const fallback = await cache.match(OFFLINE_PAGE);
    if (fallback) return fallback;
  }
  return new Response('Offline', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

${navigationHandler}

async function handleAsset(req) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);
  if (cached) return cached;
  const res = await fetch(req);
  if (isCacheableResponse(res)) cache.put(req, res.clone());
  return res;
}

self.addEventListener('install', (event) => {
  ${installWait}
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isExcludedPath(url.pathname)) return;
  if (url.pathname.startsWith(ASSET_PREFIX + '/')) {
    event.respondWith(handleAsset(req));
    return;
  }
  if (req.mode === 'navigate') {
    event.respondWith(handleNavigate(req));
  }
});
${input.pushEnabled ? buildPushListeners() : ''}`
}

function routeExistsInBuild(ctx: FinalizeBuildContext, pathname: string): boolean {
  const norm = normalizeUrlPath(pathname, 'offlinePage')
  for (const r of ctx.routes) {
    if (r.path === norm)
      return true
    if (r.prerendered !== undefined && Object.hasOwn(r.prerendered, norm))
      return true
  }
  const publicRel = norm.slice(1)
  return ctx.publicFiles.includes(publicRel)
}

/** Resolves the offline page URL, emitting an offline fallback HTML file via `ctx.emitPublic` when needed. */
export function resolveOfflinePageForBuild(
  ctx: FinalizeBuildContext,
  offlinePageOption: string | false | undefined,
  offlineHtml: string | undefined,
): { url: string | null, emittedContent?: string | undefined } {
  if (offlinePageOption === false)
    return { url: null }

  if (typeof offlinePageOption === 'string') {
    const norm = normalizeUrlPath(offlinePageOption, 'offlinePage')
    if (offlineHtml === undefined && routeExistsInBuild(ctx, norm))
      return { url: norm }
    const rel = norm.endsWith('.html')
      ? norm.slice(1)
      : `${norm.replace(/^\/+|\/+$/g, '') || 'offline'}.html`
    const html = offlineHtml ?? buildDefaultOfflineHtml()
    const emittedUrl = ctx.emitPublic(rel, html)
    return { url: emittedUrl, emittedContent: html }
  }

  const html = offlineHtml ?? buildDefaultOfflineHtml()
  const emittedUrl = ctx.emitPublic('offline.html', html)
  return { url: emittedUrl, emittedContent: html }
}

/** Collects hashed client asset URLs, app-listed pages, and the offline page, and computes a deterministic build content hash. */
export function collectPrecacheAndHash(params: {
  ctx: FinalizeBuildContext
  pages: readonly string[]
  offlinePage: string | null
  offlineEmittedContent?: string | undefined
  strategy: PwaSwStrategy
  excludePrefixes: readonly string[]
  pushEnabled: boolean
  skipWaiting: boolean
}): { precacheUrls: string[], buildHash: string } {
  const { ctx, pages, offlinePage, offlineEmittedContent, strategy, excludePrefixes, pushEnabled, skipWaiting } = params
  const assetPrefix = ctx.assetPrefix.replace(/\/+$/, '')
  const urls = new Set<string>()
  const clientAssets = [...(ctx.assets ?? [])].filter(rel => !SKIPPED_ASSET_EXT_RE.test(rel)).sort()

  for (const rel of clientAssets)
    urls.add(`${assetPrefix}/${rel.replace(/^\/+/, '')}`)
  for (const page of pages)
    urls.add(normalizeUrlPath(page, 'pages entry'))
  if (offlinePage !== null)
    urls.add(offlinePage)

  const precacheUrls = [...urls].sort()
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(JSON.stringify({ precacheUrls, offlinePage, strategy, excludePrefixes, pushEnabled, skipWaiting }))
  if (offlineEmittedContent !== undefined)
    hasher.update(offlineEmittedContent)
  for (const rel of clientAssets) {
    const abs = join(ctx.outDir, 'client', rel)
    if (existsSync(abs))
      hasher.update(readFileSync(abs))
  }
  const buildHash = hasher.digest('hex').slice(0, 12)
  return { precacheUrls, buildHash }
}
