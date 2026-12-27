---
title: "@prunellejs/images & @prunellejs/seo"
description: Build-time AVIF/WebP image optimization, OG shareCard() PNG generation, JSON-LD, sitemaps, and SEO checks; redirects, favicons and self-hosted fonts are prunelle.config.ts keys.
section: plugins
order: 5
---

**Tier: stable**, both packages: a breaking change waits for the next minor release, at most one every two weeks ([tiers](/docs/plugins/ecosystem#tiers)).

## Responsive images & OG `shareCard()` (`@prunellejs/images`)

Add `images()` to `prunelle.config.ts` to compile imported `.png`, `.jpg`, `.webp`, and `.avif` assets into content-hashed AVIF and WebP variants cached in `.prunelle-cache/images/` (imported `.gif` files pass through as-is with their dimensions to preserve animations):

`@prunellejs/images` has two entries: `@prunellejs/images/plugin` holds `images()`, `shareCard()`, `optimizeImageFile()`, `createMarkdownImageResolver()`, `processImage()`, and `createPlaceholder()`, which read files and encode images, so only server code imports it. `@prunellejs/images` holds `<Picture>`, `image()` and the image types, which an island can import and render.

```ts
import { images } from '@prunellejs/images/plugin'
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  site: 'https://example.com',
  plugins: [
    images({
      widths: [320, 640, 960, 1280],
      formats: ['avif', 'webp'],
      card: {
        background: '#130e16',
        color: '#f8f4ee',
        accent: '#e5c068',
      },
    }),
  ],
})
```

WebP variants and JPEG/PNG/WebP/GIF metadata run natively in-process via Bun 1.5's `Bun.Image` SIMD pipeline — no external `magick` binary is required when using `formats: ['webp']` or `processImage()` to WebP. Formats `Bun.Image` does not encode on Linux (such as AVIF) and SVG-to-PNG `shareCard()` rendering fall back to ImageMagick (`magick` on `PATH`, or `rsvg-convert` for SVG). At most half your CPU cores (capped at 8) encode concurrently, each single-threaded with a 512 MiB memory limit and 2-minute timeout so large sites stay within shared CI hosts. Each image is decoded once per format and resized across all widths in a single pass. If encoding fails, Prunelle prints the file, widths, and encoder error, and falls back to the original asset when no variant succeeds.

EXIF orientation is respected automatically: a sideways phone photo reports its displayed width and height, matching its generated variants.

Every image the build ships loses its EXIF, XMP, IPTC and text metadata, so a phone photo does not publish where it was taken or the serial of the camera. This holds for the original file too, when ImageMagick is missing or fails; JPEG, PNG and WebP keep only their orientation. Files under `public/` (or your `publicDir`) are copied as they are, so `prunelle check` warns, in path order, about each JPEG, PNG or WebP there that still carries EXIF, XMP or IPTC: import it from `src/` instead, or strip it with `magick <file> +profile "!icc,*" <file>`.

The ICC colour profile is the one thing kept: a wide-gamut photo (Display P3) stays in its colours in the AVIF and WebP variants. `-strip` would drop it too.

The build prunes `.prunelle-cache/images/` (`pruneCache`, on by default): after a build that prerendered pages, the share cards (`og-`) and Markdown variants (`md-`) no page registered are deleted, while runtime restart-survival card sources (`ogsrc-*.svg`) and the `runtime/` variant cache stay intact, and the cache of imported images keeps only what the build loaded. A build that prerenders nothing leaves the cache alone, since the server reads it. The server holds the cards and Markdown variants it renders at runtime in two in-memory stores, each as large as twice the `og/` or `img/` files the build registered, and at least 256 cards and 4096 variants; the least recently served leaves first, so a flood of unique URLs cannot grow either for ever.

Render responsive images with `<Picture>` or `image()`:

```tsx
import { image, Picture } from '@prunellejs/images'
import hero from '../assets/hero.jpg'

<Picture src={hero} sizes="(min-width: 48rem) 50vw, 100vw" alt="Hero" priority placeholder="blur" />
<img {...image(hero, { sizes: '100vw', placeholder: 'blur' })} alt="Hero" />
```

Set `placeholder: 'blur'` in `images()` to generate a zero-JS ThumbHash `data:image/png;base64,...` blur placeholder (~400–700 B) for every imported image at build time via `Bun.Image#placeholder()`. Passing `placeholder="blur"` on `<Picture>` or `image()` inlines it as `background-image` CSS (merged with any user `style`, 0 B browser JS). For dynamic uploads, call `await createPlaceholder(upload)` from `@prunellejs/images/plugin` and pass the returned data URL as `placeholder={url}`. Non-`data:image/` strings are ignored.

An image the build never sees, such as an upload or a headless CMS's, takes its URL. `<Picture>` lists it at the same `widths` and `formats`, served from `/_img` on this site, and each variant is made the first time a browser asks for it:

```tsx
<Picture src={files.url(user.avatarKey)} alt={user.name} sizes="4rem" />
<Picture src={post.coverUrl} alt={post.coverAlt} sizes="100vw" />
```

```ts
images({ remote: ['https://cms.example.com/uploads/'] })
```

- An upload must be public and a JPEG, PNG, WebP, AVIF or GIF. `@prunellejs/files` hands it over, and replacing it at the same key makes new variants.
- A remote image must sit under a prefix of `remote`. `<Picture>` throws while rendering one that does not, and `/_img` answers 404 to it. The server fetches it without following redirects, gives up after 10 seconds or 25 MB, and keeps the variants without fetching it again, so a changed image needs a new URL. A URL with a query or a fragment is refused (each would be a new image to fetch and keep), so cache-busting goes in the path. The bytes must be a JPEG, PNG, GIF, WebP or AVIF whatever the `Content-Type` says (else 502), and are decoded under limits of 128 megapixels and 16,000 px a side. `/_img` runs 8 resizes at a time and answers 503 with `Retry-After` beyond that, and 429 past 600 requests a minute from one client.
- `/_img` refuses a width or format the app did not declare, so a visitor cannot make the server encode sizes no page uses.
- Variants are written to `.prunelle-cache/images/runtime/`. Once they pass `runtimeCacheBytes` (256 MiB by default), the least recently served are deleted first.

Generate 1200×630 OpenGraph PNG cards at build time:

```tsx
import { shareCard } from '@prunellejs/images/plugin'

const og = shareCard({ title: post.title, badge: 'Release' })
```

To store an upload smaller than it arrives, `processImage(file, { width, height, format, quality, maxBytes, progressive, palette, colors, dither, maxPixels })` from `@prunellejs/images/plugin` fits it in the width and height (never enlarging it), re-encodes it (`'webp'` by default, or `'jpeg'` with optional `maxBytes` byte ceiling and `progressive`, `'png'` with optional `palette`, `colors` 2–256, and `dither`, or `'avif'`) without its EXIF, XMP and IPTC, and returns a `Blob`. It reads JPEG, PNG, GIF, WebP and AVIF only, and refuses with a `prunelle: ` error an image whose header claims more than `maxPixels` (50 million by default, `Infinity` turns the guard off for a trusted source) before decoding a byte, so a small file declaring gigapixels costs nothing. Invalid option values throw a `prunelle: ` error naming the option. JPEG, PNG, WebP, and GIF inputs run natively via `Bun.Image` with no `magick` required; AVIF falls back to `magick` on Linux.

```ts
import { createPlaceholder, processImage } from '@prunellejs/images/plugin'

const avatar = await processImage(upload, { width: 512, height: 512 })
const thumbnail = await processImage(upload, { width: 800, format: 'jpeg', progressive: true, maxBytes: 40_000 })
const blur = await createPlaceholder(upload)
await Bun.write(`uploads/avatars/${user.id}.webp`, avatar)
```

A card on a prerendered page is a file in `og/`. A card on a page rendered per request is served from memory, and its SVG source is saved in the image cache folder (`ogsrc-<slug>-<hash>.svg`, the oldest of more than 1024 removed with their cached PNG), so the URL still answers after a restart without the page being rendered first. Replicas that do not share that folder answer a card only once one of their own requests has rendered its page.

## Metadata & sitemap (`@prunellejs/seo`)

`@prunellejs/seo` inherits top-level `site` from `prunelle.config.ts` and emits `titleTemplate`, canonical URLs, OpenGraph/Twitter tags, `jsonLd()`, `/sitemap.xml`, and a `/robots.txt` that names the sitemap (unless the app serves its own, from `public/robots.txt` or a `robots.txt.ts` route):

```ts
import { seo } from '@prunellejs/seo'

seo({
  name: 'My Site',
  titleTemplate: '%s | My Site',
  description: { en: 'English summary', fr: 'Résumé français' },
  sitemapExclude: ['/admin'],
  extraUrls: async () => ['/docs/getting-started/introduction'],
})
```

The canonical link is the page's path on `site`. A list page past the first keeps its number (`/blog?page=2`), so each page of a paginated list is indexed on its own; every other query parameter, such as `utm_source`, is left out. When `@prunellejs/i18n` is active, `og:locale` and `og:locale:alternate` are emitted per request (mapping BCP 47 tags to `ll_CC`, with optional `locale` overrides as a string or `Record<locale, string>`; a page that sets `export const lang` takes `og:locale` from that language and has no alternate), and `/sitemap.xml` includes `hreflang="x-default"` alongside every locale alternate. `extraUrls` accepts a static array or a synchronous/async function. Past 50,000 URLs, `/sitemap.xml` becomes a sitemap index over `sitemap-1.xml`, `sitemap-2.xml` and so on, 50,000 URLs each, the most one file may hold.

### Redirects, favicons & self-hosted fonts (`prunelle.config.ts`)

These are keys of `defineConfig`, so an app that only redirects needs no `site` and no plugin:

```ts
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  redirects: { '/old-url': '/new-url' },
  favicon: ['src/favicon.svg', 'src/favicon.png'],
  fonts: [
    { family: 'Fraunces', src: '@fontsource/fraunces/files/fraunces-latin-500-normal.woff2', weight: 500 },
  ],
})
```

`redirects` answers `GET` and `HEAD` with `301` unless a target says `{ to, status }`, and a static export expands exact rules across all configured `@prunellejs/i18n` locales into `dist/_redirects`, skipping route patterns. `favicon` copies each file to the site root and links it. `fonts` hashes each file, serves it immutable, writes the `@font-face` stylesheet and preloads each `.woff2`; an entry with `unicodeRange` (`unicode-range` in `@font-face`) is not preloaded unless `preload: true`, and `.otf` files get `format("opentype")`.

Before 0.12 these were options of `seo()`: `prunelle check` warns `[seo/moved-option]` while `seo()` still gets one, and the Web App Manifest of `seo()` is gone (`[seo/removed-manifest]`): `pwa({ manifest })` of [`@prunellejs/pwa`](/docs/plugins/pwa) serves it.

For per-page structured data, pass `jsonLd()` inside `<Head>` (`@context: 'https://schema.org'` is added automatically):

```tsx
import { jsonLd } from '@prunellejs/seo'
import { Head } from 'prunelle'

<Head>
  <title>{post.title}</title>
  {jsonLd({ '@type': 'Article', headline: post.title })}
</Head>
```

### `prunelle check` SEO validations

When `@prunellejs/seo` is enabled, `prunelle check` warns with file, line, and fix on the items below. The title, description, `noindex` and share-image checks read the `<Head>` of the route, of its layouts and of the components they render, found through its imports (relative paths and tsconfig aliases) and followed down; a component that is imported but not rendered does not count. The routes and layouts are the ones `prunelle build` reads, and the files are parsed with `oxc-parser`.

- Missing `site` (`[seo/missing-site]`)
- Pages without a `<title>` or meta description (`[seo/missing-title]`, `[seo/missing-description]`)
- Titles over 60 characters or descriptions over 160 characters (`[seo/long-title]`, `[seo/long-description]`)
- Duplicate titles or descriptions across static or prerendered pages (`[seo/duplicate-title]`, `[seo/duplicate-description]`); HTML files shipped as they are from `public/` are no pages of the app and are left out
- Non-prerendered `noindex` routes still included in the sitemap (`[seo/noindex-in-sitemap]`); prerendered `noindex` pages are automatically omitted from `sitemap.xml`
- Missing share image (`og:image` / `seo({ image })`) when `site` is set, on a route not marked `noindex` (`[seo/missing-image]`)
- A `seo({ image })` path with no file in `publicDir` (`[seo/missing-image-file]`)
