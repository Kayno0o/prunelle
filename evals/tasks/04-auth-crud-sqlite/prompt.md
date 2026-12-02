# Task 04: Authenticated Notes CRUD with SQLite & UI

Build an authenticated personal notes app using `@prunellejs/auth`, `@prunellejs/ui`, and `bun:sqlite`.

## Requirements

1. **Authentication (`src/auth.ts` & `prunelle.config.ts`)**:
   - Create `auth = createAuth({ store: sqliteAuthStore(dbPath), requireEmailVerification: false, secret: process.env.AUTH_SECRET ?? 'dev-auth-secret-at-least-32-bytes-long!' })` using `sqliteAuthStore` from `@prunellejs/auth/sqlite`.
   - Use a configurable DB path (e.g. `process.env.NOTES_DB ?? './data/app.sqlite'`, ensuring the parent directory exists before opening SQLite). Resolve a relative path against the app folder (for instance from `import.meta.dir`), never the working directory: the grader serves the built app from another folder.
   - The `app` template already ships `src/auth.ts`, `src/mail.ts`, `/login`, `/dashboard` and `tests/app.test.ts`, and dashboard notes kept with `@prunellejs/db` (`src/db.ts`, `src/actions/notes.ts`, `db/`); change or delete whatever no longer fits the notes app, so `bun test` passes.
   - Register both `ui({ grammar: 'editorial' })` (from `@prunellejs/ui/plugin`) and `auth` in `prunelle.config.ts`.

2. **SQLite Notes Store (`src/db.ts`)**:
   - Use `Database` from `bun:sqlite` to create a `notes(id, user_id, title, body, created_at)` table.
   - Provide user-scoped CRUD helpers (`listNotes(userId)`, `createNote(userId, title, body)`, `deleteNote(userId, id)`).

3. **Routes & Guard**:
   - `src/routes/login.tsx` and `src/routes/signup.tsx`: Accessible `@prunellejs/ui` forms posting to `/auth/signin` and `/auth/signup`.
   - `src/routes/notes/_middleware.ts`: Protect `/notes` with `export default auth.guard({ redirectTo: '/login' })`.
   - `src/routes/notes/index.tsx`: Server-rendered notes list for `locals.user`, a create-note `<form method="post">` backed by a Prunelle `action()` accepting `title` and `body` fields, delete buttons backed by an `action()`, and a sign-out button posting to `/auth/signout`.
   - Protect create/delete note actions via `src/routes/notes/_actions.ts` or by checking `ctx.locals.user` (returning `ctx.deny(401, 'Unauthorized')` if unauthenticated).

4. **Automated Tests (`tests/notes.test.ts`)**:
   - Use `testApp({ root: '.' })` to test: unauthenticated redirect from `/notes` to `/login`, signup, creating a note, listing the note, and signing out.

5. **Verification**:
   - `prunelle check`, `prunelle build --analyze --max-js 20kb`, and `bun test` all pass.
