#!/usr/bin/env bash
# No key in a client bundle: searches built app output for the name of
# every variable in .env.example and for anything shaped like a key or a
# secret. Exit 1 on any hit. Prints the file and what kind of hit, never
# the match itself.
#
#   (cd mobile && pnpm exec expo export --platform android --output-dir dist/android --no-bytecode)
#   bash scripts/bundle-scan.sh mobile/dist/android
set -euo pipefail
cd "$(dirname "$0")/.."
[ $# -gt 0 ] || { echo "usage: $0 <built output directory>..." >&2; exit 2; }

names=$(grep -oE '^[A-Z][A-Z0-9_]+=' .env.example | tr -d '=' | sort -u)
shapes=(
  'a CoinGecko key|CG-[A-Za-z0-9]{20,}'
  'a CoinGecko key header with a value|x-cg-(demo|pro)-api-key["'"'"' ]*[:=,] *["'"'"'][A-Za-z0-9_-]{16,}'
  'a 64-byte keypair array|\[ *[0-9]{1,3}( *, *[0-9]{1,3}){63} *\]'
  # As a string literal: base64 blobs in libraries hold long runs of base58 letters too.
  'a base58 secret key|["'"'"'`][1-9A-HJ-NP-Za-km-z]{86,88}["'"'"'`]'
  # With its body: libraries name the header to check a format (jose's importPKCS8).
  'a PEM private key|-----BEGIN [A-Z ]*PRIVATE KEY-----(\\n|[[:space:]])*[A-Za-z0-9+/]{40,}'
  'a service account private key|"private_key" *:'
)
status=0
for dir in "$@"; do
  [ -d "$dir" ] || { echo "bundle-scan: no directory $dir" >&2; exit 2; }
  files=$(find "$dir" -type f | wc -l)
  for name in $names; do
    while IFS= read -r file; do
      echo "BUNDLE: $file contains the variable name $name"
      status=1
    done < <(grep -rlw -- "$name" "$dir" || true)
  done
  for shape in "${shapes[@]}"; do
    while IFS= read -r file; do
      echo "BUNDLE: $file contains ${shape%%|*} (contents withheld)"
      status=1
    done < <(grep -rlE -- "${shape#*|}" "$dir" || true)
  done
  echo "bundle-scan: $dir, $files files, $(echo "$names" | wc -w) variable names and ${#shapes[@]} key shapes"
done
[ "$status" -eq 0 ] && echo "bundle-scan: OK (no variable name and nothing shaped like a key)"
exit "$status"
