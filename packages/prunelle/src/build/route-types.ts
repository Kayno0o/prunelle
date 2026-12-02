// The app's route patterns as types, so `href()`, `RouteContext` and `PageProps` refuse a pattern no route file serves.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileToRoutePattern } from './routes'

export const ROUTE_TYPES_FILE = 'prunelle-routes.d.ts'

export function routeTypesSource(patterns: readonly string[]): string {
  const entries = [...new Set(patterns)].sort().map(pattern => `    ${JSON.stringify(pattern)}: true`)
  return [
    '// Written by prunelle dev, build and check from the route files: the patterns href(), RouteContext and PageProps accept. Edits are overwritten.',
    'export {}',
    '',
    'declare module \'prunelle/server\' {',
    '  interface PrunelleRoutes {',
    ...entries,
    '  }',
    '}',
    '',
  ].join('\n')
}

/** Writes `prunelle-routes.d.ts` beside the routes folder of an app with a tsconfig.json, only when it changed, so a dev rebuild never sets off another. */
export function writeRouteTypes(root: string, routesDir: string, pageFiles: readonly string[]): void {
  if (!existsSync(join(root, 'tsconfig.json')))
    return
  const file = join(dirname(routesDir), ROUTE_TYPES_FILE)
  const source = routeTypesSource(pageFiles.map(page => fileToRoutePattern(routesDir, page)))
  if (!existsSync(file) || readFileSync(file, 'utf8') !== source)
    writeFileSync(file, source)
}
