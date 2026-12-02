import { ui } from '@prunellejs/ui/plugin'
import { defineConfig } from 'prunelle/config'
import { auth } from './src/auth'
import { db } from './src/db'
import { mail } from './src/mail'

export default defineConfig({
  lang: 'en',
  // The address the app is served at, for the links of mails sent outside a request, such as the warning before an inactive account is deleted.
  site: process.env.SITE || undefined,
  // The database of every process: accounts, notes and rate limits. A relative path lands under the app's folder, out of dist/.
  store: process.env.DATABASE || 'data/app.db',
  plugins: [
    ui({ grammar: 'editorial' }),
    mail,
    auth,
    db,
  ],
})
