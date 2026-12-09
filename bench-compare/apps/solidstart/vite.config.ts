import { solidStart } from '@solidjs/start/config'
import { nitro } from 'nitro/vite'
import { defineConfig } from 'vite'

// Nitro's `standard` preset: a server entry that exports a web `fetch` handler, for the bench to call in-process.
export default defineConfig({
  plugins: [solidStart(), nitro({ preset: 'standard' })],
})
