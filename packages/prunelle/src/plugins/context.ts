// Per-build / per-server scoped runtime context (AsyncLocalStorage-backed, zero mutable process globals).

import type { ServiceKey, UserDataService } from './services'
import { AsyncLocalStorage } from 'node:async_hooks'
import { SERVICE_READER_KEY } from '../use-service'
import { mergeUserDataServices, USER_DATA_SERVICE } from './services'

export interface AppRuntimeContext {
  readonly root: string
  readonly outDir: string
  readonly publicDir: string
  readonly assetPrefix: string
  readonly site?: string | undefined
  readonly dev: boolean
  readonly nodeEnv?: string | undefined
  provide<T>(key: ServiceKey<T>, value: T): void
  inject<T>(key: ServiceKey<T>): T | undefined
  /**
   * A service the build's `build()` hook provided, from the build context itself, or from the server the prerender runs, whose bundle has its own context.
   * Undefined outside a build: a server started after it, or one started by hand, sees none.
   */
  injectBuild<T>(key: ServiceKey<T>): T | undefined
  registerPublicFile(relPath: string): void
}

export interface CreateAppContextOptions {
  root: string
  outDir: string
  publicDir: string
  assetPrefix: string
  site?: string | undefined
  dev: boolean
  nodeEnv?: string | undefined
  onRegisterPublicFile?: ((relPath: string) => void) | undefined
}

const APP_STORAGE_KEY = Symbol.for('pru.app.storage')
const appStorage: AsyncLocalStorage<AppRuntimeContext> = (
  (globalThis as Record<symbol, AsyncLocalStorage<AppRuntimeContext> | undefined>)[APP_STORAGE_KEY]
    ??= new AsyncLocalStorage<AppRuntimeContext>()
)

interface AppFastState {
  depth: number
  activeCtx: AppRuntimeContext | undefined
  alsDepth: number
}

const APP_FAST_STATE_KEY = Symbol.for('pru.app.fastState')
const appFastState: AppFastState = (
  (globalThis as Record<symbol, AppFastState | undefined>)[APP_FAST_STATE_KEY]
    ??= { depth: 0, activeCtx: undefined, alsDepth: 0 }
)

export function createAppContext(options: CreateAppContextOptions): AppRuntimeContext {
  const services = new Map<string, unknown>()
  const site = options.site?.replace(/\/$/, '')
  return {
    root: options.root,
    outDir: options.outDir,
    publicDir: options.publicDir,
    assetPrefix: options.assetPrefix,
    ...(site !== undefined && site !== '' ? { site } : {}),
    dev: options.dev,
    ...(options.nodeEnv !== undefined ? { nodeEnv: options.nodeEnv } : {}),
    // Keyed by name: the natively loaded config and the bundled app each hold their own key object.
    provide<T>(key: ServiceKey<T>, value: T): void {
      if (key.name === USER_DATA_SERVICE.name && value !== undefined) {
        const existing = services.get(key.name) as UserDataService | undefined
        services.set(key.name, mergeUserDataServices(existing, value as unknown as UserDataService))
        return
      }
      services.set(key.name, value)
    },
    inject<T>(key: ServiceKey<T>): T | undefined {
      return services.get(key.name) as T | undefined
    },
    injectBuild<T>(key: ServiceKey<T>): T | undefined {
      return services.get(key.name) as T | undefined
    },
    registerPublicFile(relPath: string): void {
      options.onRegisterPublicFile?.(relPath)
    },
  }
}

export function runWithAppContext<T>(ctx: AppRuntimeContext, fn: () => T): T {
  if (appFastState.alsDepth === 0 && (appFastState.depth === 0 || appFastState.activeCtx === ctx)) {
    appFastState.activeCtx = ctx
    appFastState.depth++
    let out: T
    try {
      out = fn()
    }
    catch (err) {
      if (--appFastState.depth === 0)
        appFastState.activeCtx = undefined
      throw err
    }
    if (out instanceof Promise) {
      return out.finally(() => {
        if (--appFastState.depth === 0)
          appFastState.activeCtx = undefined
      }) as T
    }
    if (--appFastState.depth === 0)
      appFastState.activeCtx = undefined
    return out
  }
  appFastState.alsDepth++
  let out: T
  try {
    out = appStorage.run(ctx, fn)
  }
  catch (err) {
    appFastState.alsDepth--
    throw err
  }
  if (out instanceof Promise) {
    return out.finally(() => {
      appFastState.alsDepth--
    }) as T
  }
  appFastState.alsDepth--
  return out
}

// Bun does not carry an AsyncLocalStorage store into the top level of a module imported inside `run()` (1.4.5), so the context of a config being imported is also kept here.
// Shared on `globalThis` alongside `appStorage` so dual module instances coordinate, and serialized across non-nested calls so out-of-order imports cannot leak `current`.
interface ImportFallbackState {
  current: AppRuntimeContext | undefined
  tail: Promise<void>
  inImport: AsyncLocalStorage<boolean>
}

const IMPORT_STATE_KEY = Symbol.for('pru.app.importState')
const importState: ImportFallbackState = (
  (globalThis as Record<symbol, ImportFallbackState | undefined>)[IMPORT_STATE_KEY]
    ??= { current: undefined, tail: Promise.resolve(), inImport: new AsyncLocalStorage<boolean>() }
)

async function runImporting<T>(ctx: AppRuntimeContext, load: () => Promise<T>): Promise<T> {
  const outer = importState.current
  importState.current = ctx
  try {
    return await importState.inImport.run(true, () => runWithAppContext(ctx, load))
  }
  finally {
    importState.current = outer
  }
}

// A frame of module top-level code prints with no function name and no parentheses: `at /app/prunelle.config.ts:3:1`.
const MODULE_FRAME_RE = /^\s*at [^\s(]+:\d+:\d+$/m

// Bun drops `inImport` too in a module's top-level code, so a call made there, while an import is running, is told apart by the module frame on its stack; queuing it would wait on the import that awaits it.
function calledFromImportedModule(): boolean {
  if (importState.current === undefined)
    return false
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 50
  try {
    return MODULE_FRAME_RE.test(new Error('stack').stack ?? '')
  }
  finally {
    Error.stackTraceLimit = limit
  }
}

/** Imports with `ctx` as the app context, the imported modules' top-level code included. */
export async function importWithAppContext<T>(ctx: AppRuntimeContext, load: () => Promise<T>): Promise<T> {
  if (importState.inImport.getStore() === true || calledFromImportedModule())
    return runImporting(ctx, load)
  const prev = importState.tail
  let release!: () => void
  importState.tail = new Promise<void>((resolve) => {
    release = resolve
  })
  await prev
  try {
    return await runImporting(ctx, load)
  }
  finally {
    release()
  }
}

export function getAppContext(): AppRuntimeContext | undefined {
  if (appFastState.alsDepth > 0) {
    const stored = appStorage.getStore()
    if (stored !== undefined)
      return stored
  }
  return importState.current ?? appFastState.activeCtx
}

// Every copy of this module reads the same shared state, so whichever installed first serves them all.
(globalThis as Record<symbol, unknown>)[SERVICE_READER_KEY] ??= <T>(key: ServiceKey<T>): T | undefined => getAppContext()?.inject(key)
