#!/bin/sh
# Fails unless the `bun` on PATH is the version `.tool-versions` pins. CI runs it
# after setup-bun, which falls back to the latest Bun if it cannot read the file.
set -eu
cd "$(dirname "$0")/.."

pinned=$(sed -n 's/^bun //p' .tool-versions)
running=$(bun --version)
if [ "$running" != "$pinned" ]; then
  echo "Bun is $running, but .tool-versions pins $pinned" >&2
  exit 1
fi
