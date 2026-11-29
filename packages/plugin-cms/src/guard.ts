// The access guard, kept apart from the editor so the plugin entry loads nothing else outside dev.

import type { RequestContext } from 'prunelle/server'

export type CmsGuard = (ctx: RequestContext) => boolean | Response | Promise<boolean | Response>

export function textResponse(text: string, status: number): Response {
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

export async function runGuard(guard: CmsGuard | undefined, ctx: RequestContext): Promise<Response | undefined> {
  if (guard === undefined)
    return undefined
  const decision = await guard(ctx)
  if (decision instanceof Response)
    return decision
  if (decision === false)
    return textResponse('Forbidden', 403)
  return undefined
}
