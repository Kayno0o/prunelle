// The address a server listens on, read the same way by `prunelle start` and by a `--compile` binary: `--port`, `--host`, PORT, HOST, the config's port, and the notice about a loopback-only bind.

import { loopbackBindNotice } from './security'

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
  return { port, hostname, notice: env.NODE_ENV === 'production' && hostname !== undefined ? loopbackBindNotice(hostname, named) : undefined }
}

/** Minimal HTTP/1.1 GET probe over `Bun.connect` so `--compile --trim` can strip `fetch`, `s3` and `http3` when the app never calls `fetch`. */
export function probeHealth(hostname: string, port: number, path: string, timeoutMs = 5_000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    let head = ''
    const done = (ok: boolean, socket?: { end(): void }): void => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      socket?.end()
      resolve(ok)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    const hostHeader = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]:${port}` : `${hostname}:${port}`
    void Bun.connect({
      hostname,
      port,
      socket: {
        open(socket) {
          socket.write(`GET ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`)
        },
        data(socket, chunk) {
          head += Buffer.from(chunk).toString('latin1')
          const lineEnd = head.indexOf('\r\n')
          if (lineEnd !== -1) {
            const status = Number(head.slice(0, lineEnd).split(' ')[1])
            done(status >= 200 && status < 300, socket)
          }
          else if (head.length > 1024) {
            done(false, socket)
          }
        },
        error() { done(false) },
        close() { done(false) },
        connectError() { done(false) },
      },
    }).catch(() => done(false))
  })
}
