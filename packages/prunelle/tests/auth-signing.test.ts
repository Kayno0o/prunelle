import { describe, expect, test } from 'bun:test'
import { verifyPayload } from 'prunelle/server'
import { hashPassword, signJson, verifyJson, verifyPassword } from '../../plugin-auth/src/crypto'
import { createAppContext, runWithAppContext } from '../src/plugins/context'

const SECRET = 'auth-signing-secret-at-least-32-bytes-long!'

describe('auth signs its cookies through prunelle/server signPayload (#318)', () => {
  test('a cookie is a signPayload value under the auth secret, bound to its purpose', () => {
    const token = signJson(SECRET, '2fa', { userId: 'u1' })
    const encoded = verifyPayload('auth-2fa', token, SECRET)
    expect(encoded).toBeDefined()
    expect(JSON.parse(Buffer.from(encoded!, 'base64url').toString('utf8'))).toEqual({ userId: 'u1' })
    expect(verifyJson(SECRET, '2fa', token)).toEqual({ userId: 'u1' })
    expect(verifyJson(SECRET, 'oauth', token)).toBeUndefined()
    expect(verifyJson('another-secret-at-least-32-bytes-long!!!!', '2fa', token)).toBeUndefined()
    expect(verifyPayload('auth-2fa', token)).toBeUndefined()
  })

  test('a token whose payload is not JSON verifies as nothing', () => {
    const token = signJson(SECRET, 'webauthn', 'x')
    const tampered = `${token.slice(0, token.indexOf('.'))}.bm90IGpzb24`
    expect(verifyJson(SECRET, 'webauthn', tampered)).toBeUndefined()
  })
})

describe('auth password hashing cost by environment', () => {
  test('uses light Argon2id under NODE_ENV=test and full production parameters otherwise', async () => {
    const testHash = await hashPassword('hunter2')
    expect(testHash).toContain('$argon2id$')
    expect(testHash).toContain('m=1024,t=1,')

    const prodCtx = createAppContext({ root: '/tmp', outDir: '/tmp/dist', publicDir: '/tmp/dist/public', assetPrefix: '/_pru', dev: false, nodeEnv: 'production' })
    const prodHash = await runWithAppContext(prodCtx, () => hashPassword('hunter2'))
    expect(prodHash).toContain('$argon2id$')
    expect(prodHash).toContain('m=19456,t=2,')

    const prev = process.env.NODE_ENV
    delete process.env.NODE_ENV
    try {
      const unsetHash = await hashPassword('hunter2')
      expect(unsetHash).toContain('m=19456,t=2,')
    }
    finally {
      if (prev !== undefined)
        process.env.NODE_ENV = prev
    }

    expect(await verifyPassword('hunter2', testHash)).toBe(true)
    expect(await verifyPassword('hunter2', prodHash)).toBe(true)
    expect(await verifyPassword('wrong', prodHash)).toBe(false)
    expect(await verifyPassword('wrong', undefined)).toBe(false)
  })
})
