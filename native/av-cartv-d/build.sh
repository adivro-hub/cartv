#!/bin/sh
# Packs dist/av-cartv-d@<version>.tgz: ytdlp.pyz from the pinned yt-dlp release (tools/build_pyz.sh),
# the jpeg-js decoder (tools/vendor_jpeg.sh, if missing), the tests, ytdec, then the MGU Store's packer.
# Usage: MGU_STORE=<a clone of the MGU Store> ./build.sh [path/to/ytdec]   (default ../ytdec/build/target/ytdec)
# Needs curl, openssl, shasum or sha256sum, Node 22+, Python 3.12 (PYTHON=...), ffmpeg for the fetcher tests.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
ytdec=${1:-$here/../ytdec/build/target/ytdec}
: "${MGU_STORE:?set MGU_STORE to a clone of github.com/robertnisipeanu/mgu-store (its deploy/hu packs the tool kit)}"
py=${PYTHON:-python3.12}
file "$ytdec" | grep -q 'ELF 64-bit.*x86-64' || { echo "build.sh: $ytdec is not an x86-64 ELF (cd ../ytdec && make target)" >&2; exit 1; }
SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(git -C "$here" log -1 --format=%ct 2>/dev/null || echo 0)}
export SOURCE_DATE_EPOCH   # ytdlp.pyz entries and the tool kit share one timestamp
sh "$here/tools/build_pyz.sh" "$py"
[ -f "$here/vendor/jpeg-js/decoder.js" ] || sh "$here/tools/vendor_jpeg.sh"
node "$here/test/test_ytd.js" >/dev/null
node "$here/test/test_thumb.js" >/dev/null
node "$here/test/test_apdaemon.js" >/dev/null
"$py" -I "$here/test/test_apfetch.py"
# the YouTube fetcher is no longer used for playback (apfetch.py is): its test only warns
"$py" -I "$here/test/test_ytfetch.py" || echo "build.sh: test_ytfetch.py failed (YouTube side, not used)" >&2
"$py" -I "$here/test/test_tvfetch.py"
node "$here/test/test_live.js" >/dev/null
node "$here/test/test_mine.js" >/dev/null
"$py" -I "$here/test/test_apjf.py" >/dev/null
"$py" -I "$here/test/test_apxt.py" >/dev/null
"$py" -I "$here/test/test_apimport.py" >/dev/null
node "$here/test/test_upload.js" >/dev/null
node "$here/test/test_proxy.js" >/dev/null
"$py" -I "$here/test/test_proxy.py"
cp "$ytdec" "$here/build/ytdec"
# the audio probe's tone (probe.js): 60 s, one step up every 5 s, a beep a second; raw AAC (ADTS) and MPEG-TS
sh "$here/tools/make_tone.sh" "$here/build"
node "$here/test/test_probe.js" "$here/build/probe.aac" "$here/build/probe.ts" >/dev/null
node "$MGU_STORE/deploy/hu" artifact "$here" --out "$here/dist"
