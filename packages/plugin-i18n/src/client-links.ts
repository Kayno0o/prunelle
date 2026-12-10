// Links an island renders in the browser never pass through the server's `transformHtml`, so a small script prefixes them as they appear.

import { escAttr } from 'prunelle/server'

/** The inline script for an app's locales: on a page whose URL starts with a locale, it prefixes the internal links and forms present or inserted later, by the same rules `localizeHtmlLinks` applies to server HTML. An already-prefixed value is left alone, so its own change does not loop. */
export function clientLinkScript(locales: readonly string[], nonHtmlExt: RegExp): string {
  return `((L,X)=>{const p=document.currentScript.dataset.p;const fix=(el,attr)=>{const l=location.pathname.split('/')[1];const h=el.getAttribute(attr);if(!L.includes(l)||!h||h[0]!=='/'||h[1]==='/'||el.hasAttribute('data-no-localize'))return;const path=h.split(/[?#]/)[0];if(path===p||path.startsWith(p+'/')||/^\\/(_i18n|api|auth)(\\/|$)/.test(path)||X.test(path)||L.includes(path.split('/')[1]))return;el.setAttribute(attr,path==='/'?'/'+l+h.slice(1):'/'+l+h)};const one=el=>{const a=el.localName==='a'?'href':el.localName==='form'?'action':'';if(a)fix(el,a)};const scan=n=>{if(n.nodeType!==1)return;one(n);for(const e of n.querySelectorAll('a[href],form[action]'))one(e)};scan(document.documentElement);new MutationObserver(ms=>{for(const m of ms){if(m.type==='attributes')one(m.target);else for(const n of m.addedNodes)scan(n)}}).observe(document,{childList:true,subtree:true,attributes:true,attributeFilter:['href','action']})})(${JSON.stringify(locales)},new RegExp(${JSON.stringify(nonHtmlExt.source)},'i'))`
}

/** Adds the script, with the app's asset prefix, to a whole page that has an island. */
export function withClientLinks(html: string, script: string, assetPrefix: string): string {
  if (!html.includes('<pru-island'))
    return html
  const end = html.lastIndexOf('</body>')
  if (end === -1)
    return html
  return `${html.slice(0, end)}<script data-p="${escAttr(assetPrefix)}">${script}</script>${html.slice(end)}`
}
