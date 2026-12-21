#!/bin/sh
# Packages LLRT with handler.mjs into dist/. On a deploy, it uses LLRT's Lambda
# build for the function's architecture. In sst dev, it uses LLRT's build for
# this machine, which runs the Lambda runtime loop too when sst dev sets
# AWS_LAMBDA_RUNTIME_API and _HANDLER.
set -eu

llrt_version=v0.10.0-beta

if [ "${SST_BUILD:-}" = "dev" ]; then
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64 | Linux:amd64) target=linux-x64 ;;
    Linux:aarch64 | Linux:arm64) target=linux-arm64 ;;
    Darwin:x86_64) target=darwin-x64 ;;
    Darwin:arm64) target=darwin-arm64 ;;
    *)
      echo "LLRT has no build for $(uname -s) $(uname -m)." >&2
      exit 1
      ;;
  esac
  binary=llrt
else
  case "${SST_ARCHITECTURE:-}" in
    x86_64) target=lambda-x64 ;;
    arm64) target=lambda-arm64 ;;
    *)
      echo "Unknown SST_ARCHITECTURE: ${SST_ARCHITECTURE:-unset}" >&2
      exit 1
      ;;
  esac
  binary=bootstrap
fi

# SHA-256 of each archive, from the LLRT release.
case "$target" in
  lambda-x64) llrt_sha256=22c8618a5a7a1f75abe391ea6d9039c71f7abb3f7ae39b55b14789f964f958c4 ;;
  lambda-arm64) llrt_sha256=e99c05ffbcfd6ac5f715f1559e86981571245f3ab6b3f3ef183affb101d5cc12 ;;
  linux-x64) llrt_sha256=0b4d15c05e43073b5884c3486705caa22a69276c09fb34e8475110dd8ee0c7d6 ;;
  linux-arm64) llrt_sha256=c510e2366168288df1a9c91d44d50742228b905c4f98589082d96ce2913c83a7 ;;
  darwin-x64) llrt_sha256=85fcdfa578af34867b795bd161a24f857908566d3eec22f5868f0e471b5d989f ;;
  darwin-arm64) llrt_sha256=51dd5a05af665a010756f4bf0880436fc9e594425dee186559f4117af069897a ;;
esac

cache=".sst/llrt-${llrt_version}-${target}"
archive="${cache}.zip"
mkdir -p "$cache" dist

if [ ! -x "$cache/$binary" ]; then
  curl -fsSL \
    "https://github.com/awslabs/llrt/releases/download/${llrt_version}/llrt-${target}.zip" \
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

cp "$cache/$binary" "$bootstrap_tmp"
chmod +x "$bootstrap_tmp"
mv -f "$bootstrap_tmp" dist/bootstrap
cp handler.mjs "$handler_tmp"
mv -f "$handler_tmp" dist/handler.mjs
