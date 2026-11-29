import { createAuth } from '@prunellejs/auth'
import { sqliteAuthStore } from '@prunellejs/auth/sqlite'
import { mail } from './mail'

// Set AUTH_SECRET (at least 32 bytes) in production — see .env.example.
export const auth = createAuth({
  // A relative path lands under the app's folder, out of dist/.
  store: sqliteAuthStore(process.env.AUTH_DB || 'data/auth.sqlite'),
  secret: process.env.AUTH_SECRET || undefined,
  defaultRedirect: '/dashboard',
  mailer: mail,
})
