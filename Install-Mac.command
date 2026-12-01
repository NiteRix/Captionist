#!/bin/bash
#
# Captionist installer for macOS.
# Copies the panel into Premiere's user extension folder and tells CEP that
# unsigned extensions may load. No admin rights required.
#
# Flags: --silent

set -u

EXT_ID="com.niterix.captionist"
DEST="$HOME/Library/Application Support/Adobe/CEP/extensions/$EXT_ID"
SILENT=0

for arg in "$@"; do
  case "$arg" in
    --silent) SILENT=1 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo
echo "  ==========================================="
echo "    Captionist for Premiere Pro"
echo "  ==========================================="
echo

# --- locate the payload ------------------------------------------------------
SRC=""
for candidate in "$HERE/extension" "$HERE/../../extension" "$HERE/../extension"; do
  if [ -f "$candidate/CSXS/manifest.xml" ]; then
    SRC="$(cd "$candidate" && pwd)"
    break
  fi
done

if [ -z "$SRC" ]; then
  echo "  [X] Could not find the \"extension\" folder next to this installer."
  echo "      Keep Install-Mac.command in the same folder as \"extension\"."
  [ "$SILENT" = "0" ] && read -r -p "  Press return to close." _
  exit 1
fi

if pgrep -x "Adobe Premiere Pro" >/dev/null 2>&1; then
  echo "  [!] Premiere Pro is open. The panel appears after you restart it."
  echo
fi

# --- copy --------------------------------------------------------------------
echo "  Installing to:"
echo "    $DEST"
echo

# The speech model (640 MB) is kept across updates: set it aside, replace
# everything else, put it back.
KEEP="$DEST-model-keep"
if [ -d "$DEST/models" ]; then
  rm -rf "$KEEP"
  mv "$DEST/models" "$KEEP"
fi
rm -rf "$DEST"
mkdir -p "$DEST"
if ! cp -R "$SRC/." "$DEST/"; then
  echo "  [X] Copy failed."
  [ -d "$KEEP" ] && [ ! -d "$DEST/models" ] && mv "$KEEP" "$DEST/models"
  [ "$SILENT" = "0" ] && read -r -p "  Press return to close." _
  exit 1
fi
if [ -d "$KEEP" ]; then
  rm -rf "$DEST/models"
  mv "$KEEP" "$DEST/models"
  echo "  [ok] Kept the speech model you already had - nothing to download again."
fi
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
echo "  [ok] Panel files copied."

# --- allow unsigned extensions ----------------------------------------------
for v in 6 7 8 9 10 11 12; do
  defaults write "com.adobe.CSXS.$v" PlayerDebugMode 1 2>/dev/null || true
done
killall cfprefsd >/dev/null 2>&1 || true
echo "  [ok] Unsigned extensions enabled for CEP 6-12."

# --- tools -------------------------------------------------------------------
# The speech engine and its model ship in the zip. ffmpeg, which reads your
# timeline's audio, still comes from Homebrew on macOS.
chmod +x "$DEST/bin/"* 2>/dev/null || true
if [ -x "$DEST/bin/sherpa-onnx-offline" ]; then
  echo "  [ok] Speech engine installed. The first time you open the panel it"
  echo "       downloads its speech model (about 640 MB, once)."
else
  echo "  [X] The speech engine is missing from this download. Get the zip again"
  echo "      from the releases page."
fi

if command -v ffmpeg >/dev/null 2>&1; then
  echo "  [ok] ffmpeg is available."
else
  echo "  [!] ffmpeg was not found. Install it with:"
  echo "          brew install ffmpeg"
  echo "      Or point the panel at your own copy in its Details section."
fi


echo
echo "  ==========================================="
echo "    Done."
echo
echo "    Restart Premiere Pro, then open:"
echo "      Window  >  Extensions  >  Captionist"
echo "  ==========================================="
echo
[ "$SILENT" = "0" ] && read -r -p "  Press return to close." _
exit 0
