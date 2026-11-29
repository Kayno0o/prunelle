// Public types and error class for `@prunellejs/files`.

import type { PrunellePlugin } from 'prunelle/config'

export type FilesErrorCode =
  | 'INVALID_KEY'
  | 'EMPTY_FILE'
  | 'FILE_TOO_LARGE'
  | 'DISALLOWED_MIME'
  | 'UNKNOWN_MIME'
  | 'INVALID_TTL'
  | 'INVALID_CONFIG'
  | 'STORE_ERROR'

/** Structured error thrown by `@prunellejs/files` with an HTTP-aligned `status` and machine-readable `code`. */
export class FilesError extends Error {
  readonly code: FilesErrorCode
  readonly status: number

  constructor(code: FilesErrorCode, message: string, status: number) {
    super(message)
    this.name = 'FilesError'
    this.code = code
    this.status = status
  }
}

export type FileInput = File | Blob | Uint8Array | ArrayBuffer

export type TtlInput = number | string

export interface FileMetadata {
  readonly key: string
  readonly contentType: string
  readonly size: number
  readonly etag: string
  readonly public: boolean
  readonly updatedAt: number
}

export interface StoredFile extends FileMetadata {
  readonly bytes: Uint8Array
}

export interface FilePutRecord {
  readonly key: string
  readonly bytes: Uint8Array
  readonly contentType: string
  readonly etag: string
  readonly public: boolean
  readonly updatedAt: number
}

export interface FileStore {
  readonly kind?: 'memory' | 'disk' | 's3' | string | undefined
  put(record: FilePutRecord): Promise<void> | void
  get(key: string): Promise<StoredFile | undefined> | StoredFile | undefined
  stat(key: string): Promise<FileMetadata | undefined> | FileMetadata | undefined
  delete(key: string): Promise<boolean> | boolean
  list(prefix?: string): Promise<readonly FileMetadata[]> | readonly FileMetadata[]
  deleteWhere?(prefix: string): Promise<number> | number
}

/** Structural subset of `Bun.S3File` used by `s3Files()` so tests can supply an in-memory mock without network I/O. */
export interface S3FileLike {
  exists(): Promise<boolean>
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
  write(data: Uint8Array | string, options?: { type?: string }): Promise<number>
  delete(): Promise<void>
}

/** Structural subset of `Bun.S3ListObjectsResponse` used by `s3Files()`. */
export interface S3ListResultLike {
  contents?: ReadonlyArray<{
    key: string
    size?: number
    eTag?: string
    lastModified?: string
  }> | undefined
  isTruncated?: boolean | undefined
  nextContinuationToken?: string | undefined
}

/** Structural subset of `Bun.S3Client` used by `s3Files()`. */
export interface S3ClientLike {
  file(path: string, options?: { type?: string }): S3FileLike
  list(input?: {
    prefix?: string
    continuationToken?: string
    maxKeys?: number
  } | null): Promise<S3ListResultLike>
  delete(path: string): Promise<void>
}

export interface S3FilesOptions {
  /** S3 bucket name (falls back to `S3_BUCKET` / `AWS_BUCKET`). */
  bucket?: string | undefined
  /** AWS/S3 region (falls back to `S3_REGION` / `AWS_REGION`). */
  region?: string | undefined
  /** S3-compatible endpoint URL (e.g. Cloudflare R2, MinIO, Scaleway). */
  endpoint?: string | undefined
  /** Access key ID (falls back to `S3_ACCESS_KEY_ID` / `AWS_ACCESS_KEY_ID`). */
  accessKeyId?: string | undefined
  /** Secret access key (falls back to `S3_SECRET_ACCESS_KEY` / `AWS_SECRET_ACCESS_KEY`). */
  secretAccessKey?: string | undefined
  /** Optional temporary session token. */
  sessionToken?: string | undefined
  /** Optional prefix prepended to every object inside the bucket. */
  prefix?: string | undefined
  /** Optional `S3Client` override (defaults to `new Bun.S3Client(...)`). */
  client?: S3ClientLike | undefined
}

export interface PutFileOptions {
  /** Key prefix (e.g. `'avatars/user-42'`). Ignored when `key` is set explicitly. */
  prefix?: string | undefined
  /** Explicit normalized storage key. Generated with a random ID when omitted. */
  key?: string | undefined
  /** Original filename used only to derive a sanitized stem for generated keys; never trusted for MIME detection. */
  filename?: string | undefined
  /** Serve publicly at `files.url(key)` without a signature (defaults to `createFiles({ defaultPublic })`, which is `false`). */
  public?: boolean | undefined
  /** Maximum file size in bytes for this upload. */
  maxSize?: number | undefined
  /** Allowed detected MIME types or wildcards (e.g. `['image/*', 'application/pdf']`). */
  allow?: readonly string[] | undefined
  /** Allow 0-byte uploads (default: `false`). */
  allowEmpty?: boolean | undefined
}

export interface FilesOptions {
  /** Storage backend (`diskFiles(dir)`, `s3Files(opts)`, or `memoryFiles()`). Defaults to `memoryFiles()`. */
  store?: FileStore | undefined
  /** Route prefix where files are served (default: `'/files'`). */
  basePath?: string | undefined
  /** HMAC-SHA256 signing secret for private URLs (defaults to `FILES_SECRET`, then `AUTH_SECRET`, or an ephemeral dev secret). Must be >= 32 UTF-8 bytes in production. */
  secret?: string | undefined
  /** Default maximum file size in bytes (falls back to `PrunelleConfig.maxRequestBodySize`, then 10 MiB). */
  maxSize?: number | undefined
  /** Default allowed detected MIME types or wildcards (default: PNG, JPEG, WebP, GIF, AVIF, PDF). */
  allow?: readonly string[] | undefined
  /** Default visibility when `put()` omits `public` (default: `false`, private by default). */
  defaultPublic?: boolean | undefined
  /** `Cache-Control` header for public files (default: `'public, max-age=31536000, immutable'`). */
  publicCacheControl?: string | undefined
  /** `Cache-Control` header for private / signed URL responses (default: `'private, no-store'`). */
  privateCacheControl?: string | undefined
  /** Allow `memoryFiles()` in `NODE_ENV=production` without failing `requires()` (default: `false`). */
  allowMemoryInProd?: boolean | undefined
  /** Clock function returning milliseconds since epoch (primarily for deterministic tests). */
  now?: (() => number) | undefined
}

export interface Files extends PrunellePlugin {
  readonly store: FileStore
  readonly basePath: string
  /** Validate, sniff real MIME type, and store an uploaded file. Returns its normalized key. */
  put(input: FileInput, options?: PutFileOptions): Promise<string>
  /** Retrieve a stored file and its metadata by key, or `undefined` when missing. */
  get(key: string): Promise<StoredFile | undefined>
  /** Retrieve file metadata without reading bytes, or `undefined` when missing. */
  stat(key: string): Promise<FileMetadata | undefined>
  /** List metadata for all stored files, optionally filtered to a normalized key prefix. */
  list(prefix?: string): Promise<readonly FileMetadata[]>
  /** Delete one file by key (idempotent). Returns `true` if a file was removed. */
  delete(key: string): Promise<boolean>
  /** Delete all files under a non-empty normalized prefix (e.g. `'users/42'` for RGPD erasure). Returns the count deleted. */
  deleteWhere(prefix: string): Promise<number>
  /** Public serving path for `key` (`${basePath}/${encodeKeySegments(key)}`). */
  url(key: string): string
  /** Time-limited HMAC-SHA256 signed URL for a private file (`ttl` in seconds or `'30s'` / `'10m'` / `'1h'` / `'7d'`). */
  signedUrl(key: string, ttl: TtlInput): string
  /** Verify a signed URL's expiry and HMAC signature in constant time. */
  verifySignedUrl(key: string, exp: string | number | null | undefined, sig: string | null | undefined): boolean
}
