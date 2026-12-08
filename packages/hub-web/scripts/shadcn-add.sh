#!/usr/bin/env bash
# Adds shadcn components (Base UI, style from components.json) to src/components/ui:
#   scripts/shadcn-add.sh select combobox            # new files only
#   scripts/shadcn-add.sh --overwrite button         # replace existing ones too; review the diff
#
# The shadcn CLI runs in a scratch project with this package's components.json, not here: the base-nova registry
# imports `cn` from an npm package `cn` and lists it as a dependency, which the CLI would install into this workspace
# (whose catalog is strict). The script rewrites that import to `#/lib/utils.ts`, drops "use client" and copies the
# files over, so only the reviewed component files change.
set -euo pipefail

overwrite=false
if [[ "${1:-}" == "--overwrite" ]]; then
  overwrite=true
  shift
fi
if [[ $# -eq 0 ]]; then
  echo "usage: $0 [--overwrite] <component>..." >&2
  exit 2
fi

web="$(cd "$(dirname "$0")/.." && pwd)"
scratch="$(mktemp -d)"
mkdir -p "$scratch/src/lib"
cp "$web/components.json" "$scratch/"
cp "$web/src/lib/utils.ts" "$scratch/src/lib/"
cp "$web/src/styles.css" "$scratch/src/"
cat >"$scratch/package.json" <<'EOF'
{ "name": "shadcn-scratch", "private": true, "type": "module", "imports": { "#/*": "./src/*" } }
EOF
cat >"$scratch/tsconfig.json" <<'EOF'
{ "compilerOptions": { "moduleResolution": "bundler", "module": "esnext", "jsx": "react-jsx", "allowImportingTsExtensions": true, "noEmit": true } }
EOF

(cd "$scratch" && pnpm dlx shadcn@latest add --yes "$@")

for file in "$scratch"/src/components/ui/*.tsx; do
  name="$(basename "$file")"
  target="$web/src/components/ui/$name"
  if [[ -e "$target" && "$overwrite" != true ]]; then
    echo "kept    $name (exists; pass --overwrite to replace it)"
    continue
  fi
  sed -e 's|import { cn } from "cn"|import { cn } from "#/lib/utils.ts"|' -e '/^"use client"$/d' "$file" >"$target"
  echo "wrote   $name"
done

(cd "$web/../.." && pnpm exec vp fmt packages/hub-web/src/components/ui >/dev/null)
echo "Review the diff, then fix what lint reports (\`pnpm exec vp lint --fix packages/hub-web\` handles most of it)."
