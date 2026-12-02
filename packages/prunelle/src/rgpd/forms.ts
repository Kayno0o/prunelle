// The app's own forms that collect an email or a phone number, one processing per file for `prunelle rgpd`.

import type { JSXElement, Node } from 'oxc-parser'
import type { ProcessingDeclaration } from '../plugins/types'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parseSync } from 'oxc-parser'
import { isNotSourceDir, relPosix, walkFiles, walkRoutes } from '../build/files'
import { fileToRoutePath } from '../build/routes'
import { walk } from '../compiler/ast'
import { isPersonalDataInput } from '../compiler/compliance'
import { findAttr, staticStringValueOf } from '../compiler/compliance-rgaa'
import { jsxTagName } from '../compiler/shared'

const FIELD_TAGS = new Set(['input', 'textarea', 'select'])

function attr(el: JSXElement, name: string): string | undefined {
  const found = findAttr(el.openingElement.attributes, name)
  return found === undefined ? undefined : staticStringValueOf(found.value)
}

// `adresse e-mail (champ email)` for a field collecting an email, `champ message` for any other named one.
function describeField(el: JSXElement): string | undefined {
  const name = attr(el, 'name')
  if (!isPersonalDataInput(el))
    return name === undefined ? undefined : `champ ${name}`
  const kind = attr(el, 'type')?.toLowerCase() === 'email' || name?.toLowerCase() === 'email' ? 'adresse e-mail' : 'numéro de téléphone'
  return name === undefined ? kind : `${kind} (champ ${name})`
}

function fieldsOf(form: JSXElement): JSXElement[] {
  const fields: JSXElement[] = []
  walk(form, (node): undefined => {
    if (node.type === 'JSXElement' && FIELD_TAGS.has(jsxTagName(node.openingElement.name)))
      fields.push(node)
    return undefined
  })
  return fields
}

// Every field of a form that holds a personal-data input, and such an input outside any form; a form posting under a plugin's path is that plugin's processing.
function collectedData(program: Node, claimed: readonly string[]): string[] {
  const data = new Set<string>()
  walk(program, (node): boolean | undefined => {
    if (node.type !== 'JSXElement')
      return undefined
    if (jsxTagName(node.openingElement.name) === 'form') {
      const action = attr(node, 'action')
      const fields = fieldsOf(node)
      if (!claimed.some(path => action?.startsWith(path) === true) && fields.some(isPersonalDataInput)) {
        for (const described of fields.map(describeField)) {
          if (described !== undefined)
            data.add(described)
        }
      }
      return false
    }
    if (isPersonalDataInput(node))
      data.add(describeField(node)!)
    return undefined
  })
  return [...data]
}

export function formProcessing(root: string, routesDir: string, claimed: readonly string[]): ProcessingDeclaration[] {
  const keep = { skipDir: isNotSourceDir, keep: (entry: { name: string }) => entry.name.endsWith('.tsx') }
  const files = [...new Set([...walkFiles(join(root, 'src'), keep), ...walkFiles(routesDir, keep)])].sort()
  const pages = new Set(walkRoutes(routesDir).filter(file => !basename(file).startsWith('_')))
  const processing: ProcessingDeclaration[] = []
  for (const file of files) {
    const code = readFileSync(file, 'utf8')
    if (!code.includes('<input'))
      continue
    const data = collectedData(parseSync(file, code, { lang: 'tsx' }).program, claimed)
    if (data.length === 0)
      continue
    processing.push({
      name: pages.has(file) ? `Formulaire de la page ${fileToRoutePath(routesDir, file)}` : `Formulaire de ${relPosix(root, file)}`,
      purpose: '[à compléter : finalité du formulaire]',
      people: 'les personnes qui remplissent ce formulaire',
      data,
    })
  }
  return processing
}
