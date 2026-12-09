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

/** At most one entry per metric in a beacon. */
const MAX_VITALS_PER_BEACON = VALID_VITAL_NAMES.size

/**
 * A standalone, zero-dependency browser script (<1.5 KB) that observes LCP, CLS, INP, FCP and TTFB via `PerformanceObserver`
 * and sends them to `endpoint` in one beacon when the page hides, by `navigator.sendBeacon` or else `fetch(..., { keepalive: true })`.
 * A `sampleRate` under 1 measures only that share of page views.
 */
export function buildWebVitalsScript(endpoint: string = DEFAULT_VITALS_ENDPOINT, sampleRate = 1): string {
  const ep = JSON.stringify(endpoint)
  return `(()=>{if(typeof PerformanceObserver>"t"${sampleRate < 1 ? `||Math.random()>=${sampleRate}` : ''})return;`
    + `let e=${ep},j="application/json",s={},q=[],l=-1,D=0,c=0,w=0,a=0,b=0,u,k,m={},R=performance,h=addEventListener,r=location.pathname,`
    + `p=(n,v,g,P)=>{!s[n]&&v>=0&&(s[n]=1,q.push({name:n,value:+v.toFixed(3),rating:v<=g?"good":v<=P?"needs-improvement":"poor",path:r}))},`
    + `o=(y,f,x)=>{try{let z=new PerformanceObserver(g=>g.getEntries().map(f));return z.observe({type:y,buffered:!0,...x}),z}catch{}},`
    + `O=o("largest-contentful-paint",i=>D||(l=i.startTime)),`
    + `L=()=>{D||(D=1,O?.takeRecords?.()?.map(i=>l=i.startTime),O?.disconnect?.())},`
    + `f=()=>{L();p("LCP",l,2500,4e3);c&&p("CLS",c,.1,.25);let v=Object.values(m).sort((x,y)=>y-x),n=v.length;n&&(k=R.interactionCount,k=(k>n?k:n)/50|0,p("INP",v[k<n?k:n-1],200,500));`
    + `if(q.length){let d=JSON.stringify(q);q=[];try{if(navigator.sendBeacon?.(e,new Blob([d],{type:j})))return}catch{}`
    + `fetch(e,{method:"POST",headers:{"content-type":j},body:d,keepalive:!0}).catch(o)}};`
    + `p("TTFB",R.getEntriesByType?.("navigation")[0]?.responseStart,800,1800);`
    + `o("paint",i=>i.name=="first-contentful-paint"&&p("FCP",i.startTime,1800,3e3));`
    + `["keydown","pointerdown"].map(y=>h(y,L,{once:!0,capture:!0}));`
    + `o("layout-shift",i=>!i.hadRecentInput&&(u=i.startTime,w=w&&u-b<1e3&&u-a<=5e3?w+i.value:(a=u,i.value),b=u,w>c&&(c=w)));`
    + `o("event",i=>(k=i.interactionId)>0&&!(m[k]>=i.duration)&&(m[k]=i.duration),{durationThreshold:0});`
    + `h("visibilitychange",()=>document.visibilityState=="hidden"&&f());h("pagehide",f)})();\n`
}

function fallbackPathFromReferer(request: Request): string {
  const referer = request.headers.get('referer')
  if (referer !== null && URL.canParse(referer))
    return new URL(referer).pathname
  return '/'
}

/** The valid metrics of a beacon: one metric object, or an array of at most one per metric; `undefined` when none is valid or the array is longer. */
export function parseWebVitalPayloads(raw: unknown, request: Request): WebVitalMetric[] | undefined {
  if (!Array.isArray(raw)) {
    const one = parseWebVitalPayload(raw, request)
    return one === undefined ? undefined : [one]
  }
  if (raw.length > MAX_VITALS_PER_BEACON)
    return undefined
  const seen = new Set<WebVitalName>()
  const vitals: WebVitalMetric[] = []
  for (const entry of raw) {
    const parsed = parseWebVitalPayload(entry, request)
    if (parsed !== undefined && !seen.has(parsed.name)) {
      seen.add(parsed.name)
      vitals.push(parsed)
    }
  }
  return vitals.length === 0 ? undefined : vitals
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
  const path = rawPath.startsWith('/') && !rawPath.startsWith('//')
    ? (rawPath.split(/[?#]/, 1)[0] ?? '/').slice(0, 512)
    : fallbackPathFromReferer(request)
  const id = typeof obj.id === 'string' && obj.id.trim() !== '' ? obj.id.trim().slice(0, 64) : undefined
  return {
    name,
    value: obj.value,
    rating,
    path,
    ...(id !== undefined ? { id } : {}),
  }
}
