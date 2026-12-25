#!/bin/bash
# Tests for the Mac's native filter engine: ondevice/native.js against a pretend native side
# (Node), and SkinDetector.swift with the shipped model on real, turned and damaged pictures.
# Plain swiftc and node: nothing is installed or registered.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
echo '{"type":"module"}' > "$OUT/package.json"
cp Shared/Extension/ondevice/native.js "$OUT/native.js"
cp macOS/Tests/NativeEngine/engine.stub.mjs "$OUT/engine.js"
node macOS/Tests/NativeEngine/native.test.mjs "$OUT"
xcrun coremlcompiler compile macOS/Extension/SkinModel.mlpackage "$OUT" > /dev/null
swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos14.0" -o "$OUT/native_engine_tests" \
    macOS/Extension/SkinDetector.swift macOS/Extension/SkinWeights.swift \
    macOS/Extension/NativeFilter.swift macOS/Tests/NativeEngine/main.swift
"$OUT/native_engine_tests" "$OUT/SkinModel.mlmodelc" macOS/Extension/self-test.jpg
