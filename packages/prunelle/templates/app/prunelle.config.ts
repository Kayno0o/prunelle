import { ui } from '@prunellejs/ui/plugin'
import { defineConfig } from 'prunelle/config'
import { auth } from './src/auth'
import { mail } from './src/mail'

export default defineConfig({
  lang: 'en',
  plugins: [
    ui({ grammar: 'editorial' }),
    mail,
    auth,
  ],
})
