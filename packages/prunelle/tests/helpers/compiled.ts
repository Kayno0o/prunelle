// Starts a binary from `prunelle build --compile` on a free port, so a test can request it as a deploy would.
export async function startCompiled(binPath: string, cwd: string): Promise<{ url: string, stop: () => Promise<void> }> {
  const proc = Bun.spawn([binPath], {
    cwd,
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stop = async (): Promise<void> => {
    proc.kill()
    await proc.exited
  }
  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let out = ''
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const { value, done } = await reader.read()
    if (done)
      break
    out += decoder.decode(value)
    const match = /http:\/\/\S+/.exec(out)
    if (match) {
      reader.releaseLock()
      return { url: match[0], stop }
    }
  }
  reader.releaseLock()
  await stop()
  throw new Error(`compiled server did not start:\n${await new Response(proc.stderr).text()}`)
}
