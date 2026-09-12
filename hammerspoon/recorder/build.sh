#!/bin/bash
# Builds heybob-rec next to its source. Needs only the Command Line Tools swiftc.
set -euo pipefail
cd "$(dirname "$0")"
swiftc -O -framework AVFoundation -o heybob-rec heybob-rec.swift
echo "built: $(pwd)/heybob-rec"
