#!/bin/bash
# Install (or with --remove, uninstall) a launchd job that runs scripts/daily-update.sh every day
# at 18:30 local time, after SLF's 17:00 bulletin. If the Mac is asleep then, it runs on wake.
# Log: ~/Library/Logs/snowmap-update.log
set -euo pipefail
LABEL=com.snowmap.update
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
SCRIPT="$(cd "$(dirname "$0")" && pwd)/daily-update.sh"
LOG="$HOME/Library/Logs/snowmap-update.log"

launchctl unload "$PLIST" 2>/dev/null || true
if [[ "${1:-}" == "--remove" ]]; then
  rm -f "$PLIST"
  echo "Removed $LABEL"
  exit 0
fi

mkdir -p "$(dirname "$PLIST")"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$SCRIPT</string></array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>18</integer><key>Minute</key><integer>30</integer></dict>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST
plutil -lint "$PLIST" >/dev/null
launchctl load "$PLIST"
echo "Installed $LABEL: daily at 18:30, log in $LOG"
