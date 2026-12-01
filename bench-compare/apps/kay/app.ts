import { pages } from 'kay/server'

// kay resolves `kay/client` and the rest of its runtime from the working directory, so the app runs from its own folder, where `kay` is installed.
process.chdir(import.meta.dir)

export async function createApp() {
  return pages({ root: import.meta.dir, config: { minify: true } })
}
