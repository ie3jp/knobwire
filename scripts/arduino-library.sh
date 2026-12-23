#!/usr/bin/env bash
# Builds the Arduino library as a folder with library.properties at its root, which is what
# Arduino Library Manager needs, and optionally tags it.
#
#   scripts/arduino-library.sh <new folder>   write the library there
#   scripts/arduino-library.sh --tag          make the local tag arduino-<version> from HEAD
#
# Library Manager checks out each tag of a registered repository and reads library.properties from
# its root. The tag therefore points to a commit that holds only the library, with no parent, and
# this repository can be registered without a second one. Nothing is pushed.
set -euo pipefail
cd "$(dirname "$0")/.."
lib=packages/sdk-arduino
# host/ builds the library on a PC for this repository's tests
skip=host

if [ "${1:-}" = --tag ]; then
  if [ -n "$(git status --porcelain -- "$lib")" ]; then
    echo "Commit the changes in $lib first." >&2
    exit 1
  fi
  version=$(sed -n 's/^version=//p' "$lib/library.properties")
  tag="arduino-$version"
  if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
    echo "The tag $tag exists. Raise version in $lib/library.properties." >&2
    exit 1
  fi
  tree=$(git ls-tree "HEAD:$lib" | awk -F'\t' -v s="$skip" '$2 != s' | git mktree)
  commit=$(git commit-tree "$tree" -m "Knobwire Arduino library $version" -m "From $(git rev-parse HEAD):$lib")
  git tag "$tag" "$commit"
  echo "Made $tag. To release it: git push origin $tag"
elif [ -n "${1:-}" ]; then
  if [ -e "$1" ]; then
    echo "$1 already exists." >&2
    exit 1
  fi
  mkdir -p "$1"
  git archive "HEAD:$lib" | tar -x -C "$1"
  rm -r "${1:?}/$skip"
else
  sed -n '2,12s/^# \{0,1\}//p' "$0"
  exit 2
fi
