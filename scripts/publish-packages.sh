#!/bin/sh
# Publishes every non-private package under packages/* to the given registry:
#   scripts/publish-packages.sh [--stage] [--tag vX.Y.Z] <registry url>
# With --stage, tarballs are packed by bun and submitted via `npm stage publish`
# for stage-only npm tokens (E_STAGE_REQUIRED).
# With --tag, nothing is published unless every public package is at the tag's version.
# Versions already present on the registry are skipped so reruns are idempotent.
# Each tarball carries the root LICENSE, as MIT asks of every copy: it is copied into the package for the publish only.
set -eu

stage=false
tag=""
while [ $# -gt 1 ]; do
  case "$1" in
    --stage) stage=true; shift ;;
    --tag) tag="$2"; shift 2 ;;
    *) break ;;
  esac
done

registry="$1"

license="$PWD/LICENSE"
if [ ! -f "$license" ]; then
  echo "No LICENSE in $PWD: run this from the repository root"
  exit 1
fi

wrong=$(cat .npmrc packages/*/.npmrc 2>/dev/null | grep '^@prunellejs:registry=' | grep -vxF "@prunellejs:registry=$registry" || true)
if [ -n "$wrong" ]; then
  echo "A project .npmrc sends @prunellejs elsewhere than $registry: $wrong"
  exit 1
fi

for manifest in packages/*/package.json; do
  configured=$(jq -r '.publishConfig.registry // empty' "$manifest")
  if [ -n "$configured" ] && [ "$configured" != "$registry" ]; then
    echo "$manifest publishes to $configured, not $registry"
    exit 1
  fi
done

if [ -n "$tag" ]; then
  for manifest in packages/*/package.json; do
    [ "$(jq -r '.private // false' "$manifest")" = true ] && continue
    version=$(jq -r '.version' "$manifest")
    if [ "$version" != "${tag#v}" ]; then
      echo "$manifest is at $version, not ${tag#v} from the tag $tag: nothing is published"
      exit 1
    fi
  done
fi

# prunelle ships `ts-plugin.cjs`, a bundle that is not committed: build it from the sources being published.
if [ -f scripts/build-ts-plugin.ts ]; then
  bun scripts/build-ts-plugin.ts
fi

publish() {
  name="$(jq -r '.name' package.json)"
  version="$(jq -r '.version' package.json)"
  package="${name}@${version}"

  if bun pm view "$package" version > /dev/null 2>&1; then
    echo "$package is already published"
  elif [ "$stage" = true ]; then
    workdir=$(mktemp -d)
    trap 'rm -rf "$workdir"' EXIT
    tarball="$workdir/package.tgz"
    result=0
    if bun pm pack --quiet --filename "$tarball" > /dev/null; then
      echo "Staging $package..."
      npm stage publish --access public "$tarball" || result=$?
    else
      result=1
    fi
    rm -rf "$workdir"
    trap - EXIT
    return "$result"
  else
    echo "Publishing $package..."
    if ! bun publish --access public; then
      return 1
    fi
  fi
}

for dir in packages/*/; do
  private="$(jq -r '.private // false' "$dir/package.json")"
  if [ "$private" = true ]; then
    continue
  fi
  (
    set -eu
    cd "$dir"
    cp "$license" LICENSE
    status=0
    publish || status=$?
    rm -f LICENSE
    exit "$status"
  )
done
