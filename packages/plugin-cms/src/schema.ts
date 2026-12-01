// JSON Schema extraction and field-model builder for @prunellejs/cms.
// Maps Standard Schema JSON Schema output into typed form fields and reports unsupported constructs in `prunelle check`.

import type { StandardSchemaV1 } from 'prunelle/server'

export type CmsFieldKind =
  | 'text'
  | 'textarea'
  | 'date'
  | 'datetime'
  | 'email'
  | 'url'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'enum'
  | 'tags'
  | 'object'
  | 'object-array'

export interface CmsField {
  readonly key: string
  readonly path: string
  readonly label: string
  readonly kind: CmsFieldKind
  readonly required: boolean
  readonly nullable: boolean
  readonly description?: string | undefined
  readonly defaultValue?: unknown
  readonly min?: number | undefined
  readonly max?: number | undefined
  readonly step?: string | undefined
  readonly minLength?: number | undefined
  readonly maxLength?: number | undefined
  readonly pattern?: string | undefined
  readonly options?: readonly (string | number)[] | undefined
  readonly enumType?: 'string' | 'number' | undefined
  readonly fields?: readonly CmsField[] | undefined
}

export interface CmsSchemaIssue {
  readonly path: string
  readonly message: string
}

export interface ParsedCmsSchema {
  readonly fields: readonly CmsField[]
  readonly issues: readonly CmsSchemaIssue[]
}

interface JsonSchemaLike {
  type?: string | readonly string[] | undefined
  format?: string | undefined
  title?: string | undefined
  description?: string | undefined
  default?: unknown
  enum?: readonly unknown[] | undefined
  const?: unknown
  contentMediaType?: string | undefined
  minimum?: number | undefined
  maximum?: number | undefined
  minLength?: number | undefined
  maxLength?: number | undefined
  pattern?: string | undefined
  properties?: Record<string, unknown> | undefined
  required?: readonly string[] | undefined
  items?: unknown
  anyOf?: readonly unknown[] | undefined
  oneOf?: readonly unknown[] | undefined
  allOf?: readonly unknown[] | undefined
  $ref?: string | undefined
  $defs?: Record<string, unknown> | undefined
  definitions?: Record<string, unknown> | undefined
}

interface SchemaCandidate {
  '~standard'?: {
    jsonSchema?: {
      input?: (opts: { target: string }) => unknown
    } | undefined
  } | undefined
  toJSONSchema?: (() => unknown) | undefined
  jsonSchema?: unknown
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// A schema library whose JSON Schema export throws is treated as having none.
function exportedOrUndefined(exportSchema: () => unknown): unknown {
  try {
    return exportSchema()
  }
  catch {
    return undefined
  }
}

/** Extracts a raw JSON Schema object from a Standard Schema, returning `undefined` when unavailable. */
export function extractJsonSchema(schema: StandardSchemaV1): Record<string, unknown> | undefined {
  const candidate = schema as unknown as SchemaCandidate
  const stdInput = candidate['~standard']?.jsonSchema?.input
  if (typeof stdInput === 'function') {
    for (const target of ['draft-2020-12', 'draft-07']) {
      const result = exportedOrUndefined(() => stdInput({ target }))
      if (isPlainRecord(result))
        return result
    }
  }

  if (typeof candidate.toJSONSchema === 'function') {
    const toJSONSchema = candidate.toJSONSchema
    const result = exportedOrUndefined(() => toJSONSchema.call(candidate))
    if (isPlainRecord(result))
      return result
  }

  if (isPlainRecord(candidate.jsonSchema))
    return candidate.jsonSchema

  return undefined
}

/** Formats a property key into a readable label (e.g. `publishedAt` -> `Published At`, `seo_title` -> `Seo Title`). */
export function humanizeKey(key: string): string {
  const spaced = key
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
  if (spaced.length === 0)
    return key
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

function isNullSchema(node: unknown): boolean {
  return isPlainRecord(node) && (node.type === 'null' || node.const === null)
}

function resolveRef(ref: string, root: JsonSchemaLike): JsonSchemaLike | undefined {
  if (!ref.startsWith('#/'))
    return undefined
  const parts = ref.slice(2).split('/')
  let cur: unknown = root
  for (const part of parts) {
    if (!isPlainRecord(cur))
      return undefined
    cur = cur[part.replace(/~1/g, '/').replace(/~0/g, '~')]
  }
  return isPlainRecord(cur) ? (cur as JsonSchemaLike) : undefined
}

interface UnwrapResult {
  schema?: JsonSchemaLike | undefined
  nullable: boolean
  error?: string | undefined
}

function unwrapSchema(raw: unknown, root: JsonSchemaLike, seenRefs: Set<string>): UnwrapResult {
  if (!isPlainRecord(raw))
    return { nullable: false, error: 'schema definition is not an object' }

  let node = raw as JsonSchemaLike
  let nullable = false

  if (typeof node.$ref === 'string') {
    if (seenRefs.has(node.$ref))
      return { nullable: false, error: `recursive $ref "${node.$ref}" is not supported` }
    const resolved = resolveRef(node.$ref, root)
    if (resolved === undefined)
      return { nullable: false, error: `unresolvable $ref "${node.$ref}"` }
    const nextRefs = new Set(seenRefs)
    nextRefs.add(node.$ref)
    const inner = unwrapSchema(resolved, root, nextRefs)
    if (inner.error !== undefined || inner.schema === undefined)
      return inner
    node = {
      ...inner.schema,
      ...(node.title !== undefined ? { title: node.title } : {}),
      ...(node.description !== undefined ? { description: node.description } : {}),
      ...(node.default !== undefined ? { default: node.default } : {}),
    }
    nullable = nullable || inner.nullable
  }

  const union = node.anyOf ?? node.oneOf
  if (Array.isArray(union)) {
    const keyword = node.anyOf !== undefined ? 'anyOf' : 'oneOf'
    const nonNull = union.filter(branch => !isNullSchema(branch))
    if (nonNull.length < union.length)
      nullable = true
    if (nonNull.length !== 1)
      return { nullable, error: `unsupported ${keyword} union with ${nonNull.length} non-null branches` }
    const inner = unwrapSchema(nonNull[0], root, seenRefs)
    if (inner.error !== undefined || inner.schema === undefined)
      return inner
    node = {
      ...inner.schema,
      ...(node.title !== undefined ? { title: node.title } : {}),
      ...(node.description !== undefined ? { description: node.description } : {}),
      ...(node.default !== undefined ? { default: node.default } : {}),
    }
    nullable = nullable || inner.nullable
  }

  if (Array.isArray(node.allOf)) {
    if (node.allOf.length !== 1)
      return { nullable, error: `unsupported allOf intersection with ${node.allOf.length} branches` }
    const inner = unwrapSchema(node.allOf[0], root, seenRefs)
    if (inner.error !== undefined || inner.schema === undefined)
      return inner
    node = { ...inner.schema, ...(node.title !== undefined ? { title: node.title } : {}), ...(node.description !== undefined ? { description: node.description } : {}) }
    nullable = nullable || inner.nullable
  }

  if (Array.isArray(node.type)) {
    const nonNull = node.type.filter(t => t !== 'null')
    if (nonNull.length < node.type.length)
      nullable = true
    if (nonNull.length !== 1)
      return { nullable, error: `unsupported multi-type union [${node.type.join(', ')}]` }
    node = { ...node, type: nonNull[0] }
  }

  return { schema: node, nullable }
}

function resolveStringKind(node: JsonSchemaLike): CmsFieldKind {
  if (node.contentMediaType === 'text/markdown')
    return 'textarea'
  if (node.format === 'date')
    return 'date'
  if (node.format === 'date-time')
    return 'datetime'
  if (node.format === 'email')
    return 'email'
  if (node.format === 'uri' || node.format === 'url')
    return 'url'
  return 'text'
}

function buildEnumField(
  key: string,
  path: string,
  node: JsonSchemaLike,
  required: boolean,
  nullable: boolean,
  issues: CmsSchemaIssue[],
): CmsField | undefined {
  const rawValues = node.enum ?? (node.const !== undefined ? [node.const] : [])
  const nonNull = rawValues.filter(v => v !== null)
  const isNullable = nullable || nonNull.length < rawValues.length
  if (nonNull.length === 0) {
    issues.push({ path, message: 'enum has no selectable values' })
    return undefined
  }
  const allStrings = nonNull.every(v => typeof v === 'string')
  const allNumbers = nonNull.every(v => typeof v === 'number' && Number.isFinite(v))
  if (!allStrings && !allNumbers) {
    issues.push({ path, message: 'enum must contain only strings or only finite numbers' })
    return undefined
  }
  return {
    key,
    path,
    label: typeof node.title === 'string' && node.title.length > 0 ? node.title : humanizeKey(key),
    kind: 'enum',
    required,
    nullable: isNullable,
    description: typeof node.description === 'string' ? node.description : undefined,
    defaultValue: node.default,
    options: nonNull as (string | number)[],
    enumType: allNumbers ? 'number' : 'string',
  }
}

function buildArrayField(
  key: string,
  path: string,
  node: JsonSchemaLike,
  required: boolean,
  nullable: boolean,
  root: JsonSchemaLike,
  seenRefs: Set<string>,
  issues: CmsSchemaIssue[],
  depth: number,
): CmsField | undefined {
  if (node.items === undefined || Array.isArray(node.items)) {
    issues.push({ path, message: 'array field must declare a single `items` schema (tuples are unsupported)' })
    return undefined
  }
  const itemUnwrap = unwrapSchema(node.items, root, seenRefs)
  if (itemUnwrap.error !== undefined || itemUnwrap.schema === undefined) {
    issues.push({ path, message: `array item schema is unsupported (${itemUnwrap.error ?? 'unknown'})` })
    return undefined
  }
  const item = itemUnwrap.schema
  const label = typeof node.title === 'string' && node.title.length > 0 ? node.title : humanizeKey(key)
  const description = typeof node.description === 'string' ? node.description : undefined

  if (item.type === 'string' || (Array.isArray(item.enum) && item.enum.every(v => typeof v === 'string'))) {
    return {
      key,
      path,
      label,
      kind: 'tags',
      required,
      nullable,
      description,
      defaultValue: node.default,
    }
  }

  if (item.type === 'object' && isPlainRecord(item.properties)) {
    if (depth > 0) {
      issues.push({ path, message: 'nested arrays of objects are not supported' })
      return undefined
    }
    const childFields = parseObjectProperties(item, `${path}[]`, root, seenRefs, issues, depth + 1)
    return {
      key,
      path,
      label,
      kind: 'object-array',
      required,
      nullable,
      description,
      defaultValue: node.default,
      fields: childFields,
    }
  }

  const itemDesc = typeof item.type === 'string' ? `array of ${item.type}` : 'array of unsupported items'
  issues.push({ path, message: `${itemDesc} is not supported (only string[] and object[] with properties are supported)` })
  return undefined
}

function buildField(
  key: string,
  path: string,
  rawProp: unknown,
  required: boolean,
  root: JsonSchemaLike,
  seenRefs: Set<string>,
  issues: CmsSchemaIssue[],
  depth: number,
): CmsField | undefined {
  const unwrapped = unwrapSchema(rawProp, root, seenRefs)
  if (unwrapped.error !== undefined || unwrapped.schema === undefined) {
    issues.push({ path, message: unwrapped.error ?? 'unsupported schema construct' })
    return undefined
  }
  const node = unwrapped.schema
  const { nullable } = unwrapped
  const label = typeof node.title === 'string' && node.title.length > 0 ? node.title : humanizeKey(key)
  const description = typeof node.description === 'string' ? node.description : undefined

  if (Array.isArray(node.enum) || node.const !== undefined)
    return buildEnumField(key, path, node, required, nullable, issues)

  if (node.type === 'string') {
    return {
      key,
      path,
      label,
      kind: resolveStringKind(node),
      required,
      nullable,
      description,
      defaultValue: node.default,
      minLength: typeof node.minLength === 'number' ? node.minLength : undefined,
      maxLength: typeof node.maxLength === 'number' ? node.maxLength : undefined,
      pattern: typeof node.pattern === 'string' ? node.pattern : undefined,
    }
  }

  if (node.type === 'boolean') {
    return {
      key,
      path,
      label,
      kind: 'boolean',
      required,
      nullable,
      description,
      defaultValue: node.default,
    }
  }

  if (node.type === 'number' || node.type === 'integer') {
    return {
      key,
      path,
      label,
      kind: node.type,
      required,
      nullable,
      description,
      defaultValue: node.default,
      min: typeof node.minimum === 'number' ? node.minimum : undefined,
      max: typeof node.maximum === 'number' ? node.maximum : undefined,
      step: node.type === 'integer' ? '1' : 'any',
    }
  }

  if (node.type === 'array')
    return buildArrayField(key, path, node, required, nullable, root, seenRefs, issues, depth)

  if (node.type === 'object' || isPlainRecord(node.properties)) {
    if (!isPlainRecord(node.properties)) {
      issues.push({ path, message: 'object field must declare explicit `properties`' })
      return undefined
    }
    const childFields = parseObjectProperties(node, path, root, seenRefs, issues, depth)
    return {
      key,
      path,
      label,
      kind: 'object',
      required,
      nullable,
      description,
      defaultValue: node.default,
      fields: childFields,
    }
  }

  issues.push({ path, message: `unsupported or untyped field schema (type: ${String(node.type ?? 'none')})` })
  return undefined
}

function parseObjectProperties(
  node: JsonSchemaLike,
  prefix: string,
  root: JsonSchemaLike,
  seenRefs: Set<string>,
  issues: CmsSchemaIssue[],
  depth: number,
): CmsField[] {
  const props = isPlainRecord(node.properties) ? node.properties : {}
  const requiredSet = new Set(Array.isArray(node.required) ? node.required.filter((r): r is string => typeof r === 'string') : [])
  const fields: CmsField[] = []
  for (const [key, rawProp] of Object.entries(props)) {
    const fieldPath = prefix === '' ? key : `${prefix}.${key}`
    const field = buildField(key, fieldPath, rawProp, requiredSet.has(key), root, seenRefs, issues, depth)
    if (field !== undefined)
      fields.push(field)
  }
  return fields
}

/** Parses a root JSON Schema object into CMS fields and collects any unsupported construct issues. */
export function parseJsonSchemaFields(rawSchema: Record<string, unknown>): ParsedCmsSchema {
  const issues: CmsSchemaIssue[] = []
  const root = rawSchema as JsonSchemaLike
  const unwrapped = unwrapSchema(root, root, new Set())
  if (unwrapped.error !== undefined || unwrapped.schema === undefined) {
    issues.push({ path: '$', message: unwrapped.error ?? 'root schema is invalid' })
    return { fields: [], issues }
  }
  const node = unwrapped.schema
  if (node.type !== undefined && node.type !== 'object') {
    issues.push({ path: '$', message: `root frontmatter schema must be an object (got "${String(node.type)}")` })
    return { fields: [], issues }
  }
  if (!isPlainRecord(node.properties)) {
    issues.push({ path: '$', message: 'root frontmatter schema must declare `properties`' })
    return { fields: [], issues }
  }
  const fields = parseObjectProperties(node, '', root, new Set(), issues, 0)
  return { fields, issues }
}

/** Validates a collection's Standard Schema for CMS compatibility, returning human-readable errors naming collection & field. */
export function checkCollectionSchema(collectionName: string, schema: StandardSchemaV1): string[] {
  const jsonSchema = extractJsonSchema(schema)
  if (jsonSchema === undefined) {
    return [
      `prunelle check (@prunellejs/cms): collection "${collectionName}" schema does not expose JSON Schema output (~standard.jsonSchema, toJSONSchema(), or jsonSchema). Use a Standard JSON Schema validator (Zod 4, Valibot, ArkType) or attach a jsonSchema object.`,
    ]
  }
  const { issues } = parseJsonSchemaFields(jsonSchema)
  return issues.map(issue =>
    `prunelle check (@prunellejs/cms): collection "${collectionName}" field "${issue.path}" is not supported by the CMS: ${issue.message}.`,
  )
}
