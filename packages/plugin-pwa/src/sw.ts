// Service Worker code generator, inline registration script builder, and default offline fallback page.

import type { FinalizeBuildContext } from 'prunelle/config'
import type { PwaSwStrategy } from './types'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const FRENCH_RE = /^fr(?:[-_]|$)/i

const OFFLINE_COPY = {
  en: {
    lang: 'en',
    title: 'Offline',
    heading: 'You are offline',
    body: 'Check your internet connection and try again.',
    retry: 'Retry',
  },
  fr: {
    lang: 'fr',
    title: 'Hors ligne',
    heading: 'Vous êtes hors ligne',
    body: 'Vérifiez votre connexion Internet et réessayez.',
    retry: 'Réessayer',
  },
} as const

const UNSAFE_PATH_CHARS_RE = /[<>\r\n\0]/
const SKIPPED_ASSET_EXT_RE = /\.(?:br|gz|map)$/i
const HTML_EXT_RE = /\.html?$/i
// Characters a file name can hold that a URL would read as syntax, escaped before the URL parser writes the rest as a request path carries it.
const URL_DELIMITER_RE = /[%#?\\]/g
const MAX_PUBLIC_FILE_BYTES = 2 * 1024 * 1024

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

/** Builds the tiny constant inline script injected into `<head>` and hashed into strict CSP `script-src`. Under the default CSP's Trusted Types the worker's URL goes through the `prunelle` policy, which returns that one path whatever it is given; a browser without them, or a CSP leaving the policy out, gets the plain string. */
export function buildSwRegistrationScript(swPath: string, scope?: string): string {
  const pathLit = safeJsonLiteral(swPath)
  const options = scope === undefined ? '' : `,{scope:${safeJsonLiteral(scope)}}`
  return `if('serviceWorker'in navigator)addEventListener('load',()=>{let u=${pathLit};try{u=trustedTypes.createPolicy('prunelle',{createScriptURL:()=>${pathLit}}).createScriptURL(u)}catch{}navigator.serviceWorker.register(u${options})})`
}

/** Returns the built-in accessible, CSP-safe, zero-JS offline fallback HTML document. */
export function buildDefaultOfflineHtml(lang?: string): string {
  const copy = lang !== undefined && FRENCH_RE.test(lang.trim()) ? OFFLINE_COPY.fr : OFFLINE_COPY.en
  return `<!doctype html>
<html lang="${copy.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${copy.title}</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Noto Sans','Helvetica Neue',Arial,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.25rem;line-height:1.6">
<main>
<h1 style="font-size:1.5rem;margin:0 0 .5rem">${copy.heading}</h1>
<p>${copy.body}</p>
<a href="" style="display:inline-block;margin-top:1rem;padding:.5rem 1rem;border:1px solid currentColor;border-radius:.375rem;color:inherit;text-decoration:none">${copy.retry}</a>
</main>
</body>
</html>
`
}

export interface GenerateServiceWorkerInput {
  readonly swPath: string
  readonly assetPrefix: string
  readonly precacheUrls: readonly string[]
  /** Built client assets, the only URLs served cache-first: their names change with their content. */
  readonly assetUrls: readonly string[]
  /** Files of `public/`: kept the first time they are fetched, not at install, since there can be many and large. */
  readonly publicUrls?: readonly string[]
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
    if (parsed.origin === self.location.origin) targetUrl = parsed.href;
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

function buildNavigationHandler(strategy: PwaSwStrategy): string {
  return strategy === 'stale-while-revalidate'
    ? `async function handleNavigate(req, event) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);
  const networkPromise = fetch(req).then(async (res) => {
    if (isCacheableHtml(res)) await cache.put(req, res.clone());
    return res;
  }).catch(() => undefined);
  event.waitUntil(networkPromise);
  if (cached) return cached;
  const fresh = await networkPromise;
  if (fresh) return fresh;
  return offlineFallback(cache);
}`
    : `async function handleNavigate(req, event) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const res = await fetch(req);
    if (isCacheableHtml(res)) event.waitUntil(cache.put(req, res.clone()));
    return res;
  } catch {
    const cached = await cache.match(req);
    if (cached) return cached;
    return offlineFallback(cache);
  }
}`
}

const NETWORK_FIRST_HANDLERS = `// The server writes env.js at start, so a kept copy would hide a changed value: the network answers, the install's copy serves offline.
async function handleEnv(req, event) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const res = await fetch(req);
    if (isCacheableResponse(res)) event.waitUntil(cache.put(req, res.clone()));
    return res;
  } catch (err) {
    const kept = await cache.match(req);
    if (kept) return kept;
    throw err;
  }
}

// A built file this build does not list belongs to an older one: a tab still on it gets the kept cache when the network no longer has the file.
async function handleStaleBuildAsset(req) {
  try {
    const res = await fetch(req);
    if (res.ok) return res;
    return (await caches.match(req)) || res;
  } catch (err) {
    const old = await caches.match(req);
    if (old) return old;
    throw err;
  }
}`

/** Generates the standalone Service Worker JavaScript source. */
export function generateServiceWorker(input: GenerateServiceWorkerInput): string {
  const cacheName = `pru-pwa-${input.buildHash}`
  const normalizedAssetPrefix = input.assetPrefix.replace(/\/+$/, '')
  const navigationHandler = buildNavigationHandler(input.strategy)

  const installWait = input.skipWaiting
    ? `event.waitUntil(precache().then(() => self.skipWaiting()));`
    : `event.waitUntil(precache());`

  return `// Generated by @prunellejs/pwa — do not edit manually.
const CACHE_PREFIX = 'pru-pwa-';
const CACHE_NAME = ${JSON.stringify(cacheName)};
const SW_PATH = ${JSON.stringify(input.swPath)};
const ASSET_PREFIX = ${JSON.stringify(normalizedAssetPrefix)};
const OFFLINE_PAGE = ${JSON.stringify(input.offlinePage)};
const PRECACHE_URLS = ${JSON.stringify(input.precacheUrls)};
const ASSET_URLS = new Set(${JSON.stringify(input.assetUrls)});
const PUBLIC_URLS = new Set(${JSON.stringify(input.publicUrls ?? [])});
const ENV_URL = ASSET_PREFIX + '/env.js';
const MAX_PUBLIC_BYTES = ${MAX_PUBLIC_FILE_BYTES};
const KEEP_PREVIOUS = ${input.skipWaiting ? 'true' : 'false'};
const STAMP_URL = '/__pru-pwa-installed';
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
  if (res.status !== 200) return false;
  if (res.type && res.type !== 'basic' && res.type !== 'default') return false;
  // A private response (a page that read the session or a cookie) belongs to one person: never keep it on the device.
  const cc = (res.headers.get('cache-control') || '').toLowerCase();
  return !cc.includes('no-store') && !cc.includes('private');
}

// A public/ file is kept only with a declared length under the cap, so a download or a stream cannot fill the device.
function hasKeepableSize(res) {
  const length = Number(res.headers.get('content-length'));
  return res.headers.has('content-length') && length <= MAX_PUBLIC_BYTES;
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

async function handleAsset(req, event) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);
  if (cached) return cached;
  // A tab open on the previous build still asks for its chunks, which the new deploy may no longer serve: its kept cache answers.
  let res;
  try {
    res = await fetch(req);
  } catch (err) {
    const old = await caches.match(req);
    if (old) return old;
    throw err;
  }
  if (isCacheableResponse(res) && (ASSET_URLS.has(new URL(req.url).pathname) || hasKeepableSize(res))) event.waitUntil(cache.put(req, res.clone()));
  else if (!res.ok) {
    const old = await caches.match(req);
    if (old) return old;
  }
  return res;
}

${NETWORK_FIRST_HANDLERS}

// Each URL is fetched on its own, so one page that fails or answers privately leaves the rest of the cache intact.
// The shell (built assets and the offline page) is different: a worker that took over without it would break the pages it serves, so one missing fails the install and the previous worker stays.
async function precache() {
  const cache = await caches.open(CACHE_NAME);
  const missing = [];
  await Promise.all(PRECACHE_URLS.map(async (url) => {
    let res;
    try {
      res = await fetch(url, { credentials: 'omit' });
    } catch {}
    if (res && res.ok) {
      if (isCacheableResponse(res)) await cache.put(url, res);
    } else if (url === OFFLINE_PAGE || ASSET_URLS.has(url)) {
      missing.push(url);
    }
  }));
  if (missing.length > 0) throw new Error('prunelle: @prunellejs/pwa could not precache ' + missing.join(', '));
  await cache.put(STAMP_URL, new Response(String(Date.now())));
}

// With skipWaiting this worker takes over tabs that run the previous build, so the newest older cache stays for them; without it the new worker waits for those tabs to close and every older cache goes.
async function purgeOldCaches() {
  const olds = (await caches.keys()).filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME);
  let keep;
  if (KEEP_PREVIOUS) {
    let newest = -1;
    for (const name of olds) {
      const stamp = await (await caches.open(name)).match(STAMP_URL);
      const at = stamp ? Number(await stamp.text()) || 0 : 0;
      if (at > newest) { newest = at; keep = name; }
    }
  }
  await Promise.all(olds.filter((k) => k !== keep).map((k) => caches.delete(k)));
}

self.addEventListener('install', (event) => {
  ${installWait}
});

self.addEventListener('activate', (event) => {
  event.waitUntil(purgeOldCaches().then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isExcludedPath(url.pathname)) return;
  if (url.pathname === ENV_URL) {
    event.respondWith(handleEnv(req, event));
    return;
  }
  if (ASSET_URLS.has(url.pathname) || PUBLIC_URLS.has(url.pathname)) {
    event.respondWith(handleAsset(req, event));
    return;
  }
  if (ASSET_PREFIX && url.pathname.startsWith(ASSET_PREFIX + '/')) {
    event.respondWith(handleStaleBuildAsset(req));
    return;
  }
  if (req.mode === 'navigate') {
    event.respondWith(handleNavigate(req, event));
  }
});
${input.pushEnabled ? buildPushListeners() : ''}`
}

// Route patterns use `:param`, `:param?` and `*rest` segments; param matchers are not run, so a pattern only proves the URL can match.
function patternMatches(pattern: readonly string[], segments: readonly string[]): boolean {
  const [head, ...rest] = pattern
  if (head === undefined)
    return segments.length === 0
  if (head.startsWith('*'))
    return true
  if (head.startsWith(':') && head.endsWith('?') && patternMatches(rest, segments))
    return true
  if (segments.length === 0)
    return false
  return (head.startsWith(':') || head === segments[0]) && patternMatches(rest, segments.slice(1))
}

const pathSegments = (path: string): string[] => path.split('/').filter(seg => seg !== '')

function routeExistsInBuild(ctx: FinalizeBuildContext, pathname: string, matchPatterns = false): boolean {
  const norm = normalizeUrlPath(pathname, 'offlinePage')
  const segments = pathSegments(norm)
  for (const r of ctx.routes) {
    if (r.path === norm || (matchPatterns && patternMatches(pathSegments(r.path), segments)))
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
  lang?: string,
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
    const html = offlineHtml ?? buildDefaultOfflineHtml(lang)
    const emittedUrl = ctx.emitPublic(rel, html)
    return { url: emittedUrl, emittedContent: html }
  }

  const html = offlineHtml ?? buildDefaultOfflineHtml(lang)
  const emittedUrl = ctx.emitPublic('offline.html', html)
  return { url: emittedUrl, emittedContent: html }
}

function collectDirFiles(dir: string, prefix = ''): string[] {
  if (!existsSync(dir))
    return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory())
      out.push(...collectDirFiles(join(dir, entry.name), rel))
    else if (entry.isFile() && !SKIPPED_ASSET_EXT_RE.test(entry.name))
      out.push(rel)
  }
  return out.sort()
}

function hashFileIfExists(hasher: Bun.CryptoHasher, label: string, absPath: string): void {
  if (!existsSync(absPath))
    return
  hasher.update(`${label}\0`)
  hasher.update(readFileSync(absPath))
  hasher.update('\0')
}

function hashBuildContent(
  hasher: Bun.CryptoHasher,
  ctx: FinalizeBuildContext,
  clientAssets: readonly string[],
  swRel: string | undefined,
): void {
  for (const rel of clientAssets)
    hashFileIfExists(hasher, `client:${rel}`, join(ctx.outDir, 'client', rel))

  const prerenderBaseDir = ctx.prerenderDir ?? ctx.outDir
  const prerendered: Array<[string, string]> = []
  for (const route of ctx.routes) {
    if (route.prerendered !== undefined) {
      for (const [url, relHtml] of Object.entries(route.prerendered))
        prerendered.push([url, relHtml])
    }
  }
  prerendered.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
  for (const [url, relHtml] of prerendered)
    hashFileIfExists(hasher, `prerendered:${url}:${relHtml}`, join(prerenderBaseDir, relHtml))

  const serverDir = join(ctx.outDir, 'server')
  for (const rel of collectDirFiles(serverDir))
    hashFileIfExists(hasher, `server:${rel}`, join(serverDir, rel))

  const publicFiles = [...ctx.publicFiles]
    .filter(rel => !SKIPPED_ASSET_EXT_RE.test(rel) && rel !== swRel)
    .sort()
  for (const rel of publicFiles)
    hashFileIfExists(hasher, `public:${rel}`, join(ctx.outDir, 'public', rel))
}

/** Collects hashed client asset URLs, app-listed pages, and the offline page, and computes a deterministic build content hash. */
export function collectPrecacheAndHash(params: {
  ctx: FinalizeBuildContext
  swPath?: string | undefined
  pages: readonly string[]
  offlinePage: string | null
  offlineEmittedContent?: string | undefined
  strategy: PwaSwStrategy
  excludePrefixes: readonly string[]
  pushEnabled: boolean
  skipWaiting: boolean
}): { precacheUrls: string[], assetUrls: string[], publicUrls: string[], buildHash: string } {
  const { ctx, swPath, pages, offlinePage, offlineEmittedContent, strategy, excludePrefixes, pushEnabled, skipWaiting } = params
  const assetPrefix = ctx.assetPrefix.replace(/\/+$/, '')
  const clientAssets = [...(ctx.assets ?? [])].filter(rel => !SKIPPED_ASSET_EXT_RE.test(rel)).sort()
  const assetUrls = clientAssets.map(rel => `${assetPrefix}/${rel.replace(/^\/+/, '')}`)
  const urls = new Set<string>(assetUrls)
  const publicUrls = [...ctx.publicFiles]
    .filter(rel => !SKIPPED_ASSET_EXT_RE.test(rel) && !HTML_EXT_RE.test(rel) && rel !== swPath?.slice(1))
    .sort()
    .map(rel => new URL(`/${rel.replace(/^\/+/, '').replace(URL_DELIMITER_RE, encodeURIComponent)}`, 'http://localhost').pathname)

  for (const page of pages) {
    const norm = normalizeUrlPath(page, 'pages entry')
    if (!routeExistsInBuild(ctx, norm, true))
      throw new Error(`prunelle: @prunellejs/pwa pages entry "${page}" matches no route or public file of the build: remove it from pwa({ pages }) or fix its path.`)
    urls.add(norm)
  }
  if (offlinePage !== null)
    urls.add(offlinePage)

  const precacheUrls = [...urls].sort()
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(JSON.stringify({ precacheUrls, offlinePage, strategy, excludePrefixes, pushEnabled, skipWaiting }))
  if (offlineEmittedContent !== undefined)
    hasher.update(offlineEmittedContent)
  hashBuildContent(hasher, ctx, clientAssets, swPath?.slice(1))
  const buildHash = hasher.digest('hex').slice(0, 12)
  return { precacheUrls, assetUrls, publicUrls, buildHash }
}
