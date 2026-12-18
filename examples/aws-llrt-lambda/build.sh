#!/bin/sh
set -eu

llrt_version=v0.10.0-beta
llrt_sha256=22c8618a5a7a1f75abe391ea6d9039c71f7abb3f7ae39b55b14789f964f958c4

if [ "${SST_ARCHITECTURE:-}" != "x86_64" ]; then
  echo "This example packages LLRT's x86-64 Lambda runtime; set architecture to x86_64." >&2
  exit 1
fi

if [ "${SST_BUILD:-}" = "dev" ]; then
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
  if command -v sha256sum >/dev/null 2>&1; then
    actual_sha256=$(sha256sum "$archive" | cut -d ' ' -f1)
  elif command -v shasum >/dev/null 2>&1; then
    actual_sha256=$(shasum -a 256 "$archive" | cut -d ' ' -f1)
  else
    echo "Install sha256sum or shasum to verify the LLRT release archive." >&2
    exit 1
  fi
  if [ "$actual_sha256" != "$llrt_sha256" ]; then
    rm -f "$archive"
    echo "LLRT release archive checksum mismatch." >&2
    exit 1
  fi
  unzip -oq "$archive" -d "$cache"
  rm "$archive"
fi

bootstrap_tmp="dist/bootstrap.$$"
handler_tmp="dist/handler.mjs.$$"
trap 'rm -f "$bootstrap_tmp" "$handler_tmp"' EXIT

cp "$cache/bootstrap" "$bootstrap_tmp"
chmod +x "$bootstrap_tmp"
mv -f "$bootstrap_tmp" dist/bootstrap
cp handler.mjs "$handler_tmp"
mv -f "$handler_tmp" dist/handler.mjs
