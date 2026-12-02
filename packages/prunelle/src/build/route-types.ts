// The app's route patterns as types, so `href()`, `RouteContext` and `PageProps` refuse a pattern no route file serves.

import { writeKeyTypes } from './key-types'
import { fileToRoutePattern } from './routes'

export const ROUTE_TYPES_FILE = 'prunelle-routes.d.ts'

export function writeRouteTypes(root: string, routesDir: string, pageFiles: readonly string[]): void {
  writeKeyTypes(root, routesDir, {
    file: ROUTE_TYPES_FILE,
    header: 'Written by prunelle dev, build and check from the route files: the patterns href(), RouteContext and PageProps accept.',
    module: 'prunelle/server',
    interface: 'PrunelleRoutes',
    keys: pageFiles.map(page => fileToRoutePattern(routesDir, page)),
  })
}
