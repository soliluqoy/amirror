#!/usr/bin/env bash
# AMirror one-line installer for Antigravity (macOS / Linux)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/soliluqoy/amirror/main/install.sh | bash
# Optional environment overrides:
#   AMIRROR_REPO=soliluqoy/amirror
#   AMIRROR_VERSION=latest          # or a tag like v0.6.0 or main
#   AMIRROR_PLUGIN_DIR="$HOME/.gemini/config/plugins/amirror"
#   AMIRROR_NO_HOOKS=1
#   AMIRROR_SKIP_BROWSER=1

set -euo pipefail

REPO="${AMIRROR_REPO:-soliluqoy/amirror}"
VERSION="${AMIRROR_VERSION:-latest}"
PLUGIN_DIR="${AMIRROR_PLUGIN_DIR:-$HOME/.gemini/config/plugins/amirror}"
NO_HOOKS="${AMIRROR_NO_HOOKS:-0}"
SKIP_BROWSER="${AMIRROR_SKIP_BROWSER:-0}"

echo "==> Installing AMirror for Antigravity..."

# 1. Verify Node.js 24+ and npm
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 24+ is required. Install it from https://nodejs.org and re-run." >&2
  exit 1
fi
NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "Error: Node.js 24+ is required (found $(node -v)). Upgrade from https://nodejs.org and re-run." >&2
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm is required alongside Node.js." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/amirror-install.XXXXXX")"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

STAGE_DIR="$TMP_DIR/bundle"
USED_RELEASE=0

# 2. Try fast-path prebuilt GitHub Release zip first (unless AMIRROR_VERSION=main)
if [ "$VERSION" != "main" ]; then
  if [ "$VERSION" = "latest" ]; then
    RELEASE_URL="https://github.com/$REPO/releases/latest/download/amirror-antigravity.zip"
  else
    RELEASE_URL="https://github.com/$REPO/releases/download/$VERSION/amirror-antigravity.zip"
  fi
  ZIP_FILE="$TMP_DIR/amirror-antigravity.zip"
  echo "    Downloading prebuilt bundle from $RELEASE_URL ..."
  if curl -fsSL "$RELEASE_URL" -o "$ZIP_FILE" 2>/dev/null; then
    mkdir -p "$STAGE_DIR"
    if command -v unzip >/dev/null 2>&1; then
      unzip -q "$ZIP_FILE" -d "$STAGE_DIR"
    else
      tar -xf "$ZIP_FILE" -C "$STAGE_DIR"
    fi
    if [ -f "$STAGE_DIR/plugin.json" ]; then
      USED_RELEASE=1
    fi
  else
    echo "    Prebuilt release zip not found; falling back to building from GitHub source..."
  fi
fi

# 3. Fallback: download GitHub source tarball, build, and pack
if [ "$USED_RELEASE" -eq 0 ]; then
  BRANCH="$VERSION"
  [ "$BRANCH" = "latest" ] && BRANCH="main"
  SRC_URL="https://github.com/$REPO/archive/refs/heads/$BRANCH.tar.gz"
  echo "    Downloading source archive from $SRC_URL ..."
  mkdir -p "$TMP_DIR/src"
  curl -fsSL "$SRC_URL" | tar -xz -C "$TMP_DIR/src"
  REPO_DIR="$(find "$TMP_DIR/src" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -z "$REPO_DIR" ]; then
    echo "Error: Failed to extract repository source archive." >&2
    exit 1
  fi
  (
    cd "$REPO_DIR"
    echo "    Installing build dependencies and compiling AMirror..."
    npm ci --ignore-scripts --no-audit --no-fund
    npm run build
    if [ "$NO_HOOKS" = "1" ]; then
      node scripts/pack-antigravity.mjs --out "$STAGE_DIR" --no-hooks
    else
      node scripts/pack-antigravity.mjs --out "$STAGE_DIR"
    fi
  )
fi

if [ "$NO_HOOKS" = "1" ] && [ -f "$STAGE_DIR/hooks.json" ]; then
  rm -f "$STAGE_DIR/hooks.json"
fi

# 4. Stop any running AMirror daemon and install plugin directory
pkill -f "packages/service/dist/cli.js" 2>/dev/null || true

LEGACY_DIR="$HOME/.gemini/config/plugins/visual-change-review"
if [ "$PLUGIN_DIR" != "$LEGACY_DIR" ] && [ -d "$LEGACY_DIR" ]; then
  rm -rf "$LEGACY_DIR"
fi

rm -rf "$PLUGIN_DIR"
mkdir -p "$(dirname "$PLUGIN_DIR")"
cp -R "$STAGE_DIR" "$PLUGIN_DIR"

# 5. Install production runtime dependencies inside $PLUGIN_DIR/runtime
(
  cd "$PLUGIN_DIR/runtime"
  echo "    Installing runtime dependencies..."
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund
  if [ "$SKIP_BROWSER" != "1" ]; then
    echo "    Ensuring Playwright Chromium browser is installed..."
    node "$PLUGIN_DIR/runtime/node_modules/playwright/cli.js" install chromium || \
      echo "Warning: Playwright Chromium install failed. Run 'npx playwright install chromium' later." >&2
  fi
)

echo ""
echo "AMirror installed for Antigravity at: $PLUGIN_DIR"
echo "Restart Antigravity (or refresh Plugins) if AMirror does not appear immediately."
