import { expect, test } from 'bun:test'
import { sha256Bytes } from '../../plugin-auth/src/crypto'
import { createAuth } from '../../plugin-auth/src/index'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const { minimalApp } = useTempFixtures('prunelle-auth-limiter-keys-')

const PASSWORD = 'strong-password-alice-123'

test('#535 logins that name no account cannot evict the wrong-password count of a real one', async () => {
  const auth = createAuth({ secret: 'limiter-keys-535-secret-at-least-32-bytes!', requireEmailVerification: false, rateLimit: { max: 1_000_000 } })
  const app = await testApp({ root: minimalApp(), plugins: [auth] })
  try {
    await auth.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
    const signIn = async (login: string) => (await app.post('/auth/signin', { login, password: 'not-the-password-at-all' })).status
    for (let i = 0; i < 9; i++)
      expect(await signIn('alice@example.com')).toBe(401)
    // More distinct addresses than a limiter keeps keys for (10 000).
    for (let i = 0; i < 10_050; i++)
      await signIn(`nobody-${i}@example.com`)
    expect(await signIn('alice@example.com')).toBe(401)
    expect(await signIn('alice@example.com')).toBe(429)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
}, 60_000)

test('#535 a login that names no account counts like one that does, so the answers do not tell them apart', async () => {
  const auth = createAuth({ secret: 'limiter-keys-535-secret-at-least-32-bytes!', requireEmailVerification: false, rateLimit: { max: 1_000_000 } })
  const app = await testApp({ root: minimalApp(), plugins: [auth] })
  try {
    await auth.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
    const statuses = async (login: string) => {
      const out: number[] = []
      for (let i = 0; i < 12; i++)
        out.push((await app.post('/auth/signin', { login, password: 'not-the-password-at-all' })).status)
      return out
    }
    expect(await statuses('nobody@example.com')).toEqual(await statuses('alice@example.com'))
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
}, 60_000)

test('#535 made-up addresses that share a bucket with a target by its plain hash cannot lock it, so a locked answer does not tell it from a real account', async () => {
  const auth = createAuth({ secret: 'limiter-keys-535-secret-at-least-32-bytes!', requireEmailVerification: false, rateLimit: { max: 1_000_000 } })
  const app = await testApp({ root: minimalApp(), plugins: [auth] })
  try {
    await auth.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
    const plainBucket = (login: string) => {
      const [high = 0, low = 0] = sha256Bytes(login)
      return (high * 256 + low) % 1024
    }
    const target = plainBucket('ghost@example.com')
    const colliding: string[] = []
    for (let i = 0; colliding.length < 12; i++) {
      if (plainBucket(`pre-${i}@example.com`) === target)
        colliding.push(`pre-${i}@example.com`)
    }
    const signIn = async (login: string) => (await app.post('/auth/signin', { login, password: 'not-the-password-at-all' })).status
    for (const login of colliding)
      await signIn(login)
    expect(await signIn('ghost@example.com')).toBe(await signIn('alice@example.com'))
    expect(await signIn('ghost@example.com')).toBe(401)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
}, 60_000)

test('#535 with several processes and no shared store, the server says the limits count per process', async () => {
  const auth = createAuth({ secret: 'limiter-keys-535-secret-at-least-32-bytes!', requireEmailVerification: false })
  const app = await testApp({ root: minimalApp(), plugins: [auth] })
  try {
    expect(app.app.perProcessState?.()).toEqual([expect.stringContaining('rate limits')])
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})
