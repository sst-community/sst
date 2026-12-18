#!/bin/sh
set -eu

llrt_version=v0.10.0-beta

if [ "${SST_ARCHITECTURE:-}" != "x86_64" ]; then
  echo "This example packages LLRT's x86-64 Lambda runtime; set architecture to x86_64." >&2
  exit 1
fi

if [ "$SST_BUILD" = "dev" ]; then
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64|Linux:amd64) ;;
    *)
      echo "LLRT's Lambda bootstrap can run in sst dev only on Linux x86-64." >&2
      exit 1
      ;;
  esac
fi

cache=".sst/llrt-${llrt_version}-x64"
archive="${cache}.zip"
mkdir -p "$cache" dist

if [ ! -x "$cache/bootstrap" ]; then
  curl -fsSL \
    "https://github.com/awslabs/llrt/releases/download/${llrt_version}/llrt-lambda-x64.zip" \
    -o "$archive"
  unzip -oq "$archive" -d "$cache"
  rm "$archive"
fi

cp "$cache/bootstrap" dist/bootstrap
chmod +x dist/bootstrap
cp handler.mjs dist/handler.mjs
