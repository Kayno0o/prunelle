// JSON-RPC 2.0 & MCP Streamable HTTP (2025-03-26) dispatcher with bounded batch execution.

import type { ActionContext, ActionResult, RateLimit, RateLimiter, RequestContext, ServerAction, StandardSchemaV1 } from 'prunelle/server'
import type { McpAuthorizeTool, McpCanListTool } from './auth'
import type { McpPruneMode, McpToolResult } from './format'
import type { JsonSchemaObject } from './schema'
import { formatSchemaIssues, nodeEnv, rateLimitKey, validateSchema } from 'prunelle/server'
import { applyOutputBudget, finalizeToolValue, formatFieldErrors, formatResponseResult } from './format'

export const MCP_PROTOCOL_VERSION = '2025-03-26'
// Older revisions the same JSON-RPC messages serve, answered to a client that asks for one.
const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['2024-11-05', MCP_PROTOCOL_VERSION]
export const MAX_BATCH_SIZE = 50
/** No batched call starts once a batch has run this long, so one request cannot hold the server for 50 slow calls. */
export const BATCH_TIME_BUDGET_MS = 30_000

export interface McpToolAnnotations {
  title?: string | undefined
  readOnlyHint?: boolean | undefined
  destructiveHint?: boolean | undefined
  idempotentHint?: boolean | undefined
  openWorldHint?: boolean | undefined
}

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null | undefined
  method: string
  params?: Record<string, unknown> | undefined
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number, message: string, data?: unknown }
}

export interface ListedTool {
  name: string
  description: string
  inputSchema: JsonSchemaObject
  annotations?: McpToolAnnotations
}

export interface ResolvedResource {
  uri: string
  name: string
  description?: string
  mimeType: string
  read: (ctx: RequestContext) => string | Promise<string>
}

export interface ResolvedToolEntry {
  name: string
  action?: ServerAction<unknown, unknown> | undefined
  schema: StandardSchemaV1 | undefined
  handler: (input: unknown, ctx: ActionContext) => unknown | Promise<unknown>
  format: ((output: unknown, input: unknown) => unknown) | undefined
  maxOutputChars: number | undefined
  pruneEmpty: McpPruneMode
}

export interface RpcDispatcherConfig {
  serverName: string
  serverVersion: string
  instructions?: string | undefined
  listedTools: readonly ListedTool[]
  toolMap: ReadonlyMap<string, ResolvedToolEntry>
  resourceMap: ReadonlyMap<string, ResolvedResource>
  listedResources: readonly { uri: string, name: string, description?: string, mimeType: string }[]
  formatResult?: ((output: unknown, toolName: string, input: unknown) => unknown) | undefined
  mapError?: ((error: unknown) => string | { message: string } | undefined) | undefined
  canListTool?: McpCanListTool | undefined
  authorizeTool?: McpAuthorizeTool | undefined
  /** A limiter counting under `limit`, or undefined before the server runs; one per action is kept. */
  limiterFor?: ((limit: RateLimit<ActionContext>, name: string) => RateLimiter | undefined) | undefined
}

function shouldExposeErrors(dev: boolean): boolean {
  const env = nodeEnv()
  if (env === 'production')
    return false
  return dev || env === 'development' || env === 'test'
}

function formatCaughtError(
  err: unknown,
  mapError: RpcDispatcherConfig['mapError'],
  exposeInternal: boolean,
): string {
  const mapped = mapError?.(err)
  if (typeof mapped === 'string')
    return mapped
  if (mapped && typeof mapped.message === 'string')
    return mapped.message
  if (!exposeInternal)
    return 'Internal error'
  return err instanceof Error ? err.message : String(err)
}

function formatActionFailure(invoked: Extract<ActionResult<unknown>, { ok: false }>): string {
  if (invoked.issues !== undefined && invoked.issues.length > 0)
    return `Invalid arguments: ${formatSchemaIssues(invoked.issues)}`
  const fields = formatFieldErrors(invoked.fieldErrors)
  return fields ? `${invoked.error} (${fields})` : invoked.error
}

async function handleResourceRead(
  cfg: RpcDispatcherConfig,
  id: string | number | null,
  params: Record<string, unknown> | undefined,
  ctx: RequestContext,
  dev: boolean,
): Promise<JsonRpcResponse> {
  if (cfg.resourceMap.size === 0)
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: resources/read' } }
  const uri = typeof params?.uri === 'string' ? params.uri : undefined
  if (uri === undefined)
    return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing resource uri' } }
  const resource = cfg.resourceMap.get(uri)
  if (resource === undefined)
    return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource: ${uri}` } }
  try {
    const text = await resource.read(ctx)
    return {
      jsonrpc: '2.0',
      id,
      result: {
        contents: [{ uri: resource.uri, mimeType: resource.mimeType, text }],
      },
    }
  }
  catch (err) {
    const message = formatCaughtError(err, cfg.mapError, shouldExposeErrors(dev))
    return { jsonrpc: '2.0', id, error: { code: -32603, message } }
  }
}

/** Counts `cost` calls against the endpoint's limit, answering 429 when they do not fit. */
export type BatchRateLimitCheck = (ctx: RequestContext, cost: number) => Promise<Response | undefined>

function budgetSpent(item: unknown): JsonRpcResponse | null {
  const id = typeof item === 'object' && item !== null ? (item as Partial<JsonRpcRequest>).id : undefined
  if (id === undefined)
    return null
  return { jsonrpc: '2.0', id, error: { code: -32000, message: `Batch time budget of ${BATCH_TIME_BUDGET_MS / 1000} s spent before this call started: send it again in a new request` } }
}

async function runBatch(payload: readonly unknown[], handle: (item: unknown) => Promise<JsonRpcResponse | null>): Promise<JsonRpcResponse[]> {
  const responses: JsonRpcResponse[] = []
  const deadline = Date.now() + BATCH_TIME_BUDGET_MS
  for (const item of payload) {
    const res = Date.now() < deadline ? await handle(item) : budgetSpent(item)
    if (res !== null)
      responses.push(res)
  }
  return responses
}

// The action's own `rateLimit`, which `executeAction` applies to a web submit and a tool call would skip. `protect.honeypot` and `protect.minTime` guard a rendered form, which an authenticated machine client never has.
function createActionGuard(limiterFor: RpcDispatcherConfig['limiterFor']): (act: ServerAction<unknown, unknown>, ctx: RequestContext) => Promise<number> {
  const limiters = new WeakMap<object, RateLimiter>()
  return async (act, ctx) => {
    if (act.rateLimit === undefined)
      return 0
    let limiter = limiters.get(act)
    if (limiter === undefined) {
      limiter = limiterFor?.(act.rateLimit, `action:${act.url}`)
      if (limiter === undefined)
        return 0
      limiters.set(act, limiter)
    }
    return limiter.hit(rateLimitKey(act.rateLimit, ctx))
  }
}

async function shapeResult(cfg: RpcDispatcherConfig, tool: ResolvedToolEntry, name: string, rawResult: unknown, input: unknown): Promise<McpToolResult> {
  if (rawResult instanceof Response)
    return formatResponseResult(rawResult, tool.pruneEmpty)
  const formatted = tool.format !== undefined
    ? tool.format(rawResult, input)
    : (cfg.formatResult !== undefined ? cfg.formatResult(rawResult, name, input) : rawResult)
  return finalizeToolValue(formatted, tool.pruneEmpty)
}

type ActionRetryAfter = ReturnType<typeof createActionGuard>

// Runs one tool, through its action (rate limit, validation, `ok: false` as a tool error) or its handler; a throw becomes an `isError` result, and `mapError` or the dev flag decide how much of it shows.
async function runTool(cfg: RpcDispatcherConfig, actionRetryAfter: ActionRetryAfter, tool: ResolvedToolEntry, name: string, input: unknown, ctx: RequestContext, dev: boolean): Promise<McpToolResult> {
  try {
    let rawResult: unknown
    if (tool.action !== undefined) {
      const retryAfter = await actionRetryAfter(tool.action, ctx)
      if (retryAfter > 0) {
        return {
          content: [{ type: 'text', text: `Too many requests to ${name}: retry after ${retryAfter} s` }],
          isError: true,
        }
      }
      const invoked = await tool.action(input)
      if (!invoked.ok) {
        return applyOutputBudget({
          content: [{ type: 'text', text: formatActionFailure(invoked) }],
          isError: true,
        }, tool.maxOutputChars)
      }
      rawResult = invoked.data
    }
    else {
      rawResult = await tool.handler(input, ctx)
    }
    return applyOutputBudget(await shapeResult(cfg, tool, name, rawResult, input), tool.maxOutputChars)
  }
  catch (err) {
    const message = formatCaughtError(err, cfg.mapError, shouldExposeErrors(dev))
    return applyOutputBudget({
      content: [{ type: 'text', text: message }],
      isError: true,
    }, tool.maxOutputChars)
  }
}

// The client's version when the server supports it, else the server's latest, as the MCP lifecycle says.
function initializeResult(cfg: RpcDispatcherConfig, params: Record<string, unknown> | undefined): Record<string, unknown> {
  const asked = params?.protocolVersion
  return {
    protocolVersion: typeof asked === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSION,
    capabilities: {
      tools: { listChanged: false },
      ...(cfg.resourceMap.size > 0 ? { resources: { subscribe: false, listChanged: false } } : {}),
    },
    serverInfo: { name: cfg.serverName, version: cfg.serverVersion },
    ...(cfg.instructions !== undefined ? { instructions: cfg.instructions } : {}),
  }
}

async function handleToolsCall(
  callTool: (name: string, args: unknown, ctx: RequestContext, dev: boolean) => Promise<McpToolResult>,
  id: string | number | null,
  params: Record<string, unknown> | undefined,
  ctx: RequestContext,
  dev: boolean,
): Promise<JsonRpcResponse> {
  const toolName = typeof params?.name === 'string' ? params.name : undefined
  if (toolName === undefined)
    return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name' } }
  try {
    const toolResult = await callTool(toolName, params?.arguments, ctx, dev)
    return { jsonrpc: '2.0', id, result: toolResult }
  }
  catch (err) {
    const rpcCode = (err as { rpcCode?: number }).rpcCode ?? -32603
    const expose = rpcCode !== -32603 || shouldExposeErrors(dev)
    const message = expose ? (err instanceof Error ? err.message : String(err)) : 'Internal error'
    return { jsonrpc: '2.0', id, error: { code: rpcCode, message } }
  }
}

// The 400 answer for an empty batch or one past `MAX_BATCH_SIZE`, `undefined` for a batch that may run.
function refuseBatch(payload: readonly unknown[]): Response | undefined {
  if (payload.length > 0 && payload.length <= MAX_BATCH_SIZE)
    return undefined
  return Response.json(
    {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message: payload.length === 0 ? 'Invalid Request' : `Batch size exceeds limit (${MAX_BATCH_SIZE})`,
      },
    },
    { status: 400 },
  )
}

export function createRpcDispatcher(cfg: RpcDispatcherConfig) {
  const hasResources = cfg.resourceMap.size > 0
  // Omit the available-tool hint when `canListTool` filters visibility so callers cannot discover hidden tools.
  const availableNamesHint = cfg.canListTool === undefined && cfg.toolMap.size > 0 && cfg.toolMap.size <= 12
    ? ` (available: ${[...cfg.toolMap.keys()].join(', ')})`
    : ''

  const actionRetryAfter = createActionGuard(cfg.limiterFor)

  async function callTool(name: string, args: unknown, ctx: RequestContext, dev: boolean): Promise<McpToolResult> {
    const tool = cfg.toolMap.get(name)
    if (tool === undefined)
      throw Object.assign(new Error(`Unknown tool: ${name}${availableNamesHint}`), { rpcCode: -32602 })

    // `tools/list` advertises an object, so a number, a string or an array never reaches a handler.
    if (args !== undefined && args !== null && (typeof args !== 'object' || Array.isArray(args)))
      throw Object.assign(new Error(`Invalid arguments for ${name}: expected an object`), { rpcCode: -32602 })
    let input: unknown = args ?? {}

    if (cfg.authorizeTool !== undefined) {
      let verdict: boolean | string
      try {
        verdict = await cfg.authorizeTool(name, input, ctx)
      }
      catch (err) {
        const message = formatCaughtError(err, cfg.mapError, shouldExposeErrors(dev))
        return { content: [{ type: 'text', text: message }], isError: true }
      }
      if (verdict !== true) {
        const message = typeof verdict === 'string' && verdict.length > 0
          ? verdict
          : `Forbidden: not authorized to call ${name}`
        return { content: [{ type: 'text', text: message }], isError: true }
      }
    }
    // When backed by an action that already declares a schema, `tool.action(input)` runs
    // `validateSchema` once inside `invokeActionCore`; re-validating here would double-run transforms/codecs.
    const actionValidates = tool.action !== undefined && tool.action.schema !== undefined
    if (tool.schema !== undefined && !actionValidates) {
      const checked = await validateSchema(tool.schema, input)
      if (!checked.ok) {
        return {
          content: [{ type: 'text', text: `Invalid arguments: ${formatSchemaIssues(checked.issues)}` }],
          isError: true,
        }
      }
      input = checked.value
    }

    return runTool(cfg, actionRetryAfter, tool, name, input, ctx, dev)
  }

  async function handleMessage(msg: unknown, ctx: RequestContext, dev = false): Promise<JsonRpcResponse | null> {
    if (typeof msg !== 'object' || msg === null)
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }

    const req = msg as Partial<JsonRpcRequest>
    const hasId = 'id' in req && req.id !== undefined
    const id = hasId ? (req.id ?? null) : null

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string')
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } }

    // JSON-RPC notifications (no `id`) receive no response payload (HTTP 202)
    if (!hasId)
      return null

    switch (req.method) {
      case 'initialize':
        return { jsonrpc: '2.0', id, result: initializeResult(cfg, req.params) }

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }

      case 'tools/list': {
        if (cfg.canListTool === undefined) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: cfg.listedTools,
            },
          }
        }
        try {
          const visible: ListedTool[] = []
          for (const tool of cfg.listedTools) {
            if (await cfg.canListTool(tool.name, ctx))
              visible.push(tool)
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: visible,
            },
          }
        }
        catch (err) {
          const message = formatCaughtError(err, cfg.mapError, shouldExposeErrors(dev))
          return { jsonrpc: '2.0', id, error: { code: -32603, message } }
        }
      }

      case 'tools/call':
        return handleToolsCall(callTool, id, req.params, ctx, dev)

      case 'resources/list': {
        if (!hasResources)
          return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } }
        return {
          jsonrpc: '2.0',
          id,
          result: { resources: cfg.listedResources },
        }
      }

      case 'resources/read':
        return handleResourceRead(cfg, id, req.params, ctx, dev)

      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        }
    }
  }

  async function handlePost(ctx: RequestContext, dev = false, checkBatchRateLimit?: BatchRateLimitCheck): Promise<Response> {
    let payload: unknown
    try {
      payload = await ctx.request.json()
    }
    catch {
      const limited = await checkBatchRateLimit?.(ctx, 1)
      return limited ?? Response.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        { status: 400 },
      )
    }

    // Counted once the body is read, a batch as its calls together: one that does not fit burns nothing.
    const refused = Array.isArray(payload) ? refuseBatch(payload) : undefined
    const limited = refused ?? await checkBatchRateLimit?.(ctx, Array.isArray(payload) ? payload.length : 1)
    if (limited !== undefined)
      return limited

    if (Array.isArray(payload)) {
      const responses = await runBatch(payload, item => handleMessage(item, ctx, dev))
      if (responses.length === 0)
        return new Response(null, { status: 202 })
      return Response.json(responses, { status: 200 })
    }

    const single = await handleMessage(payload, ctx, dev)
    if (single === null)
      return new Response(null, { status: 202 })
    const status = single.error?.code === -32600 ? 400 : 200
    return Response.json(single, { status })
  }

  return { handleMessage, handlePost }
}
