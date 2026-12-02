import { createAuth } from '@prunellejs/auth'
import { sqliteAuthStore } from '@prunellejs/auth/sqlite'
import { mail } from './mail'

// Set AUTH_SECRET (at least 32 bytes) in production — see .env.example.
export const auth = createAuth({
  // The `store` of prunelle.config.ts, opened here too so a test or a script reaches the accounts.
  store: sqliteAuthStore(process.env.DATABASE || 'data/app.db'),
  secret: process.env.AUTH_SECRET || undefined,
  defaultRedirect: '/dashboard',
  mailer: mail,
  // An account nobody signs in to for 2 years is deleted, its owner mailed 30 days before.
  inactivity: true,
})
