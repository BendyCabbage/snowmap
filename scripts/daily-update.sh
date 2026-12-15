#!/bin/bash
# Refresh the data and redeploy to Vercel. Run daily by launchd (scripts/com.snowmap.update.plist).
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$(dirname "$0")/.."
echo "=== $(date -u +%Y-%m-%dT%H:%MZ) update"
npm run update
echo "=== $(date -u +%Y-%m-%dT%H:%MZ) done"
