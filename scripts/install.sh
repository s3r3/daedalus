#!/usr/bin/env bash
# Daedalus installer: global npm install of the CLI package.
# Requires Node.js 22+ and npm. Set DAEDALUS_INSTALL_DRY_RUN=1 to print
# the commands without running them.
set -euo pipefail

if ! command -v node >/dev/null 2>&1; then
  echo "error: Node.js 22+ is required (node not found)" >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "error: Node.js 22+ is required (found $(node --version))" >&2
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "error: npm is required" >&2
  exit 1
fi

VERSION="${DAEDALUS_VERSION:-latest}"
if [ "${DAEDALUS_INSTALL_DRY_RUN:-}" = "1" ]; then
  echo "dry-run: npm install -g @s3r3/daedalus@${VERSION}"
  echo "dry-run: daedalus --version"
  exit 0
fi

npm install -g "@s3r3/daedalus@${VERSION}"
daedalus --version
echo "Installed. Configure a provider (LLM_BASE_URL, LLM_API_KEY, LLM_MODEL), then run: daedalus"
