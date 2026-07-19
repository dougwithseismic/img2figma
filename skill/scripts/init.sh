#!/usr/bin/env bash
# Scaffold an img2figma project.
#   init.sh <target-dir> <source-image>
# Creates the project, copies the toolchain and plugin, installs Playwright.
set -euo pipefail

SKILL="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIR="${1:?usage: init.sh <target-dir> <source-image>}"
SRC="${2:?usage: init.sh <target-dir> <source-image>}"

[ -f "$SRC" ] || { echo "source image not found: $SRC" >&2; exit 1; }

mkdir -p "$DIR"/{src,assets,plugin,out}
cp "$SKILL"/scripts/{render.mjs,extract.mjs,sim.mjs,measure.py} "$DIR/src/"
cp "$SKILL"/plugin/{code.js,manifest.json,ui.html} "$DIR/plugin/"
cp "$SRC" "$DIR/assets/source.png"

cat > "$DIR/package.json" <<'JSON'
{ "name": "img2figma-project", "private": true, "type": "module" }
JSON

cat > "$DIR/index.html" <<'HTML'
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>measured reconstruction</title>
<style>
  /* Set these to the MEASURED panel bounds before building anything. */
  :root { --w: 1000px; --h: 700px; }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { background: #222; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
  /* flex: none — without it <body>'s flex context shrinks the frame to the
     viewport and every measurement is taken against the wrong width. */
  #frame {
    position: relative; flex: none; width: var(--w); height: var(--h);
    background: #fff; overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
</style>
</head>
<body>
  <div id="frame"><!-- build here, against measured values only --></div>
</body>
</html>
HTML

cd "$DIR"
if command -v pnpm >/dev/null 2>&1; then pnpm add playwright@latest >/dev/null 2>&1
else npm i playwright@latest >/dev/null 2>&1; fi
npx playwright install chromium >/dev/null 2>&1 || true

cat <<EOF

img2figma project ready: $DIR

  1. measure  assets/source.png  -> panel bounds + element geometry
  2. set --w/--h in index.html, build against measured values
  3. node src/render.mjs
  4. python3 src/measure.py out/target.png out/render.png     # iterate to +/-2px
  5. node src/extract.mjs                                     # READ THE WARNINGS
  6. node src/sim.mjs
  7. Figma > Plugins > Development > Import from manifest -> plugin/manifest.json

Remember: dark ink on light needs INVERT=True in src/measure.py.
EOF
