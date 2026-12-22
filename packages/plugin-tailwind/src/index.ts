// @prunellejs/tailwind — opt-in CSS & Tailwind v4 plugin using PrunellePlugin.bunPlugins + PrunellePlugin.css.
// Auto-loads `bun-plugin-tailwind` from the app root when `bunPlugin` is omitted.

import type { BunPlugin } from 'bun'
import type { PrunellePlugin } from 'prunelle/config'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { definePlugin, UI_LAYER_SERVICE } from 'prunelle/config'

// Declares @layer pru-ui after Tailwind's base Preflight and before utilities so utilities override @prunellejs/ui without Preflight wiping component styles.
const UI_LAYER_ORDER_TAG = '<style>@layer properties,theme,base,pru-ui,components,utilities;</style>'

export interface TailwindPluginOptions {
  /** Global stylesheet entry path relative to project root (default: 'src/app.css'). */
  css?: string | undefined
  /** Optional Bun CSS/Tailwind plugin override; auto-resolved from `bun-plugin-tailwind` when omitted. */
  bunPlugin?: BunPlugin | undefined
}

const MISSING_PLUGIN_MESSAGE = 'prunelle: @prunellejs/tailwind: "bun-plugin-tailwind" could not be resolved; CSS will not be processed by Tailwind. Install it with `bun add -d bun-plugin-tailwind` or pass tailwind({ bunPlugin }).'
const MISSING_MODULE_CODES = new Set(['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'])
const MISSING_TAILWIND_MSG_RE = /Cannot find (?:module|package) ['"]bun-plugin-tailwind['"]/

function missingCssMessage(cssEntry: string): string {
  return `prunelle: @prunellejs/tailwind: CSS entry "${cssEntry}" does not exist; no Tailwind CSS will be generated. Create "${cssEntry}" with \`@import "tailwindcss";\` or pass tailwind({ css: '...' }).`
}

declare const PRUNELLE_COMPILE: boolean | undefined

function loadDefaultTailwindPlugin(root: string): BunPlugin | undefined {
  if (typeof PRUNELLE_COMPILE !== 'undefined' && PRUNELLE_COMPILE)
    return undefined
  for (const base of [join(root, 'package.json'), import.meta.url]) {
    try {
      const req = createRequire(base)
      const mod = req('bun-plugin-tailwind') as BunPlugin | { default?: BunPlugin }
      const plugin = typeof (mod as { default?: BunPlugin }).default === 'object'
        ? (mod as { default: BunPlugin }).default
        : mod as BunPlugin
      if (plugin !== undefined && typeof plugin.setup === 'function')
        return plugin
    }
    catch (err) {
      if (!isMissingTailwindPlugin(err))
        throw new Error(`prunelle: @prunellejs/tailwind: "bun-plugin-tailwind" is installed but failed to load: ${err instanceof Error ? err.message : String(err)}. Reinstall it with \`bun add -d bun-plugin-tailwind\`, or pass tailwind({ bunPlugin }).`, { cause: err })
    }
  }
  return undefined
}

// Absent from this base, as opposed to installed and broken (a missing dependency of its own names another module).
function isMissingTailwindPlugin(err: unknown): boolean {
  if (typeof err !== 'object' || err === null)
    return false
  const e = err as { code?: unknown, specifier?: unknown, message?: unknown }
  if (e.code !== undefined && (typeof e.code !== 'string' || !MISSING_MODULE_CODES.has(e.code)))
    return false
  if (typeof e.specifier === 'string')
    return e.specifier === 'bun-plugin-tailwind'
  return typeof e.message === 'string' && MISSING_TAILWIND_MSG_RE.test(e.message)
}

export function tailwind(options: TailwindPluginOptions = {}): PrunellePlugin {
  const cssEntry = options.css ?? 'src/app.css'

  function problems(root: string): string[] {
    const found: string[] = []
    if (options.bunPlugin === undefined && loadDefaultTailwindPlugin(root) === undefined)
      found.push(MISSING_PLUGIN_MESSAGE)
    if (!existsSync(resolve(root, cssEntry)))
      found.push(missingCssMessage(cssEntry))
    return found
  }

  return definePlugin({
    name: '@prunellejs/tailwind',
    after: ['@prunellejs/ui'],
    css: [cssEntry],
    affectsClientCss: true,
    build(ctx) {
      const [first] = problems(ctx.root)
      if (first !== undefined)
        throw new Error(first)
      if (ctx.inject(UI_LAYER_SERVICE) === true)
        ctx.addHead(UI_LAYER_ORDER_TAG)
    },
    bunPlugins: ({ root, target }) => {
      if (target !== 'client')
        return []
      // A missing plugin is reported by build() and check(), not here.
      const plugin = options.bunPlugin ?? loadDefaultTailwindPlugin(root)
      return plugin !== undefined ? [plugin] : []
    },
    check(ctx) {
      for (const message of problems(ctx.root))
        ctx.error(message)
    },
  })
}
