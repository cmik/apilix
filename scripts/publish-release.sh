#!/usr/bin/env bash
# publish-release.sh <tag> <folder> <commit>
# Fills a draft with the files of the folder, checks what GitHub received, then makes it public.
# The notes are release-notes/<tag>.md, or the list of merged pull requests when there is no such file.
# A release that is already public only gets the files it lacks: those it has are never replaced.
set -euo pipefail

TAG="$1"
FOLDER="$2"
COMMIT="$3" # the one the files were built from
NOTES="release-notes/$TAG.md"
REPO="repos/${GITHUB_REPOSITORY:?}"

check_tag() {
  local tagged
  # The full name of the ref: "tags/$TAG" is not found when the tag is annotated.
  tagged="$(gh api "$REPO/commits/refs/tags/$TAG" --jq .sha)"
  if [ "$tagged" != "$COMMIT" ]; then
    echo "$TAG now points to $tagged, these files were built from $COMMIT: publication stopped." >&2
    exit 1
  fi
}
check_tag

# A version published late, or again, must not hide a newer one, nor put its wiki pages back.
latest="$(gh release list --exclude-drafts --exclude-pre-releases --limit 100 --json tagName,isLatest --jq '.[] | select(.isLatest) | .tagName')"
newest=false
if [ "$TAG" = "$latest" ] || node "$(dirname "$0")/check-release-files.js" --newer "$TAG" "$latest"; then newest=true; fi
echo "newest=$newest" >> "${GITHUB_OUTPUT:-/dev/null}"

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
    got="$(received)"
    missing=()
    for f in "${files[@]}"; do
      line="$(sent "$f")"
      if ! grep -qxF "${line#* }" <<< "$(cut -d' ' -f2- <<< "$got")"; then
        missing+=("$f")
      elif ! grep -qxF "$line" <<< "$got"; then
        echo "::warning::${line#* } of $TAG was already published and is not the one just built. It was kept."
      fi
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

# --clobber also replaces what an interrupted upload left behind. In a public release, only missing files are listed here.
gh release upload "$TAG" "${files[@]}" --clobber

got="$(received)" # on its own line: a failure here stops the script
lost="$(comm -23 <(sent "${files[@]}") <(echo "$got"))"
if [ -n "$lost" ]; then
  printf 'GitHub did not receive every file of %s:\n%s\n' "$TAG" "$lost" >&2
  exit 1
fi

check_tag # again: the upload takes minutes

if [ "$draft" != false ]; then
  extra="$(comm -13 <(sent "${files[@]}") <(echo "$got"))"
  if [ -n "$extra" ]; then
    printf 'The draft of %s has files that were not built here:\n%s\n' "$TAG" "$extra" >&2
    exit 1
  fi
  gh release edit "$TAG" --draft=false --latest="$newest"
fi
echo "$TAG is published."
