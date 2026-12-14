---
title: "@prunellejs/files"
description: Zero-dependency file upload storage on local disk or Bun S3Client with magic-byte sniffing, HMAC signed URLs, traversal hardening, and RGPD erasure.
section: plugins
order: 12
---

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/files` handles file uploads, validated serving, time-limited private downloads, and RGPD prefix deletion with **zero external dependencies** — supporting local disk, Bun's native `Bun.S3Client`, and an in-memory store for tests.

## Setup

`createFiles()` returns a single object that is both the `PrunellePlugin` (registered in `prunelle.config.ts`) and the handle your routes and server actions import:

```ts
// src/files.ts
import { createFiles, diskFiles } from '@prunellejs/files'

export const files = createFiles({
  store: diskFiles('./data/uploads'),
  allow: ['image/*', 'application/pdf'],
  maxSize: 5 * 1024 * 1024,
})
```

Register `files` in `prunelle.config.ts`:

```ts
// prunelle.config.ts
import { defineConfig } from 'prunelle/config'
import { files } from './src/files'

export default defineConfig({
  plugins: [files],
})
```

| Option | Default | Purpose |
| :--- | :--- | :--- |
| `store` | `memoryFiles()` | Storage backend: `diskFiles(dir)`, `s3Files(opts)`, or `memoryFiles()`. |
| `allowMemoryInProd` | `false` | Opt-in escape hatch; otherwise `requires()` refuses `memoryFiles()` in `NODE_ENV=production`. |
| `basePath` | `'/files'` | Serving route prefix (`GET /files/*key`). |
| `secret` | `FILES_SECRET` → `AUTH_SECRET` | HMAC-SHA256 signing key for private `signedUrl()` links. Must be at least **32 UTF-8 bytes** in production (enforced by `requires()`); ephemeral outside production. |
| `maxSize` | `maxRequestBodySize` or `10 MiB` | Default upload size cap in bytes; exceeded uploads throw `FilesError('FILE_TOO_LARGE', ..., 413)`. |
| `allow` | `['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'application/pdf']` | Allowed detected MIME types or wildcards (`'image/*'`, `'*/*'`). |
| `defaultPublic` | `false` | Default visibility when `put()` omits `public` (**private by default**). |
| `publicCacheControl` | `'public, max-age=31536000, immutable'` for a generated key, `'public, no-cache'` for a key you chose | `Cache-Control` header sent on public file responses. Set it and it applies to every public file. |
| `privateCacheControl` | `'private, no-store'` | `Cache-Control` header sent on signed private file responses. |
| `userPrefix` | `undefined` | Opt-in per-user key prefix (`'users'` → `'users/<userId>'`, or `(userId) => string`). Registers with `USER_DATA_SERVICE` so `@prunellejs/auth` includes the user's files in account exports (`data.files`) and erases them on account deletion. |

<Callout title="Server runtime required" tone="note">
`prunelle build --static` refuses builds when `@prunellejs/files` is registered because uploads, time-limited signed private URLs, and deletions require a running server.
</Callout>

## Storage backends

Three backends implement `FileStore`:

- **`diskFiles(dir)`**: Async local disk backend (`node:fs/promises` + streamed responses). Relative paths resolve against the app root (`api.root`) when mounted through `createFiles()` (falling back to `process.cwd()` standalone), while absolute paths stay unchanged. Stores object bytes under `<dir>/objects/<key>` and JSON metadata under `<dir>/meta/<key>.json` (metadata files are never served directly and cannot collide with object keys). Every operation enforces `isInside()`, symlink-chain checks, and `O_NOFOLLOW` so a crafted key or symlink can never escape `dir`.
- **`s3Files(options)`**: Built directly on Bun's native `Bun.S3Client` (instantiated lazily on the first store operation) — works with AWS S3, Cloudflare R2, MinIO, Scaleway, or an injected `client` (`S3ClientLike`) in tests. Bun's S3 client writes no `x-amz-meta-*` metadata and has no batch delete, so a file is one object, `blobs/<key>/<version>`, whose version name holds its metadata (type, size, ETag, visibility, update time). One request writes bytes and metadata together, so a failed overwrite leaves the old file whole. `list()` is one listing with no read per file, `deleteWhere()` one listing and one `DELETE` per file with no existence probe, and a file is looked up with one listing, then streamed, so `open()`, `get()` and `stat()` each cost a listing request on top of the read. An overwrite writes the new version and then removes the older ones. Two writes to one key at the same moment can leave the loser's object behind: the next read or write of the key removes every version but the newest. Files written by 0.11 (`objects/<key>` with a `meta/<key>.json` sidecar) still read, list, overwrite and erase: the store looks for them once, and a bucket with none pays no more for it (a probe that fails is asked again on the next call, and a `put()` runs it before it writes, so a failed probe leaves no version behind). A `put()` whose object key, the prefix, `blobs/` and the version name included, passes S3's 1024 bytes fails with `FilesError('INVALID_KEY', ..., 400)` before any request. They move to the new layout when rewritten, and there is no bulk migration. Pass `redirect: true` (or a number of seconds, default 60) to answer a request with a redirect to a presigned URL so the bytes skip the server: the response then carries S3's headers and not `nosniff`, and the link works for anyone holding it until it expires, so a PDF, SVG, HTML or XML file is still served by the app.

```ts
import { createFiles, s3Files } from '@prunellejs/files'

export const files = createFiles({
  store: s3Files({
    bucket: process.env.S3_BUCKET!,
    region: process.env.S3_REGION ?? 'fr-par',
    endpoint: process.env.S3_ENDPOINT,
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    prefix: 'uploads',
  }),
})
```

- **`memoryFiles()`**: In-memory store suited for local development and `testApp()` suites. Refused automatically in production via `requires()` unless `allowMemoryInProd: true`.

## Uploading with magic-byte sniffing (`put()`)

`files.put()` accepts `File | Blob | Uint8Array | ArrayBuffer` and never trusts the client's `Content-Type` header or filename extension. It inspects magic bytes (`sniffMime`) to detect PNG, JPEG, GIF, WebP, AVIF, PDF, ZIP, GZIP, MP4, WebM, MP3, OGG, WAV, ICO, SVG, HTML/XML, and plain UTF-8 text. Text that is JSON or CSV is told apart as `application/json` and `text/csv`, and a zip whose `[Content_Types].xml` names a Word, Excel or PowerPoint main part as `.docx`, `.xlsx` or `.pptx`; a zip that only has the folder names stays `application/zip`. A refined type also matches the broader type it was refined from, so an `allow` of `text/plain` or `application/zip` still takes them, and a JSON file matches an `allow` naming `application/json` or `application/*`. JSON over 1 MiB is not parsed and stays `text/plain`, so an `allow` of only `application/json` refuses a large JSON file:

```ts
// Inside a server action or API route
const key = await files.put(uploadedFile, {
  prefix: `users/${user.id}/avatars`,
  public: false,
  maxSize: 2 * 1024 * 1024,
  allow: ['image/png', 'image/jpeg', 'image/webp', 'image/avif'],
})
```

Every upload enforces:

- **Empty-file check**: 0-byte inputs fail with `FilesError` (`400`) unless `allowEmpty: true`.
- **Size limit**: Inputs larger than `maxSize` fail with `FilesError('FILE_TOO_LARGE', ..., 413)`.
- **MIME allowlist**: Unrecognized or disallowed magic bytes fail with `FilesError` (`415`).
- **Traversal defense & key rules**: `../`, `..\`, leading `/`, backslashes, NUL/control characters, `.` / `..` segments, segments longer than 240 UTF-8 bytes, and single- or multi-encoded `%2e%2e`, `%252e%252e`, `%2f`, `%5c`, `%00` are rejected everywhere across `put()`, `get()`, `stat()`, `list()`, `delete()`, `deleteWhere()`, and HTTP serving. Keys that collide with an existing key's directory or metadata path (e.g. `col` and `col/b`, or `m` and `m.json/x`) fail with `FilesError` (`409`) before anything is written on both `memoryFiles()` and `diskFiles()`.

Read and inspect stored objects programmatically with `await files.get(key)`, `await files.stat(key)`, and `await files.list(prefix?)`.

## Public URLs, expiring HMAC signed URLs & hardened serving

Files are private by default (`defaultPublic: false`):

- **`files.url(key)`**: Returns `/files/<encodedKey>`. Public files serve directly; requesting a private file without a valid signature returns `403`, and so does a key that does not exist, so an anonymous visitor cannot tell the two apart. A valid signature on a missing key gets the `404`.
- **`files.signedUrl(key, ttl)`**: Returns `/files/<encodedKey>?exp=<unix>&sig=<hmac>`, accepting seconds or duration strings (`'30s'`, `'10m'`, `'1h'`, `'7d'`). The signature is an HMAC-SHA256 under a key derived from your secret for file URLs alone (`deriveKey('files-url')`), so the same secret signing something else can never forge one. Signatures are verified in constant time; missing, tampered, or expired links return `403`. A link minted by an earlier version stops working after the upgrade: mint it again, they are short-lived:

```ts
const downloadUrl = files.signedUrl(key, '15m')
```

The mounted `GET ${basePath}/*key` handler automatically sets:

- `Content-Type` from the sniffed MIME type and `X-Content-Type-Options: nosniff`
- `ETag` and conditional `If-None-Match` (`304 Not Modified`)
- `Accept-Ranges: bytes`: one `Range: bytes=a-b` gets `206 Partial Content` with `Content-Range`, a range past the end `416`, and several ranges or an `If-Range` that is not the file's ETag get the whole file
- `Cache-Control` (`private, no-store` for private/signed responses; for public files, immutable for a year under a key `put()` generated, and `public, no-cache` (revalidated by ETag) under a key you passed, since you may overwrite it)
- One store lookup per request, with the body streamed from `diskFiles()` and `s3Files()` rather than read into memory (`HEAD` requests use `stat()` alone and never open a body stream). A custom `FileStore` may add `open(key)` for the same; without it the server calls `get()` once. The `open()` result may also carry `slice({ start, end })`, the inclusive byte range a `206` needs: `diskFiles()` seeks straight to it, and a store without it has the range cut from `body()`.
- **Active-content hardening**: `Content-Disposition: attachment` and `Content-Security-Policy: default-src 'none'; sandbox` whenever serving active formats (`application/pdf`, `image/svg+xml`, `text/html`, `application/xhtml+xml`, `text/xml`, `application/xml`) so uploaded PDFs, SVGs or HTML files can never execute scripts on your origin. `diskFiles()` writes each object and its metadata with mode `0600`, so other users of the machine cannot read them.

## RGPD erasure (`delete()`, `deleteWhere()` & `userPrefix`)

Store user files under a per-user prefix and set `userPrefix` in `createFiles()` so [`@prunellejs/auth`](/docs/plugins/auth) automatically includes the user's file metadata in `auth.exportUser()` (`data.files`) and erases every uploaded file in `auth.deleteUser()`:

```ts
export const files = createFiles({
  store: diskFiles('./data/uploads'),
  userPrefix: 'users', // maps userId -> `users/${userId}` (or pass `(userId) => ...`)
})
```

You can also erase files directly at any time:

```ts
await files.delete(singleKey)                  // Idempotent single-file delete
await files.deleteWhere(`users/${user.id}`)    // Segment-boundary prefix erasure
```

`deleteWhere(prefix)` matches on path-segment boundaries only, so deleting `'users/42'` never touches `'users/420'`. It also removes an object whose metadata never got written (a crash between the two writes), which `list()` cannot show. A `put()` whose metadata write fails removes the object it just stored.
