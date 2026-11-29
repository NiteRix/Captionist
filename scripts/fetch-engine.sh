#!/usr/bin/env bash
# Fetches the built-in speech engine and lays it out the way the panel expects:
#
#   OUT/bin/sherpa-onnx-offline[.exe]           sherpa-onnx, fully static
#   OUT/models/parakeet-tdt-0.6b-v3/*           NVIDIA Parakeet TDT 0.6B v3, int8
#   OUT-test/                                   the model's own test clips (not shipped)
#
#   scripts/fetch-engine.sh windows|mac OUT
#
# Every file that ends up in the installer is checked against a pinned SHA-256,
# so an upstream re-upload cannot change what ships without this file changing.
set -euo pipefail

PLATFORM="${1:?windows or mac}"
OUT="${2:?output folder}"
SHERPA_VERSION="2.0.3"
BASE="https://github.com/k2-fsa/sherpa-onnx/releases/download"
MODEL="sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"

case "$PLATFORM" in
  windows)
    PKG="sherpa-onnx-v${SHERPA_VERSION}-win-x64-static-MT-Release-no-tts"
    EXE="sherpa-onnx-offline.exe"
    EXE_SHA="ba35600650dad5d3c0e8ab7efe4264960e2fed960c0e360787c0b5b3df4924ec" ;;
  mac)
    PKG="sherpa-onnx-v${SHERPA_VERSION}-osx-universal2-static-no-tts"
    EXE="sherpa-onnx-offline"
    EXE_SHA="f473ffc02e9dc28e432ac7981320345ee2022520e513df3f902f316514499c8f" ;;
  *) echo "unknown platform $PLATFORM"; exit 1 ;;
esac

sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
check() {
  local got; got="$(sha "$1")"
  if [ "$got" != "$2" ]; then echo "CHECKSUM MISMATCH: $1"; echo "  want $2"; echo "  got  $got"; exit 1; fi
  echo "ok  $(basename "$1")"
}
fetch() {  # url dest
  for i in 1 2 3 4; do
    curl -fsSL --retry 3 -o "$2" "$1" && return 0
    echo "download failed ($i), retrying"; sleep $((i * 5))
  done
  return 1
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT/bin" "$OUT/models/parakeet-tdt-0.6b-v3" "$OUT-test"

echo "== sherpa-onnx $SHERPA_VERSION ($PLATFORM)"
fetch "$BASE/v${SHERPA_VERSION}/${PKG}.tar.bz2" "$WORK/engine.tar.bz2"
tar xjf "$WORK/engine.tar.bz2" -C "$WORK" "${PKG}/bin/${EXE}"
cp "$WORK/${PKG}/bin/${EXE}" "$OUT/bin/${EXE}"
chmod +x "$OUT/bin/${EXE}"
check "$OUT/bin/${EXE}" "$EXE_SHA"
rm -rf "$WORK/engine.tar.bz2" "$WORK/${PKG}"

echo "== Parakeet TDT 0.6B v3 (int8)"
fetch "$BASE/asr-models/${MODEL}.tar.bz2" "$WORK/model.tar.bz2"
tar xjf "$WORK/model.tar.bz2" -C "$WORK"
D="$OUT/models/parakeet-tdt-0.6b-v3"
for f in encoder.int8.onnx decoder.int8.onnx joiner.int8.onnx tokens.txt; do cp "$WORK/$MODEL/$f" "$D/$f"; done
cp "$WORK/$MODEL/test_wavs/"*.wav "$OUT-test/"
check "$D/encoder.int8.onnx" 1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479
check "$D/decoder.int8.onnx" 0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5
check "$D/joiner.int8.onnx"  cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98
check "$D/tokens.txt"        d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d

# The model's licence travels with it.
cat > "$D/LICENSE.txt" <<'TXT'
Parakeet TDT 0.6B v3 by NVIDIA, licensed under CC-BY-4.0
(https://creativecommons.org/licenses/by/4.0/).
Source: https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3
Converted to ONNX (int8) by the sherpa-onnx project:
https://github.com/k2-fsa/sherpa-onnx  (Apache-2.0)
TXT

du -sh "$OUT"/bin/* "$D"
