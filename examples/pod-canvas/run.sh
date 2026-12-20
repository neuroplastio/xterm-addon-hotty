#!/bin/bash
set -eu
cd "$(dirname "$0")"
mkdir -p dist
cp index.html dist/
cp ../../node_modules/@xterm/xterm/css/xterm.css dist/page.css
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" dist/
GOOS=js GOARCH=wasm go build -o dist/visits.wasm visits.go
../../node_modules/.bin/esbuild page.ts --bundle --outfile=dist/page.js
exec python3 server.py
