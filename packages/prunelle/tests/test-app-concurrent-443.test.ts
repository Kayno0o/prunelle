// Two testApp()s alive at once each keep their own clock and fetch stubs (#443).

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testApp } from 'prunelle/test'

const HeldDate = Date
const appDir = mkdtempSync(join(tmpdir(), 'pru-concurrent-'))
mkdirSync(join(appDir, 'src/routes'), { recursive: true })
writeFileSync(join(appDir, 'src/routes/now.ts'), `export async function GET() {
  await Bun.sleep(5)
  return new Response(String(Date.now()))
}
`)
writeFileSync(join(appDir, 'src/routes/out.ts'), `export async function GET() {
  await Bun.sleep(5)
  try {
    const res = await fetch('https://api.example.com/who')
    return new Response(await res.text())
  }
  catch (error) {
    return new Response(\`refused: \${(error as Error).message}\`)
  }
}
`)
afterAll(() => rmSync(appDir, { recursive: true, force: true }))

describe('two live testApp()s', () => {
  test('each reads its own clock, and disposing one leaves the other\'s', async () => {
    const a = await testApp({ root: appDir })
    const b = await testApp({ root: appDir })
    try {
      a.clock.set(new Date('2030-01-01T00:00:00Z'))
      b.clock.set(new Date('2040-01-01T00:00:00Z'))
      const [ra, rb] = await Promise.all([a.get('/now'), b.get('/now')])
      expect(await ra.text()).toBe('1893456000000')
      expect(await rb.text()).toBe('2208988800000')
      await a.dispose()
      expect(await (await b.get('/now')).text()).toBe('2208988800000')
      b.clock.advance(1000)
      expect(await (await b.get('/now')).text()).toBe('2208988801000')
    }
    finally {
      await a.dispose()
      await b.dispose()
    }
    expect(Date.now()).toBeLessThan(1_893_456_000_000)
  })

  test('an app that never set its clock reads the real time while another app\'s clock is moved, and can advance from it', async () => {
    const a = await testApp({ root: appDir })
    const b = await testApp({ root: appDir })
    try {
      a.clock.set(new Date('2030-01-01T00:00:00Z'))
      const before = HeldDate.prototype.getTime.call(new HeldDate())
      const seen = Number(await (await b.get('/now')).text())
      expect(seen).toBeGreaterThanOrEqual(before)
      expect(seen).toBeLessThan(1_893_456_000_000)
      b.clock.advance(1000)
      expect(Number(await (await b.get('/now')).text())).toBeGreaterThanOrEqual(before + 1000)
    }
    finally {
      await a.dispose()
      await b.dispose()
    }
  })

  test('a moved clock keeps Date a real constructor, and a Date held from before reads the test clock\'s now()', async () => {
    const held = HeldDate
    const app = await testApp({ root: appDir })
    try {
      app.clock.set(new Date('2030-01-01T00:00:00Z'))
      expect(new Date().constructor === Date).toBe(true)
      expect(Date.prototype.constructor === Date).toBe(true)
      expect(new Date(0).constructor === Date).toBe(true)
      expect(held.now()).toBe(1_893_456_000_000)
    }
    finally {
      await app.dispose()
    }
    expect(new Date().constructor === Date).toBe(true)
    expect(held.now()).toBeLessThan(1_893_456_000_000)
  })

  test('each sees its own stubs only', async () => {
    const a = await testApp({ root: appDir })
    const b = await testApp({ root: appDir })
    try {
      a.stub('https://api.example.com/who', new Response('from a'))
      b.stub('https://api.example.com/who', new Response('from b'))
      const [ra, rb] = await Promise.all([a.get('/out'), b.get('/out')])
      expect(await ra.text()).toBe('from a')
      expect(await rb.text()).toBe('from b')
    }
    finally {
      await a.dispose()
      await b.dispose()
    }
  })

  test('a request one app leaves unstubbed is refused for it and fails only its dispose', async () => {
    const a = await testApp({ root: appDir })
    const b = await testApp({ root: appDir })
    a.stub('https://api.example.com/who', new Response('from a'))
    expect(await (await b.get('/out')).text()).toStartWith('refused: prunelle: testApp: the app sent GET https://api.example.com/who')
    expect(await (await a.get('/out')).text()).toBe('from a')
    await a.dispose()
    await expect(b.dispose()).rejects.toThrow('GET https://api.example.com/who')
  })
})
