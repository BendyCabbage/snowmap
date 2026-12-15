#!/bin/bash
# Refresh every season in config/region.json and build the web data. Run by CI before deploying.
# Closed seasons are cheap to redo (station files and bulletins are cached between runs) and CI
# starts without model output, so every season is re-run.
set -euo pipefail
cd "$(dirname "$0")/.."

seasons=$(node -e 'console.log(Object.keys(require("./config/region.json").seasons).join(" "))')
for season in $seasons; do
  echo "::group::Season $season"
  npm run -s fetch:imis -- "$season"
  npm run -s model -- "$season"
  npm run -s fetch:bulletins -- "$season"
  echo "::endgroup::"
done

# A forecast outage should not stop the measured data going out; those days are then missing.
echo "::group::Forecast"
npm run -s forecast || echo "::warning::Forecast run failed; deploying without forecast days"
echo "::endgroup::"

echo "::group::Terrain and web data"
npm run -s fetch:terrain
npm run -s build:data
echo "::endgroup::"
