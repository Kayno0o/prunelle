import { describe, expect, test } from 'bun:test'
import { verifyPayload } from 'prunelle/server'
import { signJson, verifyJson } from '../../plugin-auth/src/crypto'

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
