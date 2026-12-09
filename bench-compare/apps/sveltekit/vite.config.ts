import adapter from '@sveltejs/adapter-node'
import { sveltekit } from '@sveltejs/kit/vite'
import { defineConfig } from 'vite'

// The adapter writes to `dist`, where the bench's clean build and size count look for every app's output; the shared data lives outside the app.
export default defineConfig({
  plugins: [sveltekit({ adapter: adapter({ out: 'dist' }) })],
  server: { fs: { allow: ['../..'] } },
})
