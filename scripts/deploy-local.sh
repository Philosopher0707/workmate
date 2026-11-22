#!/bin/bash
# Deploy the current source into the running desktop app without touching its executables
# (macOS will not launch a freshly built ad-hoc bundle on this machine; see AGENTS_LEARNING.md).
# Refuses while a task is running. Deploys committed `main` (DEPLOY_REF to choose), never the working tree.
# Backup of the replaced code: desktop/dist/backup-<date>/.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/desktop/dist/WorkMate.app/Contents/Resources/app/workmate"
PAT="dist/WorkMate.app/Contents/Resources/app/workmate/bin/workmate.js serve"
D=$(ps -ww -eo pid,command | grep -F "$PAT" | grep -v grep | awk '{print $1}' | head -1 || true)
if [ -n "$D" ]; then
  PORT=$(lsof -nP -a -p "$D" -iTCP -sTCP:LISTEN | awk 'NR>1{print $9}' | sed 's/.*://' | head -1)
  BUSY=$(python3 - "$PORT" <<'PY'
import json, re, sys, urllib.request
port = sys.argv[1]
page = urllib.request.urlopen(f"http://127.0.0.1:{port}/").read().decode()
tok = re.search(r'const TOKEN = "([0-9a-f]{32})"', page).group(1)
st = json.load(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/api/state", headers={"x-workmate-token": tok})))
print(len(st["running"]) + len(st.get("background", [])))
PY
)
  if [ "$BUSY" != "0" ]; then echo "refused: $BUSY task(s) running (or with sub-agents working in the background); try again when they finish" >&2; exit 2; fi
fi
BK="$ROOT/desktop/dist/backup-$(date +%Y-%m-%d)"
[ -d "$BK/workmate" ] || { mkdir -p "$BK"; ditto "$APP" "$BK/workmate"; }
# Deploy committed main only, never the working tree (it may hold a branch or half-done edits).
REF="${DEPLOY_REF:-main}"
SRC=$(mktemp -d)
trap '/bin/rm -rf "$SRC"' EXIT
git -C "$ROOT" archive "$REF" bin src public skills package.json README.md | tar -x -C "$SRC"
for d in bin src public skills; do /bin/rm -rf "${APP:?}/$d"; ditto "$SRC/$d" "$APP/$d"; done
/bin/cp -f "$SRC/package.json" "$SRC/README.md" "$APP/"
# The desktop shell's main script (plain JavaScript, not an executable; read when the app starts, so a change to it
# takes effect at the next launch of WorkMate).
git -C "$ROOT" show "$REF:desktop/main.cjs" > "$APP/../main.cjs.new" && /bin/mv -f "$APP/../main.cjs.new" "$APP/../main.cjs"
diff -rq "$SRC/src" "$APP/src" >/dev/null && echo "deployed $REF $(git -C "$ROOT" rev-parse --short "$REF")"
if [ -n "$D" ]; then
  kill -TERM "$D"
  for _ in $(seq 1 40); do N=$(ps -ww -eo pid,command | grep -F "$PAT" | grep -v grep | awk '{print $1}' | head -1 || true); [ -n "$N" ] && [ "$N" != "$D" ] && { echo "daemon restarted ($D -> $N)"; exit 0; }; /bin/sleep 0.5; done
  echo "daemon did not come back; open WorkMate again" >&2; exit 1
fi
