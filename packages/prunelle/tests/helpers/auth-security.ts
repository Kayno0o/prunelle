// An app with `auth` on each store the plugin ships (memory, SQLite, and Postgres when PRUNELLE_TEST_POSTGRES_URL is set), for the activity, notice, ban and act-as tests.

import type { AuthMailPayload, AuthOptions, AuthStore } from '../../../plugin-auth/src/index'
import { createAuth, memoryAuthStore } from '../../../plugin-auth/src/index'
import { sqliteAuthStore } from '../../../plugin-auth/src/sqlite'
import { testApp } from '../../src/test/index'
import { postgresAuthStores } from './postgres-auth'

export const PASSWORD = 'strong-password-alice-123'
export const JSON_HEADERS = { accept: 'application/json' }

export const storeKinds: ReadonlyArray<readonly [string, () => AuthStore]> = [
  ['memoryAuthStore', () => memoryAuthStore()],
  ['sqliteAuthStore', () => sqliteAuthStore(':memory:')],
  ...postgresAuthStores(),
]

export async function securityApp(root: string, makeStore: () => AuthStore, options: Partial<AuthOptions> = {}) {
  const mails: AuthMailPayload[] = []
  const auth = createAuth({ store: makeStore(), secret: 'security-471-secret-at-least-32-bytes-long', site: 'http://localhost', requireEmailVerification: false, rateLimit: false, sendMail: (mail) => { mails.push(mail) }, roles: { admin: ['user'] }, ...options })
  const app = await testApp({ root, plugins: [auth] })
  const alice = await auth.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
  const admin = await auth.createUser({ email: 'admin@example.com', password: PASSWORD, emailVerified: true, roles: ['admin'] })
  const signIn = (email: string, agent = 'Agent/1') => app.post('/auth/signin', { email, password: PASSWORD }, { ...JSON_HEADERS, 'user-agent': agent })
  const close = async (): Promise<void> => {
    await app.dispose()
    auth.dispose()
  }
  return { auth, app, mails, alice, admin, signIn, close }
}
