#!/usr/bin/env bash
# publish-release.sh <tag> <folder>
# Fills a draft with the files of the folder, checks what GitHub received, then makes it public.
# The notes are release-notes/<tag>.md, or the list of merged pull requests when there is no such file.
set -euo pipefail

TAG="$1"
FOLDER="$2"
NOTES="release-notes/$TAG.md"

if ! state="$(gh release view "$TAG" --json isDraft --jq .isDraft 2>&1)"; then
  # Only a clear "not found" means that there is no release: after a network error, nothing is known.
  case "$state" in *"release not found"*) state=none ;; *) echo "Cannot read $TAG: $state" >&2; exit 1 ;; esac
fi
if [ "$state" = false ]; then
  echo "$TAG is already published: its files are not replaced." >&2
  exit 1
fi
if [ "$state" = none ]; then
  if [ -f "$NOTES" ]; then notes=(--notes-file "$NOTES"); else notes=(--generate-notes); fi
  gh release create "$TAG" --verify-tag --draft --title "$TAG" "${notes[@]}"
elif [ -f "$NOTES" ]; then
  gh release edit "$TAG" --notes-file "$NOTES" # a draft left by an earlier try
fi

gh release upload "$TAG" "$FOLDER"/* --clobber

wanted="$(find "$FOLDER" -type f -exec wc -c {} \; | awk '{print $1}' | sort -n | xargs)"
received="$(gh release view "$TAG" --json assets --jq '.assets[] | select(.state == "uploaded") | .size' | sort -n | xargs)"
if [ "$wanted" != "$received" ]; then
  echo "GitHub did not receive every file: sizes $received instead of $wanted. $TAG stays a draft." >&2
  exit 1
fi

gh release edit "$TAG" --draft=false --latest
echo "$TAG is published."
