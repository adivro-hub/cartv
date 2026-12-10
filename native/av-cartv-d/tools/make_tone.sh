#!/bin/sh
# The audio probe's tone (probe.js) into <dir>/probe.aac (raw AAC, ADTS) and <dir>/probe.ts (MPEG-TS): 60 s, one step
# up every 5 s (330 Hz, then +55 Hz), a 0.8 s beep each second. Needs ffmpeg.   usage: make_tone.sh <dir>
# (no commas in the expression: ffmpeg's filter syntax would want them escaped)
set -eu
dir=$1
mkdir -p "$dir"
tone='aevalsrc=0.3*sin(2*PI*(330+55*floor(t/5))*t)*(1+sgn(0.8-t+floor(t)))/2:s=48000:d=60'
ffmpeg -nostdin -loglevel error -y -f lavfi -i "$tone" -ac 2 -c:a aac -b:a 96k -f adts "$dir/probe.aac"
ffmpeg -nostdin -loglevel error -y -f lavfi -i "$tone" -ac 2 -c:a aac -b:a 96k -f mpegts "$dir/probe.ts"
