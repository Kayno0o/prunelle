import { defineConfig } from 'prunelle/config'

// Pages that each weigh one feature, kept apart from bench-app so a new probe cannot change how bench-app's own pages are split into chunks.
export default defineConfig({ lang: 'en' })
