# SPDX-License-Identifier: GPL-3.0-or-later
"""apimport.py (a video from the phone -> the player's files) on MP4 files made here with aphls.write_mp4.

    python3 -I test/test_apimport.py

Covers: H.264 + AAC (index valid, B-frame order, SPS/PPS before the keyframe, ms from the earliest picture),
audio.m4a (every sample, the source's sample entry), meta.json, a portrait video's rotation, HEVC / no sound /
not an MP4 refused with the daemon's words, stsc with several samples a chunk, a cut file.
"""
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HERE)
import aphls as H      # noqa: E402
import ytfetch as Y    # noqa: E402
import apimport as A   # noqa: E402

FAILS = []


def check(cond, what):
    print(('ok   ' if cond else 'FAIL ') + what, flush=True)
    if not cond:
        FAILS.append(what)


SPS = bytes([0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0x50])
PPS = bytes([0x68, 0xeb, 0xe3, 0xcb])


def nal(b):
    return struct.pack('>I', len(b)) + b


def video_samples(n=30):
    """I P B B P B B ... in decoding order, 30 fps at ts 600 (20 a frame), cto as a phone writes it"""
    out = []
    for i in range(n):
        key = i % 15 == 0
        body = (b'\x65' if key else b'\x41') + bytes([i & 255]) * (40 + i)
        cto = 40 if key or i % 3 == 1 else 0
        out.append((nal(body), 20, cto, key))
    return out


def audio_samples(n=50):
    return [(bytes([0x21, i & 255]) * (100 + i % 7), 1024, 0, True) for i in range(n)]


def make(path, video=True, audio=True, entry=None):
    tracks = []
    if video:
        tracks.append(('vide', 600, video_samples(), {'entry': entry or H.avc_entry(SPS, PPS, 640, 360), 'w': 640, 'h': 360}))
    if audio:
        asc = bytes([0x11, 0x90])   # AAC LC, 48 kHz, stereo
        tracks.append(('soun', 48000, audio_samples(), {'entry': H.aac_entry(asc, 2, 48000)}))
    H.write_mp4(path, tracks)


def run(src, d, title='Film'):
    os.makedirs(d, exist_ok=True)
    with open(src, 'rb') as f:
        p = subprocess.run([sys.executable, '-I', os.path.join(HERE, 'apimport.py'), d, '--title', title], stdin=f,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
    evs = [json.loads(l) for l in p.stdout.decode().splitlines() if l.strip()]
    return p.returncode, evs, p.stderr.decode()


def moov_of(path):
    with open(path, 'rb') as f:
        return A.read_moov(f, os.path.getsize(path))


tmp = tempfile.mkdtemp(prefix='apimport-')
try:
    # ---- H.264 + AAC
    src = os.path.join(tmp, 'a.mp4')
    make(src)
    d = os.path.join(tmp, 'out')
    code, evs, err = run(src, d)
    check(code == 0, 'H.264 + AAC imported (exit %s %s)' % (code, err[-300:]))
    done = [e for e in evs if e['ev'] == 'done']
    check(len(done) == 1 and done[0]['frames'] == 30 and done[0]['rotation'] == 0, 'done: 30 frames, no rotation')
    check(any(e['ev'] == 'progress' for e in evs), 'progress events')
    check(sorted(os.listdir(d)) == ['audio.m4a', 'index.bin', 'meta.json', 'video.h264'], 'the folder holds what a fetch leaves: %s' % os.listdir(d))
    n = Y.validate(os.path.join(d, 'index.bin'), os.path.join(d, 'video.h264'))
    check(n == 30, 'index valid, 30 records')
    with open(os.path.join(d, 'index.bin'), 'rb') as f:
        data = f.read()
    hdr = H.HDR.unpack_from(data)
    check(hdr[2:6] == (640, 360, 30, 1), 'header: 640x360 at 30 fps (%r)' % (hdr[2:6],))
    recs = [H.REC.unpack_from(data, H.HDR.size + i * H.REC.size) for i in range(n)]
    check(recs[0][0] == 0 and recs[0][3] == 1, 'first record: 0 ms, key')
    check([r[3] for r in recs].count(1) == 2 and recs[15][3] == 1, 'keyframes at 0 and 15')
    # frame 1 (a P shown at 20+40-40 = 20 ms after the first): pts 60, base 40 -> 33 ms
    check(recs[1][0] == round((20 + 40 - 40) * 1000 / 600), 'B-frame order: the P frame\'s time from its cto (%d)' % recs[1][0])
    with open(os.path.join(d, 'video.h264'), 'rb') as f:
        vb = f.read()
    first = vb[:recs[0][2]]
    types = [x[0] & 31 for x in H.nals(first)]
    check(types[:3] == [7, 8, 5], 'SPS, PPS, then the IDR in the first access unit (%r)' % types)
    meta = json.load(open(os.path.join(d, 'meta.json')))
    check(meta['title'] == 'Film' and meta['channel'] == 'From the phone' and meta['duration_s'] == 1 and meta['local'] is True, 'meta.json: title, duration (%r)' % meta)
    # audio.m4a: every sample, in order, the AAC entry kept
    am = moov_of(os.path.join(d, 'audio.m4a'))
    ts, te = Y.kid(am, 8, len(am), b'trak')
    t = A.track(am, ts, te)
    check(t['kind'] == b'soun' and t['etype'] == b'mp4a' and t['ts'] == 48000 and len(t['samples']) == 50, 'audio.m4a: 50 AAC samples at 48 kHz')
    with open(os.path.join(d, 'audio.m4a'), 'rb') as f:
        ok = True
        for (off, sz, _, _), want in zip(t['samples'], audio_samples()):
            f.seek(off)
            ok = ok and f.read(sz) == want[0]
    check(ok, 'audio.m4a: the bytes of every sample as in the source')

    # ---- a portrait video (tkhd rotated 90 degrees)
    b = bytearray(open(src, 'rb').read())
    k = b.find(b'tkhd')
    m = b.find(H.MATRIX, k)
    b[m:m + 36] = struct.pack('>9i', 0, 0x10000, 0, -0x10000, 0, 0, 0, 0, 0x40000000)
    rot = os.path.join(tmp, 'rot.mov')
    open(rot, 'wb').write(bytes(b))
    code, evs, _ = run(rot, os.path.join(tmp, 'rot'))
    check(code == 0 and evs[-1].get('rotation') == 90, 'portrait: rotation 90 said')

    # ---- HEVC
    b = bytearray(open(src, 'rb').read())
    i = b.find(b'avc1')
    b[i:i + 4] = b'hvc1'
    hv = os.path.join(tmp, 'hevc.mov')
    open(hv, 'wb').write(bytes(b))
    code, evs, _ = run(hv, os.path.join(tmp, 'hevc'))
    check(code == 1 and evs[-1]['ev'] == 'error' and evs[-1]['msg'].startswith('hevc:'), 'HEVC refused: %r' % evs[-1:])

    # ---- no sound
    ns = os.path.join(tmp, 'mute.mp4')
    make(ns, audio=False)
    code, evs, _ = run(ns, os.path.join(tmp, 'mute'))
    check(code == 1 and evs[-1]['msg'].startswith('noaudio:'), 'no sound refused')

    # ---- not an MP4
    junk = os.path.join(tmp, 'x.mp4')
    open(junk, 'wb').write(b'\x1aE\xdf\xa3' + b'\0' * 100)
    code, evs, _ = run(junk, os.path.join(tmp, 'junk'))
    check(code == 1 and evs[-1]['msg'].startswith('format:'), 'not an MP4 refused: %r' % evs[-1:])

    # ---- a cut file (the upload stopped): refused, never a crash
    cut = os.path.join(tmp, 'cut.mp4')
    open(cut, 'wb').write(open(src, 'rb').read()[:600])
    code, evs, _ = run(cut, os.path.join(tmp, 'cut'))
    check(code == 1 and evs[-1]['msg'].startswith('format:'), 'a cut file refused: %r' % evs[-1:])

    # ---- stsc: several samples a chunk, runs of different lengths
    offs = A.sample_offsets([100, 1000, 5000], [(1, 2), (3, 3)], [10, 20, 30, 40, 50, 60, 70][:7])
    check(offs == [100, 110, 1000, 1030, 5000, 5050, 5110], 'stsc runs -> offsets %r' % offs)
finally:
    shutil.rmtree(tmp, ignore_errors=True)

print('%d failed' % len(FAILS) if FAILS else 'all passed')
sys.exit(1 if FAILS else 0)
