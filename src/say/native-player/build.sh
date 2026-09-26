#!/bin/sh
set -eu
cd "$(dirname "$0")"
# Publish atomically: another bobsay may be using the previous executable.
staged="$(mktemp ./bob-audio-player.XXXXXX)"
trap 'rm -f "$staged"' EXIT
/usr/bin/swiftc -O player.swift -framework AVFoundation -o "$staged"
chmod 755 "$staged"
mv -f "$staged" bob-audio-player
