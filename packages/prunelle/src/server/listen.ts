// The address a server listens on, read the same way by `prunelle start` and by a `--compile` binary: `--port`, `--host`, PORT, HOST, the config's port, and the notice about a loopback-only bind.

export interface ListenFlags {
  port?: string | undefined
  /** `--host` with no address binds every interface, as `prunelle start --host` does. */
  host?: string | undefined
}

export interface ListenSettings {
  port: number
  /** Undefined binds every interface. */
  hostname: string | undefined
  /** What to warn about once listening: a production server on loopback only. */
  notice: string | undefined
}

/** An integer from 0 to 65535, `fallback` when `raw` is unset; throws `prunelle: invalid port ...` otherwise. */
export function parsePort(raw: string | number | undefined, fallback: number): number {
  if (raw === undefined || raw === '')
    return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0 || n > 65535)
    throw new Error(`prunelle: invalid port "${raw}": give an integer between 0 and 65535`)
  return n
}

/** `--port 80`, `--port=80`, `--host`, `--host 10.0.0.2` and `--host=10.0.0.2` out of a binary's arguments; any other argument is left alone. */
export function listenFlags(argv: readonly string[]): ListenFlags {
  const flags: ListenFlags = {}
  for (let i = 0; i < argv.length; i++) {
    const [name, inline] = argv[i]!.split(/=(.*)/s, 2) as [string, string | undefined]
    if (name === '--port')
      flags.port = inline ?? argv[++i]
    else if (name === '--host')
      flags.host = inline ?? (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('-') ? argv[++i] : '0.0.0.0')
  }
  return flags
}

/** The flag, else the environment, else the config's port or `defaultHost`. */
export async function listenSettings(flags: ListenFlags, env: Record<string, string | undefined>, configPort: number | undefined, defaultHost: string | undefined): Promise<ListenSettings> {
  const port = parsePort(flags.port ?? (env.PORT || configPort), 3000)
  const hostname = flags.host ?? (env.HOST || defaultHost)
  const named = flags.host !== undefined || Boolean(env.HOST)
  // Loaded here: the security module is not worth the start of every command.
  const { loopbackBindNotice } = await import('./security')
  return { port, hostname, notice: env.NODE_ENV === 'production' && hostname !== undefined ? loopbackBindNotice(hostname, named) : undefined }
}
