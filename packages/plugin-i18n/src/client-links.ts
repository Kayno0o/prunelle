// Links an island renders in the browser never pass through the server's `transformHtml`, so a small script localises them as they are used.

import { escAttr } from 'prunelle/server'

/** The inline script for an app's locales: on a page whose URL starts with a locale, it prefixes the internal link or form the visitor is about to follow, by the same rules `localizeHtmlLinks` applies to server HTML. */
export function clientLinkScript(locales: readonly string[], nonHtmlExt: RegExp): string {
  return `((L,X)=>{const p=document.currentScript.dataset.p;const fix=(el,attr)=>{const l=location.pathname.split('/')[1];const h=el&&el.getAttribute(attr);if(!L.includes(l)||!h||h[0]!=='/'||h[1]==='/'||el.hasAttribute('data-no-localize'))return;const path=h.split(/[?#]/)[0];if(path===p||path.startsWith(p+'/')||/^\\/(_i18n|api|auth)(\\/|$)/.test(path)||X.test(path)||L.includes(path.split('/')[1]))return;el.setAttribute(attr,path==='/'?'/'+l+h.slice(1):'/'+l+h)};for(const t of['click','auxclick'])addEventListener(t,e=>fix(e.target.closest&&e.target.closest('a[href]'),'href'),true);addEventListener('submit',e=>fix(e.target,'action'),true)})(${JSON.stringify(locales)},new RegExp(${JSON.stringify(nonHtmlExt.source)},'i'))`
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
