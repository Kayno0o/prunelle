# Benchmark: prunelle, kay v1, Solid, SolidStart, Svelte, SvelteKit, Astro, Next.js and Nuxt

- AMD Ryzen 5 7600 6-Core Processor, 12 threads
- Bun 1.4.5, Chromium 156.0.8078.4 headless
- prunelle 0.12.1, kay 1.112.2, solid-js 1.9.17, @solidjs/start 2.2.5, svelte 5.57.1, @sveltejs/kit 3.5.2, astro 7.3.8, next 16.4.6, nuxt 4.6.2
- run on 2026-12-17, each value the median of 3 runs

Every app renders the same markup from the same data, checked before measuring, table rows included. prunelle is `bench-app`, served by its own server. kay, Solid and Svelte run behind Elysia, and Astro, Nuxt, SolidStart and SvelteKit through their own request handlers, Next through its Node request handler on a local port, each behind the harness's compression. Bold is the best of a row, the factor how far a value is from it. Reproduce with `bun run bench:compare`.

Full frameworks: prunelle, kay v1, SolidStart, SvelteKit, Astro, Next.js, Nuxt. Bare libraries: Solid, Svelte, a compiler and a runtime with no router, no server and no build of their own, so the harness adds the page shell and the server. Read a library's figures against a framework's with that in mind, and SolidStart and SvelteKit are the framework counterparts of Solid and Svelte.

The harness and every app are public in [`bench-compare/`](https://github.com/Kayno0o/prunelle/tree/main/bench-compare) of https://github.com/Kayno0o/prunelle: if you use one of these frameworks and your app could be written better, send the change.

## Compression

Bytes are counted as they cross the network, from the response each page load received, not recompressed afterwards. prunelle sends build files as brotli 11 and a page rendered per request as zstd 3; the harness gives the other apps the same, so no app is judged on a level only another was tuned for. JS sent is the sum of the script responses of the page, and HTML sent its document, both in the encoding of the row below them.

## Build

A clean production build of each app, run 3 times before anything else is timed, the wall time the median, each tool's caches removed first. kay is built as `kay build` runs it, `kay check` included, and with `--no-check`; `prunelle build` runs no check, `prunelle check` being a command of its own; Next's build type-checks the app as it goes. Output is what the build deploys, server and client, without the dependencies it runs on, source maps and the precompressed copies prunelle and kay write beside their files.

|  | prunelle | kay | kay --no-check | solid | solidstart | svelte | sveltekit | astro | next | nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| build time | **0.12 s** | 0.90 s (7.68x) | 0.74 s (6.39x) | 0.24 s (2.08x) | 2.93 s (25.15x) | 0.13 s (1.13x) | 1.12 s (9.60x) | 0.89 s (7.64x) | 2.94 s (25.18x) | 2.66 s (22.84x) |
| output (raw) | 43.3 KB (2.08x) | 201.1 KB (9.68x) | 201.1 KB (9.68x) | **20.8 KB** | 514.6 KB (24.77x) | 59.4 KB (2.86x) | 506.5 KB (24.38x) | 479.1 KB (23.06x) | 1044.0 KB (50.25x) | 2295.6 KB (110.49x) |
| output files | 9 | 34 | 34 | 1 | 18 | 1 | 47 | 19 | 105 | 133 |

What is counted:

- prunelle: `bench-app/dist`, its client bundle and its prerendered pages. Its server is not bundled: Bun runs the app's sources.
- kay: `.kay/client/dist` and `.kay/client/pages`. Solid and Svelte: `dist`, the browser bundle `Bun.build` writes; their server code is compiled in memory as the server starts.
- SolidStart: `.output`, the Nitro server and its public assets. SvelteKit: `dist`, what its Node adapter writes, client and server.
- Astro: `dist`, its server entry and its client assets. Next: `.next` without `cache`, `diagnostics`, `types` and the build traces and file lists; its server needs `next` from `node_modules` to run. Nuxt: `.output`, the Nitro server with the dependencies it traced, and `public`.

## Server rendering

The products page (layout, 500 products, one counter) rendered in-process through the app's request handler, measured by mitata. The request carries no Accept-Encoding and no cache header, so every sample renders the page: no compressed or cached response is reused. Next is left out: it serves only through its own HTTP server, so its renders would carry a socket round trip the others never pay.

|  | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| renders/s | **7,215** | 2,883 (2.50x) | 1,347 (5.36x) | 331 (21.82x) | 2,798 (2.58x) | 745 (9.68x) | 1,373 (5.26x) | 427 (16.89x) |
| mean (ms) | **0.1** | 0.3 (2.50x) | 0.7 (5.36x) | 3.0 (21.82x) | 0.4 (2.58x) | 1.3 (9.68x) | 0.7 (5.26x) | 2.3 (16.89x) |
| p50 (ms) | **0.1** | 0.3 (2.88x) | 0.6 (5.81x) | 2.3 (23.92x) | 0.3 (2.78x) | 1.0 (10.30x) | 0.5 (5.44x) | 1.7 (17.83x) |
| p99 (ms) | **0.5** | 0.8 (1.60x) | 2.8 (5.37x) | 11.1 (21.37x) | 1.1 (2.10x) | 5.1 (9.79x) | 3.7 (7.13x) | 8.9 (17.22x) |

## Products page in Chromium

Medians of fresh loads with an empty cache: Chromium's main-thread time up to network idle, hydration in script and the first render in style and layout. DOMContentLoaded is left out: it swings between about 25 and 70 ms across identical loads of the same app.

|  | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| JS sent | **3.5 KB** | 10.0 KB (2.85x) | 7.4 KB (2.11x) | 30.6 KB (8.73x) | 20.0 KB (5.73x) | 33.7 KB (9.64x) | 7.8 KB (2.23x) | 112.5 KB (32.15x) | 68.7 KB (19.63x) |
| JS sent, encoding | br | br | br | br | br | br+identity | br | br | br |
| JS decoded | **8.3 KB** | 27.7 KB (3.34x) | 20.8 KB (2.50x) | 96.9 KB (11.67x) | 59.4 KB (7.15x) | 94.3 KB (11.36x) | 21.0 KB (2.53x) | 446.7 KB (53.80x) | 197.8 KB (23.83x) |
| JS files | 3 | 2 | 1 | 5 | 1 | 12 | 3 | 6 | 6 |
| HTML sent | **9.7 KB** | 10.1 KB (1.04x) | 23.2 KB (2.38x) | 25.9 KB (2.67x) | 18.8 KB (1.93x) | 19.2 KB (1.97x) | 12.1 KB (1.25x) | 26.0 KB (2.68x) | 24.2 KB (2.49x) |
| HTML sent, encoding | zstd | zstd | zstd | zstd | zstd | zstd | zstd | zstd | zstd |
| HTML decoded | **85.3 KB** | 85.9 KB (1.01x) | 171.8 KB (2.01x) | 200.6 KB (2.35x) | 138.7 KB (1.63x) | 135.2 KB (1.58x) | 90.4 KB (1.06x) | 333.0 KB (3.90x) | 143.9 KB (1.69x) |
| script (ms) | 0.9 (1.72x) | **0.5** | 15.7 (31.34x) | 6.5 (13.00x) | 20.8 (41.47x) | 8.6 (17.03x) | 1.6 (3.21x) | 20.1 (39.96x) | 6.1 (12.09x) |
| style (ms) | 7.0 (1.17x) | 6.6 (1.11x) | **6.0** | 6.0 (1.01x) | 6.5 (1.09x) | 6.1 (1.02x) | 6.5 (1.09x) | 6.6 (1.10x) | 6.6 (1.10x) |
| layout (ms) | 28.1 (1.04x) | 27.8 (1.03x) | **27.0** | 32.9 (1.22x) | 27.4 (1.02x) | 35.4 (1.31x) | 27.2 (1.01x) | 28.1 (1.04x) | 27.4 (1.02x) |
| JS heap | **866.9 KB** | 922.7 KB (1.06x) | 3028.0 KB (3.49x) | 3842.4 KB (4.43x) | 3203.3 KB (3.70x) | 3410.6 KB (3.93x) | 1204.4 KB (1.39x) | 4069.4 KB (4.69x) | 3748.9 KB (4.32x) |

## Table page in Chromium

|  | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| JS sent | **6.4 KB** | 12.1 KB (1.89x) | 7.4 KB (1.15x) | 15.3 KB (2.39x) | 20.0 KB (3.13x) | 33.9 KB (5.30x) | 8.7 KB (1.36x) | 113.4 KB (17.72x) | 64.9 KB (10.14x) |
| JS sent, encoding | br | br | br | br | br | br+identity | br | br | br |
| JS decoded | **15.2 KB** | 32.8 KB (2.16x) | 20.8 KB (1.37x) | 40.3 KB (2.66x) | 59.4 KB (3.91x) | 94.8 KB (6.25x) | 23.1 KB (1.52x) | 449.2 KB (29.61x) | 186.7 KB (12.31x) |
| JS files | 3 | 2 | 1 | 5 | 1 | 12 | 3 | 6 | 6 |
| HTML sent | 0.7 KB (1.50x) | 1.0 KB (2.21x) | 0.7 KB (1.57x) | 0.9 KB (1.83x) | **0.5 KB** | 0.9 KB (1.92x) | 2.8 KB (5.87x) | 2.0 KB (4.36x) | 0.9 KB (1.94x) |
| HTML sent, encoding | zstd | zstd | zstd | zstd | zstd | zstd | zstd | zstd | zstd |
| HTML decoded | 1.4 KB (1.54x) | 2.0 KB (2.25x) | 1.3 KB (1.48x) | 1.7 KB (1.98x) | **0.9 KB** | 2.3 KB (2.57x) | 6.4 KB (7.33x) | 6.2 KB (7.06x) | 2.1 KB (2.44x) |
| script (ms) | **0.8** | 1.6 (1.94x) | 2.8 (3.26x) | 5.2 (6.17x) | 5.1 (5.97x) | 5.1 (6.08x) | 2.8 (3.30x) | 14.0 (16.51x) | 5.1 (6.05x) |
| style (ms) | 0.5 (2.49x) | 0.3 (1.55x) | 0.2 (1.01x) | **0.2** | 0.2 (1.09x) | 0.3 (1.34x) | 0.3 (1.25x) | 0.3 (1.35x) | 0.2 (1.23x) |
| layout (ms) | 2.4 (1.25x) | 2.7 (1.39x) | **1.9** | 3.0 (1.55x) | 2.1 (1.10x) | 2.7 (1.40x) | 2.5 (1.31x) | 2.5 (1.28x) | 2.7 (1.39x) |
| JS heap | **889.9 KB** | 1344.0 KB (1.51x) | 1637.9 KB (1.84x) | 1794.0 KB (2.02x) | 1704.9 KB (1.92x) | 2154.3 KB (2.42x) | 1636.7 KB (1.84x) | 2619.9 KB (2.94x) | 2019.2 KB (2.27x) |

## Table operations

The js-framework-benchmark keyed operations, median ms over fresh pages: from the click until the DOM holds the result and is laid out, paint excluded. The result is checked after every microtask, then every task, so a frame Chromium renders in between is never counted.

| operation | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| create 1,000 rows | 30.4 (1.18x) | 32.0 (1.25x) | 29.8 (1.16x) | **25.7** | 34.8 (1.35x) | 30.5 (1.18x) | 27.6 (1.07x) | 35.1 (1.37x) | 36.2 (1.41x) |
| replace 1,000 rows | **24.2** | 25.7 (1.06x) | 25.8 (1.06x) | 30.6 (1.27x) | 28.3 (1.17x) | 29.3 (1.21x) | 34.8 (1.44x) | 41.6 (1.72x) | 28.1 (1.16x) |
| update every 10th row | 3.2 (1.13x) | 3.4 (1.20x) | 3.1 (1.09x) | **2.8** | 3.0 (1.09x) | 3.2 (1.14x) | 2.8 (1.02x) | 5.0 (1.79x) | 3.7 (1.32x) |
| select row | **0.2** | 0.3 (1.50x) | 0.3 (1.50x) | 0.4 (2.00x) | 1.0 (5.00x) | 0.8 (4.00x) | 0.4 (2.00x) | 1.4 (7.00x) | 0.7 (3.50x) |
| swap rows | 2.2 (1.05x) | 2.6 (1.21x) | 2.3 (1.10x) | **2.1** | 2.3 (1.10x) | 2.5 (1.21x) | 2.3 (1.10x) | 30.2 (14.40x) | 2.6 (1.26x) |
| remove row | **2.0** | 2.2 (1.07x) | 2.1 (1.05x) | 2.3 (1.12x) | 3.0 (1.46x) | 2.9 (1.39x) | 2.1 (1.00x) | 4.2 (2.05x) | 4.9 (2.39x) |
| create 10,000 rows | **278** | 312 (1.12x) | 288 (1.03x) | 281 (1.01x) | 295 (1.06x) | 322 (1.16x) | 301 (1.08x) | 429 (1.54x) | 315 (1.13x) |
| append 1,000 rows | **22.3** | 29.0 (1.31x) | 32.8 (1.47x) | 25.6 (1.15x) | 28.3 (1.27x) | 30.6 (1.38x) | 27.9 (1.25x) | 32.1 (1.44x) | 27.3 (1.23x) |
| clear 1,000 rows | **2.5** | 3.0 (1.20x) | 2.7 (1.08x) | 3.3 (1.30x) | 3.3 (1.30x) | 3.5 (1.42x) | 2.9 (1.14x) | 5.3 (2.10x) | 5.2 (2.06x) |
