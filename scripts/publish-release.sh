#!/usr/bin/env bash
# publish-release.sh <tag> <folder>
# Fills a draft with the files of the folder, checks what GitHub received, then makes it public.
# The notes are release-notes/<tag>.md, or the list of merged pull requests when there is no such file.
# A release that is already public only gets the files it lacks: those it has are never replaced.
set -euo pipefail

TAG="$1"
FOLDER="$2"
NOTES="release-notes/$TAG.md"

errors="$(mktemp)"
trap 'rm -f "$errors"' EXIT
if ! draft="$(gh release view "$TAG" --json isDraft --jq .isDraft 2>"$errors")"; then
  # Only a clear "not found" means that there is no release: after a network error, nothing is known.
  if grep -q "release not found" "$errors"; then draft=none; else cat "$errors" >&2; exit 1; fi
fi

# One "size name" line per file; GitHub writes the spaces of a name as dots.
sent() { for f in "$@"; do echo "$(($(wc -c < "$f"))) $(basename "$f" | tr ' ' '.')"; done | sort; }
received() { gh release view "$TAG" --json assets --jq '.assets[] | select(.state == "uploaded") | "\(.size) \(.name)"' | sort; }

files=("$FOLDER"/*)
case "$draft" in
  none)
    if [ -f "$NOTES" ]; then notes=(--notes-file "$NOTES"); else notes=(--generate-notes); fi
    gh release create "$TAG" --verify-tag --draft --title "$TAG" "${notes[@]}"
    ;;
  true) # left by an earlier try
    if [ -f "$NOTES" ]; then gh release edit "$TAG" --notes-file "$NOTES"; fi
    ;;
  false)
    present="$(received | cut -d' ' -f2-)"
    missing=()
    for f in "${files[@]}"; do
      grep -qxF "$(basename "$f" | tr ' ' '.')" <<< "$present" || missing+=("$f")
    done
    if [ "${#missing[@]}" = 0 ]; then
      echo "$TAG is already published with all its files: nothing to do."
      exit 0
    fi
    files=("${missing[@]}")
    ;;
  *)
    echo "Cannot tell whether $TAG is a draft: $draft" >&2
    exit 1
    ;;
esac

if [ "$draft" = false ]; then
  gh release upload "$TAG" "${files[@]}"
else
  gh release upload "$TAG" "${files[@]}" --clobber
fi

lost="$(comm -23 <(sent "${files[@]}") <(received))"
if [ -n "$lost" ]; then
  printf 'GitHub did not receive every file of %s:\n%s\n' "$TAG" "$lost" >&2
  exit 1
fi

if [ "$draft" != false ]; then gh release edit "$TAG" --draft=false --latest; fi
echo "$TAG is published."
