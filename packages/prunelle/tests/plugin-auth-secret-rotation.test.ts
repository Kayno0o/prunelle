import { expect, test } from 'bun:test'
import { createAuth, generateTotpCode, memoryAuthStore } from '../../plugin-auth/src/index'
import { decryptSecret, encryptSecret, fromBase64Url, toBase64Url } from '../../plugin-auth/src/crypto'

const OLD = 'old-auth-secret-at-least-32-bytes-long-aaaa'
const NEW = 'new-auth-secret-at-least-32-bytes-long-bbbb'
const PASSWORD = 'strong-password-alice-123'

// The 0.11 format: `v1.<iv>.<ciphertext>`, the key from the secret alone and no additional data.
async function encryptLikeV011(masterSecret: string, plaintext: string): Promise<string> {
  const encoder = new TextEncoder()
  const base = await crypto.subtle.importKey('raw', encoder.encode(masterSecret), 'HKDF', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('prunelle-auth-v1'), info: encoder.encode('totp-secret-aes-256-gcm') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext))
  return `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`
}

test('#535 a seed carries its key id and its user id as additional data, so one user\'s ciphertext does not open as another\'s', async () => {
  const sealed = await encryptSecret(OLD, 'JBSWY3DPEHPK3PXP', 'alice')
  expect(sealed).toMatch(/^v2\.[0-9a-f]{8}\.[\w-]+\.[\w-]+$/)
  expect(await decryptSecret(OLD, sealed, 'alice')).toBe('JBSWY3DPEHPK3PXP')
  await expect(decryptSecret(OLD, sealed, 'bob')).rejects.toThrow()
  // Another secret names itself: the error says which key is missing, instead of a bare decryption failure.
  await expect(decryptSecret(NEW, sealed, 'alice')).rejects.toThrow('prunelle: ')
  expect(await decryptSecret([NEW, OLD], sealed, 'alice')).toBe('JBSWY3DPEHPK3PXP')
  expect(fromBase64Url(sealed.split('.')[2]!)).toHaveLength(12)
})

test('#535 a seed stored by 0.11 still decrypts, under the current secret or a retired one', async () => {
  const legacy = await encryptLikeV011(OLD, 'JBSWY3DPEHPK3PXP')
  expect(await decryptSecret(OLD, legacy, 'alice')).toBe('JBSWY3DPEHPK3PXP')
  expect(await decryptSecret([NEW, OLD], legacy, 'alice')).toBe('JBSWY3DPEHPK3PXP')
})

test('#535 `secret` takes a list, current first: a seed made under the old secret works after the rotation and is re-encrypted under the new one on its first use', async () => {
  const store = memoryAuthStore()
  const before = createAuth({ store, secret: OLD, requireEmailVerification: false, rateLimit: false, totp: true })
  const alice = await before.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
  const { secret: seed } = await before.setupTotp(alice.id)
  const { recoveryCodes } = await before.confirmTotp(alice.id, generateTotpCode(seed))
  const oldSealed = (await store.getTotp!(alice.id))!.encryptedSecret
  before.dispose()

  const rotated = createAuth({ store, secret: [NEW, OLD], requireEmailVerification: false, rateLimit: false, totp: true })
  try {
    // A code is spent once per 30 seconds step, so the next step's is the one a later sign-in sends.
    expect((await rotated.verifyTotp(alice.id, generateTotpCode(seed, Date.now() + 30_000))).valid).toBe(true)
    const resealed = (await store.getTotp!(alice.id))!.encryptedSecret
    expect(resealed).not.toBe(oldSealed)
    expect(await decryptSecret(NEW, resealed, alice.id)).toBe(seed)
    // A recovery code made under the old secret still checks.
    expect(await rotated.verifyTotp(alice.id, recoveryCodes[0]!)).toEqual({ valid: true, method: 'recovery' })
  }
  finally {
    rotated.dispose()
  }
})

test('#535 a seed copied from one user\'s row to another\'s is refused', async () => {
  const store = memoryAuthStore()
  const auth = createAuth({ store, secret: OLD, requireEmailVerification: false, rateLimit: false, totp: true })
  try {
    const alice = await auth.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
    const bob = await auth.createUser({ email: 'bob@example.com', password: PASSWORD, emailVerified: true })
    const { secret: aliceSeed } = await auth.setupTotp(alice.id)
    await auth.confirmTotp(alice.id, generateTotpCode(aliceSeed))
    const { secret: bobSeed } = await auth.setupTotp(bob.id)
    await auth.confirmTotp(bob.id, generateTotpCode(bobSeed))
    const aliceRow = (await store.getTotp!(alice.id))!
    await store.setTotp!({ ...(await store.getTotp!(bob.id))!, encryptedSecret: aliceRow.encryptedSecret })
    await expect(auth.verifyTotp(bob.id, generateTotpCode(aliceSeed, Date.now() + 30_000))).rejects.toThrow()
  }
  finally {
    auth.dispose()
  }
})

test('#535 AUTH_SECRET_PREVIOUS lists the retired secrets, comma separated', async () => {
  const store = memoryAuthStore()
  const before = createAuth({ store, secret: OLD, requireEmailVerification: false, rateLimit: false, totp: true })
  const alice = await before.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
  const { secret: seed } = await before.setupTotp(alice.id)
  await before.confirmTotp(alice.id, generateTotpCode(seed))
  before.dispose()

  const kept = process.env.AUTH_SECRET_PREVIOUS
  process.env.AUTH_SECRET_PREVIOUS = `unused-previous-secret-at-least-32-bytes!!,${OLD}`
  const rotated = createAuth({ store, secret: NEW, requireEmailVerification: false, rateLimit: false, totp: true })
  try {
    expect((await rotated.verifyTotp(alice.id, generateTotpCode(seed, Date.now() + 30_000))).valid).toBe(true)
  }
  finally {
    rotated.dispose()
    if (kept === undefined)
      delete process.env.AUTH_SECRET_PREVIOUS
    else
      process.env.AUTH_SECRET_PREVIOUS = kept
  }
})
