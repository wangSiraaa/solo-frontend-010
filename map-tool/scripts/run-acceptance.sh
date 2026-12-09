#!/usr/bin/env bash
# Locates a usable Chrome/headless-shell and its user-local shared libraries,
# then runs the CDP acceptance suite. Override with CHROME_BIN.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -z "${CHROME_BIN:-}" ]]; then
  for candidate in \
    "$HOME/chrome-arm64/chrome-headless-shell-linux-arm64/chrome-headless-shell" \
    "$HOME/.cache/puppeteer/chrome-headless-shell"/*/chrome-headless-shell-linux64/chrome-headless-shell \
    /usr/bin/google-chrome /usr/bin/chromium; do
    if [[ -x "$candidate" ]]; then CHROME_BIN="$candidate"; break; fi
  done
fi
: "${CHROME_BIN:?no Chrome found; set CHROME_BIN to a chrome/headless-shell binary}"
export CHROME_BIN

# User-local arm64 libraries fetched by scripts/fetch-libs.js for rootless runs.
LIBROOT="$HOME/chrome-libs/root"
if [[ -d "$LIBROOT" ]]; then
  EXTRA_LIBS="$(find "$LIBROOT" -name '*.so*' -exec dirname {} \; | sort -u | tr '\n' ':')"
  export LD_LIBRARY_PATH="${EXTRA_LIBS}${LD_LIBRARY_PATH:-}"
fi

exec node test/acceptance.js "$@"
