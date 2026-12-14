import { readFileSync, writeFileSync } from 'node:fs'

/** Runs client and server builds in parallel on uncached builds with islands by substituting hashed chunk URLs into emitted server files once both finish. */
export async function runParallelIslandBuild<T extends { islandChunks: Map<string, string> }>(
  islandKeys: Iterable<string>,
  clientPass: () => Promise<T>,
  serverPass: (chunks: Map<string, string>) => Promise<string[]>,
): Promise<T> {
  const nonce = Math.random().toString(36).slice(2, 10)
  const placeholders = new Map<string, string>()
  let idx = 0
  for (const key of islandKeys)
    placeholders.set(key, `__PRU_IC_${nonce}_${idx++}__`)
  const [clientRes, serverRes] = await Promise.allSettled([clientPass(), serverPass(placeholders)])
  if (clientRes.status === 'rejected')
    throw clientRes.reason
  if (serverRes.status === 'rejected')
    throw serverRes.reason
  const client = clientRes.value
  const serverOutputs = serverRes.value
  const prefix = `__PRU_IC_${nonce}_`
  for (const outPath of serverOutputs) {
    let text = readFileSync(outPath, 'utf8')
    if (!text.includes(prefix))
      continue
    for (const [key, token] of placeholders) {
      const real = client.islandChunks.get(key)
      if (real !== undefined)
        text = text.replaceAll(token, real)
    }
    writeFileSync(outPath, text)
  }
  return client
}
