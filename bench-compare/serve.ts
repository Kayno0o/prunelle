import { appFromArgs, loadApp } from './apps'
import { compressFor } from './compress'

// Serves an app on a free port and prints it, for the browser runs: through its own server when it has one, else behind the harness's compression.
const app = await loadApp(appFromArgs())
const server = app.serve === undefined
  ? Bun.serve({ port: 0, fetch: async request => compressFor(request, await app.handle(request)) })
  : app.serve(0)

console.log(`ready ${server.port}`)
