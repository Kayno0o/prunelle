// Dev-only surfaces (the CMS write routes, the mail outbox, open-editor) must not reach production or another site.

import { afterEach, describe, expect, it } from 'bun:test'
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
    const app = await createServerFromEmbedded({ ...emptyApp, dev: false })
    await app.dispose?.()
  })
})
