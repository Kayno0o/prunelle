// The app's route patterns as types, so `href()`, `RouteContext` and `PageProps` refuse a pattern no route file serves, and its bundled modules, so `testApp().import(path)` answers the module at that path.

import { dirname, join } from 'node:path'
import { relPosix } from './files'
import { keyTypesSource, writeDeclarationFile } from './key-types'
import { fileToRoutePattern } from './routes'

export const ROUTE_TYPES_FILE = 'prunelle-routes.d.ts'
const TS_EXT_RE = /\.tsx?$/

/** `modules` are the files `testApp().import()` reaches: the routes, layouts, middlewares, action files, param matchers and `prunelle.config.ts` the server entry bundles. */
export function writeRouteTypes(root: string, routesDir: string, pageFiles: readonly string[], modules: readonly string[]): void {
  const dir = dirname(routesDir)
  const routes = keyTypesSource({
    file: ROUTE_TYPES_FILE,
    header: 'Written by prunelle dev, build and check from the app\'s files: the patterns href(), RouteContext and PageProps accept, and the modules testApp().import() answers.',
    module: 'prunelle/server',
    interface: 'PrunelleRoutes',
    keys: pageFiles.map(page => fileToRoutePattern(routesDir, page)),
  })
  writeDeclarationFile(root, join(dir, ROUTE_TYPES_FILE), modules.length === 0 ? routes : `${routes}\n${modulesSource(root, dir, modules)}`)
}

function modulesSource(root: string, dir: string, modules: readonly string[]): string {
  const entries = [...new Set(modules)]
    .map(file => [relPosix(root, file), relPosix(dir, file).replace(TS_EXT_RE, '')] as const)
    .sort(([a], [b]) => a < b ? -1 : 1)
    .map(([key, path]) => `    ${JSON.stringify(key)}: typeof import(${JSON.stringify(path.startsWith('.') ? path : `./${path}`)})`)
  return ['declare module \'prunelle/test\' {', '  interface PrunelleModules {', ...entries, '  }', '}', ''].join('\n')
}
