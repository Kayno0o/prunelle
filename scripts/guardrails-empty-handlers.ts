// Finds the error handlers that swallow an error while looking busy: a `catch` whose body does nothing, and a promise `.catch()` whose handler does nothing.

interface Node {
  type: string
  [key: string]: unknown
}

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'
}

// An expression that only reads: a name, a literal, or an operator over those, so dropping it changes nothing.
function isInert(node: unknown): boolean {
  if (!isNode(node))
    return false
  switch (node.type) {
    case 'Identifier':
    case 'Literal':
    case 'ThisExpression':
      return true
    case 'ParenthesizedExpression':
      return isInert(node.expression)
    case 'UnaryExpression':
      return node.operator !== 'delete' && isInert(node.argument)
    case 'BinaryExpression':
    case 'LogicalExpression':
      return isInert(node.left) && isInert(node.right)
    case 'ConditionalExpression':
      return isInert(node.test) && isInert(node.consequent) && isInert(node.alternate)
    default:
      return false
  }
}

// An inert expression that is `undefined` whatever it reads: `undefined`, `void x`, or `c ? undefined : undefined`.
function isAlwaysUndefined(node: unknown): boolean {
  if (!isNode(node))
    return false
  if (node.type === 'Identifier')
    return node.name === 'undefined'
  if (node.type === 'ParenthesizedExpression')
    return isAlwaysUndefined(node.expression)
  if (node.type === 'UnaryExpression')
    return node.operator === 'void' && isInert(node.argument)
  return node.type === 'ConditionalExpression' && isInert(node.test) && isAlwaysUndefined(node.consequent) && isAlwaysUndefined(node.alternate)
}

// A statement that does nothing. `x = undefined` stays a deliberate reset, but `x = c ? undefined : undefined` or `x = void e` only dress up an empty block.
function isNoopStatement(node: unknown): boolean {
  if (!isNode(node))
    return false
  if (node.type === 'EmptyStatement')
    return true
  if (node.type !== 'ExpressionStatement')
    return false
  const expr = node.expression
  if (isNode(expr) && expr.type === 'AssignmentExpression')
    return expr.operator === '=' && isAlwaysUndefined(expr.right) && !(isNode(expr.right) && expr.right.type === 'Identifier')
  return isInert(expr)
}

function isNoopBlock(node: unknown): boolean {
  return isNode(node) && node.type === 'BlockStatement' && Array.isArray(node.body) && node.body.every(isNoopStatement)
}

function isNoopFunction(node: unknown): boolean {
  if (!isNode(node) || (node.type !== 'ArrowFunctionExpression' && node.type !== 'FunctionExpression'))
    return false
  return isNoopBlock(node.body) || (node.type === 'ArrowFunctionExpression' && isAlwaysUndefined(node.body))
}

function isNoopPromiseCatch(node: unknown): boolean {
  if (!isNode(node) || node.type !== 'CallExpression' || !Array.isArray(node.arguments) || node.arguments.length !== 1)
    return false
  const callee = node.callee
  return isNode(callee)
    && callee.type === 'MemberExpression'
    && callee.computed === false
    && isNode(callee.property)
    && callee.property.type === 'Identifier'
    && callee.property.name === 'catch'
    && isNoopFunction(node.arguments[0])
}

function unwrapDiscarded(node: unknown): unknown {
  while (isNode(node) && (node.type === 'ParenthesizedExpression' || node.type === 'ChainExpression' || node.type === 'AwaitExpression'))
    node = node.type === 'AwaitExpression' ? node.argument : node.expression
  return node
}

const isVoid = (node: unknown): boolean => isNode(node) && node.type === 'UnaryExpression' && node.operator === 'void'

/**
 * Whether `node` swallows an error: a `catch` clause whose body does nothing, or a `promise.catch(handler)` whose handler does nothing and whose result is thrown away (`void p.catch(() => {})`, `await p.catch(() => undefined)` as a statement).
 * A `.catch()` whose value is kept, as in `const svg = await read().catch(() => undefined)`, is a fallback, not a swallow.
 */
export function isEmptyErrorHandler(node: Node): boolean {
  if (node.type === 'CatchClause')
    return isNoopBlock(node.body)
  if (isVoid(node))
    return isNoopPromiseCatch(unwrapDiscarded(node.argument))
  return node.type === 'ExpressionStatement' && !isVoid(unwrapDiscarded(node.expression)) && isNoopPromiseCatch(unwrapDiscarded(node.expression))
}
