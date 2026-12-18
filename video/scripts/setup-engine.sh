#!/usr/bin/env bash
# Make a renderer available in a Linux VM that has no root and no Chromium.
#
# Remotion renders in headless Chrome. This VM has neither Chrome nor the
# system libraries Chrome needs (libglib, libnss, ...). Both are fetched into
# /tmp, unpacked without root, and pointed at with two environment variables.
#
#   ./scripts/setup-engine.sh          # fetch once
#   source scripts/engine-env.sh       # export LD_LIBRARY_PATH and CHROME
#
# Nothing here is written to the repository; /tmp is disposable.
set -euo pipefail

ROOT=/tmp/envelope-engine
mkdir -p "$ROOT"

if [ ! -x "$ROOT/chrome" ]; then
  echo "== fetching chrome-headless-shell"
  (cd /tmp && npx --yes @puppeteer/browsers install chrome-headless-shell@stable --path "$ROOT/browsers")
  BIN=$(find "$ROOT/browsers" -name chrome-headless-shell -type f | head -1)
  ln -sf "$BIN" "$ROOT/chrome"
fi

if [ ! -d "$ROOT/libs/usr/lib/x86_64-linux-gnu" ]; then
  echo "== fetching the libraries Chrome loads"
  mkdir -p "$ROOT/apt"/{lists,archives,etc}
  printf 'deb http://archive.ubuntu.com/ubuntu noble main universe\ndeb http://archive.ubuntu.com/ubuntu noble-updates main universe\n' \
    > "$ROOT/apt/etc/sources.list"
  APT="-o Dir::State::lists=$ROOT/apt/lists -o Dir::Etc::sourcelist=$ROOT/apt/etc/sources.list \
-o Dir::Etc::sourceparts=$ROOT/apt/etc/none -o Dir::Cache=$ROOT/apt/archives \
-o Dir::State::status=$ROOT/apt/status -o Debug::NoLocking=1"
  touch "$ROOT/apt/status"
  apt-get $APT update
  ( cd "$ROOT/apt/archives" && apt-get $APT download \
      libglib2.0-0t64 libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 \
      libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
      libpango-1.0-0 libcairo2 libasound2t64 libatspi2.0-0t64 libx11-6 libxcb1 libexpat1 \
      libdbus-1-3 libxext6 fonts-dejavu-core )
  for f in "$ROOT/apt/archives"/*.deb; do dpkg-deb -x "$f" "$ROOT/libs"; done
fi

echo "== ready: $ROOT/chrome"
echo "   source video/scripts/engine-env.sh"
