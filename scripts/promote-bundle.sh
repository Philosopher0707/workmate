#!/bin/bash
# Swap a freshly built, verified bundle (desktop/dist/next/WorkMate.app) in for the running app.
# Use after: package-mac with WORKMATE_APP_OUT=dist/next/WorkMate.app, then verify-packaged with the same variable (proves macOS lets it launch).
# Refuses while a task runs. Quits the app cleanly, keeps the old bundle in desktop/dist/backup-bundle-<date>-<electron>/, opens the new one.
# The new ad-hoc signature is a new identity to macOS: Screen Recording / Accessibility grants for computer use must be given again.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="$ROOT/desktop/dist"
NEW="$DIST/next/WorkMate.app"; CUR="$DIST/WorkMate.app"
[ -d "$NEW" ] || { echo "no $NEW: build and verify it first" >&2; exit 1; }
OLDV=$(/usr/libexec/PlistBuddy -c "Print CFBundleVersion" "$CUR/Contents/Frameworks/Electron Framework.framework/Resources/Info.plist")
NEWV=$(/usr/libexec/PlistBuddy -c "Print CFBundleVersion" "$NEW/Contents/Frameworks/Electron Framework.framework/Resources/Info.plist")
PAT="dist/WorkMate.app/Contents/Resources/app/workmate/bin/workmate.js serve"
D=$(pgrep -f "$PAT" || true)
if [ -n "$D" ]; then
  PORT=$(lsof -nP -a -p "$D" -iTCP -sTCP:LISTEN | awk 'NR>1{print $9}' | sed 's/.*://' | head -1)
  BUSY=$(python3 - "$PORT" <<'PY'
import json, re, sys, urllib.request
port = sys.argv[1]
page = urllib.request.urlopen(f"http://127.0.0.1:{port}/").read().decode()
tok = re.search(r'const TOKEN = "([0-9a-f]{32})"', page).group(1)
st = json.load(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/api/state", headers={"x-workmate-token": tok})))
print(len(st["running"]))
PY
)
  [ "$BUSY" = "0" ] || { echo "refused: $BUSY task(s) running; try again when they finish" >&2; exit 2; }
fi
echo "swapping Electron $OLDV -> $NEWV"
/usr/bin/osascript -e 'tell application "WorkMate" to quit' >/dev/null 2>&1 || true
for _ in $(seq 1 40); do pgrep -f "dist/WorkMate.app/Contents/MacOS/Electron" >/dev/null || break; /bin/sleep 0.5; done
pgrep -f "dist/WorkMate.app/Contents/MacOS/Electron" >/dev/null && { echo "the app did not quit; not swapping" >&2; exit 3; }
BK="$DIST/backup-bundle-$(date +%Y-%m-%d)-$OLDV"
mkdir -p "$BK" && mv "$CUR" "$BK/WorkMate.app"
mv "$NEW" "$CUR"
open "$CUR"
for _ in $(seq 1 40); do pgrep -f "$PAT" >/dev/null && { echo "new app running (pid $(pgrep -f "$PAT" | head -1)); old bundle kept in $BK"; exit 0; }; /bin/sleep 0.5; done
echo "the new app did not start; restoring the old bundle" >&2
pkill -f "dist/WorkMate.app/Contents/MacOS/Electron" || true
/bin/rm -rf "$CUR" && mv "$BK/WorkMate.app" "$CUR" && open "$CUR"
exit 4
