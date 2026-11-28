// Optional first-party Web Vitals collector (<1.5 KB standalone browser script + server payload validation).

import type { WebVitalMetric, WebVitalName, WebVitalRating } from './types'

export const DEFAULT_VITALS_ENDPOINT = '/_pru/analytics/vitals'

const VALID_VITAL_NAMES = new Set<WebVitalName>(['LCP', 'CLS', 'INP', 'FCP', 'TTFB'])
const VALID_RATINGS = new Set<WebVitalRating>(['good', 'needs-improvement', 'poor'])

const THRESHOLDS: Record<WebVitalName, readonly [number, number]> = {
  LCP: [2500, 4000],
  CLS: [0.1, 0.25],
  INP: [200, 500],
  FCP: [1800, 3000],
  TTFB: [800, 1800],
}

/** Computes the Core Web Vitals rating for a metric name and numeric value. */
export function rateWebVital(name: WebVitalName, value: number): WebVitalRating {
  const [good, poor] = THRESHOLDS[name]
  if (value <= good)
    return 'good'
  if (value <= poor)
    return 'needs-improvement'
  return 'poor'
}

/**
 * Generates a standalone, zero-dependency browser script (<1.5 KB) that observes
 * LCP, CLS, INP, FCP, and TTFB via `PerformanceObserver` and reports them to `endpoint`
 * using `navigator.sendBeacon` with a `fetch(..., { keepalive: true })` fallback.
 */
export function buildWebVitalsScript(endpoint: string = DEFAULT_VITALS_ENDPOINT): string {
  const ep = JSON.stringify(endpoint)
  return `(function(){if(typeof PerformanceObserver==="undefined")return;`
    + `var e=${ep},s={},t={LCP:[2500,4000],CLS:[.1,.25],INP:[200,500],FCP:[1800,3000],TTFB:[800,1800]},l=-1,c=0,n=-1;`
    + `function p(k,v){if(s[k]||!(v>=0))return;s[k]=1;`
    + `var r=t[k],d=JSON.stringify({name:k,value:Math.round(v*1e3)/1e3,rating:v<=r[0]?"good":v<=r[1]?"needs-improvement":"poor",path:location.pathname});`
    + `if(navigator.sendBeacon){try{if(navigator.sendBeacon(e,new Blob([d],{type:"application/json"})))return}catch(_){}}`
    + `fetch(e,{method:"POST",headers:{"content-type":"application/json"},body:d,keepalive:!0,credentials:"same-origin"}).catch(function(){})}`
    + `function o(y,f,x){try{new PerformanceObserver(function(g){f(g.getEntries())}).observe(Object.assign({type:y,buffered:!0},x))}catch(_){}}`
    + `try{var a=performance.getEntriesByType("navigation")[0];if(a&&a.responseStart>=0)p("TTFB",a.responseStart)}catch(_){}`
    + `o("paint",function(g){g.forEach(function(i){if(i.name==="first-contentful-paint")p("FCP",i.startTime)})});`
    + `o("largest-contentful-paint",function(g){var i=g[g.length-1];if(i)l=i.startTime});`
    + `o("layout-shift",function(g){g.forEach(function(i){if(!i.hadRecentInput)c+=i.value})});`
    + `o("event",function(g){g.forEach(function(i){if(i.interactionId&&i.duration>n)n=i.duration})},{durationThreshold:40});`
    + `function f(){p("LCP",l);p("CLS",c);p("INP",n)}`
    + `addEventListener("visibilitychange",function(){if(document.visibilityState==="hidden")f()});`
    + `addEventListener("pagehide",f)})();\n`
}

function fallbackPathFromReferer(request: Request): string {
  const referer = request.headers.get('referer')
  if (referer !== null && URL.canParse(referer))
    return new URL(referer).pathname
  return '/'
}

/** Parses and validates a Web Vital JSON beacon payload. */
export function parseWebVitalPayload(raw: unknown, request: Request): WebVitalMetric | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.name !== 'string' || !VALID_VITAL_NAMES.has(obj.name as WebVitalName))
    return undefined
  const name = obj.name as WebVitalName
  if (typeof obj.value !== 'number' || !Number.isFinite(obj.value) || obj.value < 0)
    return undefined
  const rating: WebVitalRating = typeof obj.rating === 'string' && VALID_RATINGS.has(obj.rating as WebVitalRating)
    ? (obj.rating as WebVitalRating)
    : rateWebVital(name, obj.value)
  const rawPath = typeof obj.path === 'string' ? obj.path.trim() : ''
  const path = rawPath.startsWith('/') ? rawPath.slice(0, 512) : fallbackPathFromReferer(request)
  const id = typeof obj.id === 'string' && obj.id.trim() !== '' ? obj.id.trim().slice(0, 64) : undefined
  return {
    name,
    value: obj.value,
    rating,
    path,
    ...(id !== undefined ? { id } : {}),
  }
}
