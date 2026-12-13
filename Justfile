# prunelle task runner recipes (`just` or `j`).

# List all available recipes
default:
	@just --list

# Typecheck, run full test suite (including Chromium E2E), and build bench-app
verify:
	bun run verify

# Typecheck all packages, examples, and tests
check:
	bun run check

# Run tests: the whole suite, or only the files and flags given (`just test content.test.ts -t "#12"`)
[positional-arguments]
test *args:
	if [ $# -eq 0 ]; then bun run test; else bun test --path-ignore-patterns='**/templates/**' "$@"; fi

# Run fast tests only (excludes Chromium E2E `*-browser.test.*` files)
[positional-arguments]
test-fast *args:
	bun test packages/prunelle/tests --path-ignore-patterns='**/*-browser.test.*' --parallel --no-isolate --timings=scripts/test-timings.json "$@"

# Run Chromium E2E tests only (`*-browser.test.*` files)
[positional-arguments]
test-browser *args:
	bun test packages/prunelle/tests/*-browser.test.* --parallel --no-isolate --timings=scripts/test-timings.json "$@"

# Run the benchmark suite
bench:
	bun run bench

# Run the compiled server footprint & compression benchmark
bench-server:
	bun run bench:server

# Start the docs site dev server
docs-dev:
	cd docs && bun run dev

# Export the static docs site (+ .br/.gz sidecars) to docs/dist
docs-build:
	cd docs && bun run build

# Build docs and audit layout, contrast, overflow, and tap targets with `page check` (light + dark)
docs-qa: docs-build
	@bun -e 'import { resolve } from "node:path"; const dist = resolve("docs/dist"); const srv = Bun.serve({ port: 0, async fetch(req) { const u = new URL(req.url); const p = u.pathname === "/" ? "/index.html" : u.pathname; let f = Bun.file(resolve(dist, "." + p)); if (!(await f.exists())) f = Bun.file(resolve(dist, "." + p + "/index.html")); if (!(await f.exists())) return new Response(Bun.file(resolve(dist, "404.html")), { status: 404 }); if (u.searchParams.get("scheme") === "dark" && f.name?.endsWith(".html")) { const darkCss = ":root{color-scheme:dark;--buncss-light: ;--buncss-dark:initial}"; const darkHash = `\x27sha256-${new Bun.CryptoHasher("sha256").update(darkCss).digest("base64")}\x27`; const html = (await f.text()).replace("style-src ", `style-src ${darkHash} `).replace("</head>", `<style>${darkCss}</style></head>`); return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }); } return new Response(f); } }); const base = `http://127.0.0.1:${srv.port}`; const paths = ["/", "/docs/getting-started/quickstart", "/docs/core/signals-and-reactivity", "/docs/core/server-actions", "/docs/core/configuration-and-security", "/docs/plugins/ui", "/docs/plugins/mcp", "/docs/production/deploy-and-compile", "/docs/production/upgrading-from-kay", "/grammars", "/404.html"]; const urls = [...paths.map(p => `${base}${p}`), ...paths.map(p => `${base}${p}?scheme=dark`)]; const proc = Bun.spawn(["page", "check", "-w", "1440,1024,400", ...urls], { stdout: "inherit", stderr: "inherit" }); const code = await proc.exited; srv.stop(true); process.exit(code);'

# Build and start the docs Caddy container on 127.0.0.1:3650
docs-up:
	docker compose -f docs/compose.yaml up -d --build

# Stop the docs Caddy container
docs-down:
	docker compose -f docs/compose.yaml down

# Start the @prunellejs/ui Grammar Switcher showcase example
showcase:
	cd examples/showcase && bun run dev

# Start the full-stack real-time Noticeboard example
noticeboard:
	cd examples/noticeboard && bun run dev

# Dry-run pack every workspace package
pack:
	@for dir in packages/*/; do echo "=== $dir ==="; (cd "$dir" && bun pm pack --dry-run) || exit 1; done

# Show recent Forgejo CI runs
runs:
	ft runs

# Wait for Forgejo CI on the current branch
ci sha="":
	ft ci {{sha}} -b "$(git branch --show-current)" --workflow test.yml

# Cut next patch release (v0.1.X)
patch: (release "patch")

# Cut next minor release (v0.X.0)
minor: (release "minor")

# Cut next major release (vX.0.0)
major: (release "major")

# Bump every package in lockstep, verify, tag, push atomically, watch Forgejo CI, publish the release notes, then rebuild the docs container
release level:
	#!/usr/bin/env bash
	set -euo pipefail
	branch="$(git branch --show-current)"
	[ "$branch" = "main" ] || { echo "release runs on main, not $branch" >&2; exit 1; }
	[ -z "$(git status --porcelain)" ] || { echo "working tree is dirty; commit or stash first" >&2; exit 1; }
	git fetch -q origin "$branch"
	[ "$(git rev-parse HEAD)" = "$(git rev-parse "origin/$branch")" ] || { echo "$branch differs from origin/$branch: pull or push first" >&2; exit 1; }
	bun scripts/version.ts {{level}} --dry-run
	ft ci -b "$branch" --workflow test.yml
	tag="$(bun scripts/version.ts {{level}} | tail -n 1)"
	if ! bun run verify; then
	  git tag -d "$tag"
	  git reset --keep HEAD~1
	  exit 1
	fi
	if ! git push --atomic origin "refs/heads/$branch" "refs/tags/$tag"; then
	  if [ -z "$(git ls-remote --tags origin "refs/tags/$tag")" ]; then
	    git tag -d "$tag"
	    git reset --keep HEAD~1
	  fi
	  exit 1
	fi
	ft watch
	ft release notes
	just docs-up || echo "$tag is released, but the docs container did not rebuild: run just docs-up" >&2
