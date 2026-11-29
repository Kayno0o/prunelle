// Standard Schema v1 spec types (https://standardschema.dev) — works with Zod, Valibot, ArkType, TypeBox, etc.

export interface StandardSchemaIssue {
  readonly message: string
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined
}

export type StandardJSONSchemaTarget =
  | 'draft-2020-12'
  | 'draft-07'
  | 'openapi-3.0'
  | ({} & string)

export interface StandardJSONSchemaOptions {
  readonly target: StandardJSONSchemaTarget
  readonly libraryOptions?: Record<string, unknown> | undefined
}

export interface StandardJSONSchemaConverter {
  readonly input: (options: StandardJSONSchemaOptions) => Record<string, unknown>
  readonly output?: ((options: StandardJSONSchemaOptions) => Record<string, unknown>) | undefined
}

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown) =>
      | { readonly value: Output, readonly issues?: undefined }
      | { readonly issues: ReadonlyArray<StandardSchemaIssue> }
      | Promise<
        | { readonly value: Output, readonly issues?: undefined }
        | { readonly issues: ReadonlyArray<StandardSchemaIssue> }
      >
    readonly types?: { readonly input: Input, readonly output: Output } | undefined
    readonly jsonSchema?: StandardJSONSchemaConverter | undefined
  }
}

export type InferInput<S extends StandardSchemaV1> = NonNullable<S['~standard']['types']>['input']
export type InferOutput<S extends StandardSchemaV1> = NonNullable<S['~standard']['types']>['output']

export interface ValidationFailure {
  ok: false
  issues: ReadonlyArray<StandardSchemaIssue>
  fieldErrors: Record<string, string>
}

export interface ValidationSuccess<T> {
  ok: true
  value: T
}

export type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure

export function formatIssuePath(issue: StandardSchemaIssue): string {
  if (!issue.path || issue.path.length === 0)
    return ''
  return issue.path
    .map(seg => (typeof seg === 'object' && seg !== null && 'key' in seg ? String(seg.key) : String(seg)))
    .join('.')
}

export function formatSchemaIssues(issues: ReadonlyArray<StandardSchemaIssue>): string {
  return issues
    .map((issue) => {
      const path = formatIssuePath(issue)
      return path ? `${path}: ${issue.message}` : issue.message
    })
    .join('; ')
}

function buildValidationFailure(issues: ReadonlyArray<StandardSchemaIssue>): ValidationFailure {
  const fieldErrors: Record<string, string> = {}
  for (const issue of issues) {
    const key = formatIssuePath(issue)
    if (!Object.hasOwn(fieldErrors, key))
      Object.defineProperty(fieldErrors, key, { value: issue.message, enumerable: true, writable: true, configurable: true })
  }
  return { ok: false, issues, fieldErrors }
}

export function validateSchemaSync<S extends StandardSchemaV1>(
  schema: S,
  input: unknown,
  asyncErrorMessage = 'prunelle: synchronous Standard Schema validator required',
): ValidationResult<InferOutput<S>> {
  const res = schema['~standard'].validate(input)
  if (res instanceof Promise)
    throw new TypeError(asyncErrorMessage)
  if (res.issues && res.issues.length > 0)
    return buildValidationFailure(res.issues)
  return { ok: true, value: (res as { value: InferOutput<S> }).value }
}

export async function validateSchema<S extends StandardSchemaV1>(
  schema: S,
  input: unknown,
): Promise<ValidationResult<InferOutput<S>>> {
  const res = await schema['~standard'].validate(input)
  if (res.issues && res.issues.length > 0)
    return buildValidationFailure(res.issues)
  return { ok: true, value: (res as { value: InferOutput<S> }).value }
}
