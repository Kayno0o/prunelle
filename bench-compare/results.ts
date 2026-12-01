import type { AppName } from './apps'
import type { LoadResult, OperationResult } from './browser'
import type { BuildResult } from './build'
import { join } from 'node:path'

export interface SsrResult {
  avg: number
  p50: number
  p99: number
}

export interface AppResult {
  app: AppName
  ssr: SsrResult | undefined
  products: LoadResult
  table: LoadResult
  operations: OperationResult[]
}

export interface Environment {
  date: string
  cpu: string
  threads: number
  bun: string
  chromium: string
  // Installed version of each framework, by app.
  versions: Record<AppName, string>
  runs: number
}

export interface Results {
  environment: Environment
  // Keyed by the build's label: `kay` and `kay --no-check` are two builds of one app.
  builds: Record<string, BuildResult>
  apps: AppResult[]
}

// The committed output of the last run: the figures the README, the docs page and the landing quote.
export const RESULTS_FILE = join(import.meta.dir, 'results.json')

export async function readResults(): Promise<Results> {
  return await Bun.file(RESULTS_FILE).json() as Results
}
