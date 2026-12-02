import type { StandardSchemaV1 } from 'prunelle/server'
import { action } from 'prunelle/server'
import { db } from '../db'

const noteSchema: StandardSchemaV1<{ body: string }> = {
  '~standard': {
    version: 1,
    vendor: 'prunelle',
    // Read by prunelle check, and by the page, which gets `required` and `maxlength` on the field from it.
    jsonSchema: { input: () => ({ type: 'object', properties: { body: { type: 'string', minLength: 1, maxLength: 2000 } }, required: ['body'] }) },
    validate(raw: unknown) {
      const body = String((raw as { body?: unknown })?.body ?? '').trim()
      if (body === '' || body.length > 2000)
        return { issues: [{ message: 'Write a note of 1 to 2000 characters', path: ['body'] }] }
      return { value: { body } }
    },
  },
}

export const addNote = action(noteSchema, async ({ body }, ctx) => {
  const user = ctx.locals.user
  if (!user)
    return ctx.deny(401, 'Sign in to write a note')
  await db.sql`insert into notes (user_id, body, created_at) values (${user.id}, ${body}, ${Date.now()})`
  return ctx.redirect('/dashboard')
})
