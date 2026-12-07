// Dev-only surfaces (the mail outbox, open-editor) must not reach production or another site.

import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDevHostCheck } from '../src/dev/host-check'
import { handleOpenEditorRequest } from '../src/dev/open-editor'
import { devServer } from '../src/dev/index'
import { injectReloadStream } from '../src/dev/reload'
import { devSupervisor } from '../src/dev/supervisor'
import { createServerFromEmbedded, devFromEnv } from '../src/server/index'

const emptyApp = { manifest: { runtimeScript: undefined, styles: [], routes: [], actions: [], islands: {}, assets: [], publicFiles: [] }, modules: {}, assets: {} }

const savedEnv = { PRUNELLE_DEV: process.env.PRUNELLE_DEV, NODE_ENV: process.env.NODE_ENV }
afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined)
      delete process.env[key]
    else
      process.env[key] = value
  }
})

describe('#415 the dev reload injector never splits an emoji at its hold-back', () => {
  it('keeps every character whole whatever the chunk size', async () => {
    const html = `<html><body><p>${'\u{1F600}'.repeat(12)}yyyy${'\u{1F4A9}'.repeat(7)}</p></body></html>`
    for (const size of [1, 2, 3, 5, 7, 11]) {
      const bytes = new TextEncoder().encode(html)
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < bytes.length; at += size)
            controller.enqueue(bytes.slice(at, at + size))
          controller.close()
        },
      })
      const out = await new Response(injectReloadStream(body, '<script>r()</script>')).text()
      expect(out).toBe(html.replace('</body>', '<script>r()</script></body>'))
    }
  })
})

describe('PRUNELLE_DEV', () => {
  it('asks for dev mode outside production', () => {
    process.env.NODE_ENV = 'development'
    process.env.PRUNELLE_DEV = '1'
    expect(devFromEnv()).toBe(true)
    process.env.PRUNELLE_DEV = '0'
    expect(devFromEnv()).toBe(false)
  })

  it('is refused with NODE_ENV=production, by the helper and by the server', async () => {
    process.env.NODE_ENV = 'production'
    process.env.PRUNELLE_DEV = '1'
    expect(() => devFromEnv()).toThrow('prunelle: PRUNELLE_DEV=1 is set with NODE_ENV=production')
    await expect(createServerFromEmbedded(emptyApp)).rejects.toThrow('prunelle: PRUNELLE_DEV=1 is set with NODE_ENV=production')
  })

  it('is not read when the caller says whether it runs in dev', async () => {
    process.env.NODE_ENV = 'production'
    process.env.PRUNELLE_DEV = '1'
    // The same env that makes the previous test refuse to start is ignored once the caller passes dev: false.
    const started = createServerFromEmbedded({ ...emptyApp, dev: false })
    await expect(started).resolves.toHaveProperty('handle')
    await (await started).dispose?.()
  })
})

describe('the dev server Host check', () => {
  const tempDirs: string[] = []
  afterAll(() => {
    for (const d of tempDirs)
      rmSync(d, { recursive: true, force: true })
  })
  const appDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-dev-host-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>home</h1> }\n')
    writeFileSync(join(dir, 'prunelle.config.ts'), 'export default { site: \'https://dev.example.com\', trustedOrigins: [\'https://tunnel.example.net:8443\'] }\n')
    return dir
  }
  const statusFor = async (url: string, host: string, path = '/'): Promise<number> => (await fetch(`${url}${path}`, { headers: { host } })).status

  it('answers loopback names, IP addresses and the site and trustedOrigins hosts, and refuses any other Host with 421', async () => {
    const dev = await devServer({ root: appDir(), port: 0 })
    try {
      const port = new URL(dev.url).port
      expect(await statusFor(dev.url, `localhost:${port}`)).toBe(200)
      expect(await statusFor(dev.url, `127.0.0.1:${port}`)).toBe(200)
      expect(await statusFor(dev.url, `[::1]:${port}`)).toBe(200)
      expect(await statusFor(dev.url, `app.localhost:${port}`)).toBe(200)
      expect(await statusFor(dev.url, `192.168.1.20:${port}`)).toBe(200)
      expect(await statusFor(dev.url, 'dev.example.com')).toBe(200)
      expect(await statusFor(dev.url, 'tunnel.example.net:8443')).toBe(200)
      const refused = await fetch(`${dev.url}/`, { headers: { host: `rebind.example:${port}` } })
      expect(refused.status).toBe(421)
      expect(await refused.text()).toStartWith('prunelle dev: refused Host "rebind.example"')
      expect(await statusFor(dev.url, `localhost.rebind.example:${port}`)).toBe(421)
      expect(await statusFor(dev.url, `rebind.example:${port}`, '/_pru/dev-events')).toBe(421)
      expect(await statusFor(dev.url, `rebind.example:${port}`, '/_pru/open-editor?src=/etc/passwd')).toBe(421)
    }
    finally {
      await dev.stop()
    }
  })

  it('answers the name given to --host and any IPv6 address, but not every name when bound to all interfaces', () => {
    const request = (host: string) => new Request('http://localhost/', { headers: { host } })
    expect(createDevHostCheck('mybox.lan', [])(request('mybox.lan:3000'))).toBeUndefined()
    expect(createDevHostCheck('::', [])(request('[fd00::5]:3000'))).toBeUndefined()
    expect(createDevHostCheck('0.0.0.0', [])(request('mybox.lan:3000'))?.status).toBe(421)
    expect(createDevHostCheck(undefined, [undefined, 'not a url'])(request('mybox.lan:3000'))?.status).toBe(421)
    expect(createDevHostCheck(undefined, [])(request(''))?.status).toBe(421)
    // #208: reject userinfo, paths, queries, fragments, backslashes and whitespace in Host
    for (const bad of ['evil.example@localhost', 'user:pass@127.0.0.1:3000', 'localhost/evil', 'localhost?a=1', 'localhost#x', 'localhost\\evil', 'local host', 'localhost\tevil']) {
      expect(createDevHostCheck(undefined, [])(request(bad))?.status).toBe(421)
    }
  })

  it('#415 takes a host with a trailing dot for the same host', () => {
    const request = (host: string) => new Request('http://localhost/', { headers: { host } })
    const check = createDevHostCheck(undefined, ['https://app.example.com'])
    for (const host of ['localhost.', 'localhost.:3000', 'app.example.com.', 'app.example.com'])
      expect(check(request(host))).toBeUndefined()
    expect(check(request('evil.example.'))?.status).toBe(421)
  })

  it('applies the same check in the supervisor prunelle dev runs', async () => {
    const dev = await devSupervisor({ root: appDir(), port: 0, allowedOrigins: ['https://dev.example.com'] })
    try {
      const port = new URL(dev.url).port
      expect(await statusFor(dev.url, `localhost:${port}`)).toBe(200)
      expect(await statusFor(dev.url, 'dev.example.com')).toBe(200)
      expect(await statusFor(dev.url, `rebind.example:${port}`)).toBe(421)
      expect(await statusFor(dev.url, `rebind.example:${port}`, '/_pru/dev-events')).toBe(421)
    }
    finally {
      await dev.stop()
    }
  })
})

describe('open-editor', () => {
  const root = mkdtempSync(join(tmpdir(), 'prunelle-open-editor-site-'))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/a.tsx'), 'export default () => <p />\n')
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  const open = async (init: { headers: Record<string, string>, body: string, query?: string }): Promise<{ status: number, spawned: string[][] }> => {
    const spawned: string[][] = []
    const request = new Request(`http://localhost:3000/_pru/open-editor${init.query ?? ''}`, { method: 'POST', headers: init.headers, body: init.body })
    const res = await handleOpenEditorRequest(request, root, { env: { PRUNELLE_EDITOR: 'code' }, spawn: cmd => spawned.push(cmd) })
    return { status: res.status, spawned }
  }
  const json = { 'content-type': 'application/json' }
  const body = JSON.stringify({ src: 'src/a.tsx:1:1' })

  it('opens the editor for the page\'s own JSON request', async () => {
    expect((await open({ headers: { ...json, 'origin': 'http://localhost:3000', 'sec-fetch-site': 'same-origin' }, body })).spawned).toHaveLength(1)
  })

  it('refuses another site, a form body and the query string, without opening anything', async () => {
    expect(await open({ headers: { ...json, origin: 'https://evil.example' }, body })).toEqual({ status: 403, spawned: [] })
    expect(await open({ headers: { ...json, 'sec-fetch-site': 'cross-site' }, body })).toEqual({ status: 403, spawned: [] })
    expect(await open({ headers: { 'content-type': 'text/plain', 'origin': 'http://localhost:3000' }, body })).toEqual({ status: 415, spawned: [] })
    expect(await open({ query: '?src=src/a.tsx:1:1', headers: json, body: '{}' })).toEqual({ status: 400, spawned: [] })
  })

  it('honors trustedOrigins, trustProxy, case-insensitive content-type, and restricts to loopback clients (#208)', async () => {
    const req = (headers: Record<string, string>, url = 'http://localhost:3000/_pru/open-editor') =>
      new Request(url, { method: 'POST', headers, body })

    // Case-insensitive Content-Type
    const spawnedCase: string[][] = []
    const caseRes = await handleOpenEditorRequest(
      req({ 'content-type': 'Application/JSON; charset=utf-8', 'origin': 'http://localhost:3000' }),
      root,
      { env: { PRUNELLE_EDITOR: 'code' }, spawn: cmd => spawnedCase.push(cmd), remoteIp: '127.0.0.1' },
    )
    expect(caseRes.status).toBe(200)
    expect(spawnedCase).toHaveLength(1)

    // Tunnel Origin in trustedOrigins
    const spawnedTunnel: string[][] = []
    const tunnelRes = await handleOpenEditorRequest(
      req({ 'content-type': 'application/json', 'origin': 'https://tunnel.example.net' }),
      root,
      { env: { PRUNELLE_EDITOR: 'code' }, spawn: cmd => spawnedTunnel.push(cmd), trustedOrigins: ['https://tunnel.example.net'], remoteIp: '::ffff:127.0.0.1' },
    )
    expect(tunnelRes.status).toBe(200)
    expect(spawnedTunnel).toHaveLength(1)

    // Behind TLS proxy with trustProxy
    const spawnedProxy: string[][] = []
    const proxyRes = await handleOpenEditorRequest(
      req({ 'content-type': 'application/json', 'origin': 'https://dev.example.com', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'dev.example.com' }),
      root,
      { env: { PRUNELLE_EDITOR: 'code' }, spawn: cmd => spawnedProxy.push(cmd), trustProxy: true, remoteIp: '::1' },
    )
    expect(proxyRes.status).toBe(200)
    expect(spawnedProxy).toHaveLength(1)

    // Non-browser LAN caller (no Origin / Sec-Fetch-Site) is blocked by loopback check
    const spawnedLan: string[][] = []
    const lanRes = await handleOpenEditorRequest(
      req({ 'content-type': 'application/json' }, 'http://192.168.1.20:3000/_pru/open-editor'),
      root,
      { env: { PRUNELLE_EDITOR: 'code' }, spawn: cmd => spawnedLan.push(cmd), remoteIp: '192.168.1.50' },
    )
    expect(lanRes.status).toBe(403)
    expect(spawnedLan).toHaveLength(0)

    // End-to-end via devServer: trustedOrigins tunnel passes /_pru/open-editor
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-dev-208-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>home</h1> }\n')
      writeFileSync(join(dir, 'prunelle.config.ts'), 'export default { trustedOrigins: [\'https://tunnel.example.net\'] }\n')
      const dev = await devServer({ root: dir, port: 0 })
      const prevEditor = process.env.PRUNELLE_EDITOR
      // An editor that exits at once: the developer's own one would open, detached, on every run.
      process.env.PRUNELLE_EDITOR = 'true'
      try {
        const res = await fetch(`${dev.url}/_pru/open-editor`, {
          method: 'POST',
          headers: { 'content-type': 'Application/JSON', 'origin': 'https://tunnel.example.net' },
          body: JSON.stringify({ src: 'src/routes/index.tsx:1:1' }),
        })
        expect(res.status).toBe(200)
      }
      finally {
        if (prevEditor === undefined)
          delete process.env.PRUNELLE_EDITOR
        else
          process.env.PRUNELLE_EDITOR = prevEditor
        await dev.stop()
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('api.devExposed', () => {
  const tempDirs: string[] = []
  afterAll(() => {
    for (const d of tempDirs)
      rmSync(d, { recursive: true, force: true })
  })
  const exposedUnder = async (hostname: string | undefined): Promise<unknown> => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-dev-exposed-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>home</h1> }\n')
    writeFileSync(join(dir, 'prunelle.config.ts'), 'export default { plugins: [{ name: \'probe\', server(api) { api.route(\'GET\', \'/__exposed\', () => Response.json(api.devExposed)) } }] }\n')
    const unix = join(dir, 'dev.sock')
    const dev = await devServer({ root: dir, unix, hostname })
    try {
      return await (await fetch('http://localhost/__exposed', { unix })).json()
    }
    finally {
      await dev.stop()
    }
  }

  it('tells plugins whether prunelle dev binds an address other machines reach', async () => {
    expect(await exposedUnder('0.0.0.0')).toBe(true)
    expect(await exposedUnder('192.168.1.20')).toBe(true)
    expect(await exposedUnder('127.0.0.1')).toBe(false)
    expect(await exposedUnder('::1')).toBe(false)
    expect(await exposedUnder('[::1]')).toBe(false)
    expect(await exposedUnder(undefined)).toBe(false)
  })
})
