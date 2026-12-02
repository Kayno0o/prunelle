import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { testApp } from 'prunelle/test'
import { securityTxt } from '../src/index'

// The app the plugin is mounted on: `testApp` builds it in-process, with no port bound.
const root = join(import.meta.dir, 'fixture')
const DAY_MS = 24 * 60 * 60 * 1000
const daysFromNow = (days: number): string => new Date(Date.now() + days * DAY_MS).toISOString()

function checkWarnings(plugin: ReturnType<typeof securityTxt>): string[] {
  const warnings: string[] = []
  plugin.check?.({ root, routesDir: join(root, 'src/routes'), error: message => warnings.push(`error: ${message}`), warn: message => warnings.push(message) })
  return warnings
}

describe('__APP_NAME__', () => {
  it('serves the contact and the expiry date, written in full as RFC 9116 asks, at /.well-known/security.txt', async () => {
    const day = daysFromNow(30).slice(0, 10)
    await using app = await testApp({ root, plugins: [securityTxt({ contact: 'mailto:security@example.com', expires: day })] })
    const res = await app.get('/.well-known/security.txt')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await res.text()).toBe(`Contact: mailto:security@example.com\nExpires: ${day}T00:00:00.000Z\n`)
  })

  it('refuses a contact that is not a mailto: or https:// URL, and an expiry that is not a date', () => {
    expect(() => securityTxt({ contact: 'security@example.com', expires: '2027-06-30' })).toThrow('is neither a mailto: nor an https:// URL')
    expect(() => securityTxt({ contact: 'https://example.com/report', expires: 'next year' })).toThrow('is not a date')
  })

  it('warns in prunelle check when the expiry is more than a year ahead', () => {
    expect(checkWarnings(securityTxt({ contact: 'mailto:security@example.com', expires: daysFromNow(400) }))).toEqual([expect.stringContaining('is more than a year ahead')])
    expect(checkWarnings(securityTxt({ contact: 'mailto:security@example.com', expires: daysFromNow(300) }))).toEqual([])
  })

  it('stops a production start once the file has expired', async () => {
    const context = { root, site: undefined, consentCategories: [] }
    expect(await securityTxt({ contact: 'mailto:security@example.com', expires: daysFromNow(-1) }).requires?.(context)).toEqual([expect.stringContaining('security.txt expired on')])
    expect(await securityTxt({ contact: 'mailto:security@example.com', expires: daysFromNow(1) }).requires?.(context)).toEqual([])
  })
})
