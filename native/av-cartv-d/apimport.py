# SPDX-License-Identifier: GPL-3.0-or-later
"""apimport.py - a video sent from the phone (the remote page's upload) -> the files ytdec and the car's player read.

  apimport.py <dir> [--title T]      the source on stdin: a regular file (the daemon opens it as root and hands the
                                     fd over), MP4 / MOV / M4V, not fragmented, H.264 video + AAC sound

Writes, as a fetch leaves a video's folder: <dir>/video.h264 (through video.h264.part) and index.bin (MGYI v1, the
records in decoding order), audio.m4a (the sound alone, a plain MP4 with the source's own sample entry) and meta.json
{title, channel, duration_s}. Run as the fetch uid: the source is a stranger's file, parsed here and never by root.
Events, one JSON line each: meta {w, h, duration_s, rotation}, progress {pct}, done {duration_s, rotation}, error {msg}.
error msg starts with a word the daemon maps to the phone's text: hevc, codec, audio, noaudio, novideo, format, space.
Only the standard library (mgu-python), Python 3.8.
"""
import argparse
import json
import os
import stat
import struct
import sys
from fractions import Fraction

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # -I leaves the script's folder out
import aphls as H     # noqa: E402  (HDR, REC: the MGYI header and records)
import ytfetch as Y   # noqa: E402  (boxes, kid, AnnexB, flat_moov, box)

MOOV_MAX = 256 << 20     # a moov bigger than this is not a phone's video
AUDIO_CHUNK = 64         # samples a chunk in audio.m4a (~1.4 s of 48 kHz AAC)


class Bad(Exception):
    pass


def emit(**kw):
    sys.stdout.write(json.dumps(kw) + '\n')
    sys.stdout.flush()


def top_boxes(f, size):
    """[(type, start, end)] of the file's top-level boxes, read by seeking (the mdat is never read here)"""
    out, at = [], 0
    while at + 8 <= size:
        f.seek(at)
        h = f.read(16)
        n, t = struct.unpack_from('>I4s', h)
        hdr = 8
        if n == 1:
            if len(h) < 16:
                raise Bad('format: truncated box')
            n, hdr = struct.unpack_from('>Q', h, 8)[0], 16
        elif n == 0:
            n = size - at
        if n < hdr:
            raise Bad('format: bad box')
        if at + n > size:
            if t == b'mdat':     # a cut file: what is there may still hold every sample the moov names
                n = size - at
            else:
                raise Bad('format: truncated file')
        out.append((t, at, at + n))
        at += n
    return out


def read_moov(f, size):
    tops = top_boxes(f, size)
    if not tops or tops[0][0] not in (b'ftyp', b'wide', b'free', b'skip', b'mdat', b'moov', b'pnot'):
        raise Bad('format: not an MP4 or MOV file')
    if any(t == b'moof' for t, _, _ in tops):
        raise Bad('format: fragmented MP4 is not supported')
    m = next(((s, e) for t, s, e in tops if t == b'moov'), None)
    if m is None:
        raise Bad('format: no moov (the file is not complete)')
    if m[1] - m[0] > MOOV_MAX:
        raise Bad('format: moov too large')
    f.seek(m[0])
    return f.read(m[1] - m[0])


def table(b, st, ste, name):
    """(payload start, end) of a box in stbl, or None"""
    try:
        return Y.kid(b, st, ste, name)
    except ValueError:
        return None


def track(moov, s, e):
    """one trak -> dict(kind, ts, entry type, entry bytes (the stsd's first entry, with its header), stsd box, samples:
    [(offset, size, dts, cto)], keys: set of sample indexes or None (all key), media_time, matrix rotation, w, h)"""
    hs, _ = Y.kid(moov, s, e, b'mdia', b'hdlr')
    kind = moov[hs + 8:hs + 12]
    ms, _ = Y.kid(moov, s, e, b'mdia', b'mdhd')
    ts = struct.unpack_from('>I', moov, ms + (20 if moov[ms] == 1 else 12))[0]
    if not ts:
        raise Bad('format: timescale 0')
    st, ste = Y.kid(moov, s, e, b'mdia', b'minf', b'stbl')
    ds, de = Y.kid(moov, st, ste, b'stsd')
    if struct.unpack_from('>I', moov, ds + 4)[0] < 1:
        raise Bad('format: empty stsd')
    es = ds + 8
    elen = struct.unpack_from('>I', moov, es)[0]
    etype = moov[es + 4:es + 8]
    entry = moov[es:es + elen]
    # sample sizes
    zs = table(moov, st, ste, b'stsz')
    if zs:
        one, n = struct.unpack_from('>II', moov, zs[0] + 4)
        sizes = [one] * n if one else list(struct.unpack_from('>%dI' % n, moov, zs[0] + 12))
    else:
        z2 = table(moov, st, ste, b'stz2')
        if not z2:
            raise Bad('format: no sample sizes')
        bits, n = moov[z2[0] + 7], struct.unpack_from('>I', moov, z2[0] + 8)[0]
        raw = moov[z2[0] + 12:z2[1]]
        if bits == 16:
            sizes = list(struct.unpack_from('>%dH' % n, raw))
        elif bits == 8:
            sizes = list(raw[:n])
        else:
            sizes = [(raw[i // 2] >> (4 if i % 2 == 0 else 0)) & 15 for i in range(n)]
    n = len(sizes)
    # chunk offsets
    co = table(moov, st, ste, b'stco')
    if co:
        cn = struct.unpack_from('>I', moov, co[0] + 4)[0]
        chunks = struct.unpack_from('>%dI' % cn, moov, co[0] + 8)
    else:
        co = table(moov, st, ste, b'co64')
        if not co:
            raise Bad('format: no chunk offsets')
        cn = struct.unpack_from('>I', moov, co[0] + 4)[0]
        chunks = struct.unpack_from('>%dQ' % cn, moov, co[0] + 8)
    sc = table(moov, st, ste, b'stsc')
    if not sc:
        raise Bad('format: no stsc')
    scn = struct.unpack_from('>I', moov, sc[0] + 4)[0]
    runs = [struct.unpack_from('>III', moov, sc[0] + 8 + 12 * i)[:2] for i in range(scn)]
    offsets = sample_offsets(chunks, runs, sizes)
    # times
    tt = table(moov, st, ste, b'stts')
    if not tt:
        raise Bad('format: no stts')
    durs = []
    for i in range(struct.unpack_from('>I', moov, tt[0] + 4)[0]):
        c, d = struct.unpack_from('>II', moov, tt[0] + 8 + 8 * i)
        durs.extend([d] * c)
    if len(durs) < n:
        durs.extend([durs[-1] if durs else 1] * (n - len(durs)))
    ctos = [0] * n
    ct = table(moov, st, ste, b'ctts')
    if ct:
        signed = moov[ct[0]] == 1
        i = 0
        for k in range(struct.unpack_from('>I', moov, ct[0] + 4)[0]):
            c, v = struct.unpack_from('>Ii' if signed else '>II', moov, ct[0] + 8 + 8 * k)
            if not signed and v >= 1 << 31:
                v -= 1 << 32      # (QuickTime writes negative offsets in a version 0 box)
            for _ in range(c):
                if i < n:
                    ctos[i] = v
                i += 1
    keys = None
    ss = table(moov, st, ste, b'stss')
    if ss:
        kn = struct.unpack_from('>I', moov, ss[0] + 4)[0]
        keys = set(x - 1 for x in struct.unpack_from('>%dI' % kn, moov, ss[0] + 8))
    samples, dts = [], 0
    for i in range(n):
        samples.append((offsets[i], sizes[i], dts, ctos[i]))
        dts += durs[i]
    # the edit list's first media time (where the track's shown part starts), the display rotation, the size
    media_time = 0
    try:
        es2, _ = Y.kid(moov, s, e, b'edts', b'elst')
        ver, cnt = moov[es2], struct.unpack_from('>I', moov, es2 + 4)[0]
        at = es2 + 8
        for _ in range(cnt):
            if ver == 1:
                _, mt = struct.unpack_from('>Qq', moov, at)
                at += 20
            else:
                _, mt = struct.unpack_from('>Ii', moov, at)
                at += 12
            if mt >= 0:
                media_time = mt
                break
    except ValueError:
        pass
    ks, _ = Y.kid(moov, s, e, b'tkhd')
    mo = ks + (52 if moov[ks] == 1 else 40)   # tkhd: version/flags, the times and ids, reserved, layer/group/volume
    a, b_ = struct.unpack_from('>ii', moov, mo)
    rotation = {(0, 1): 90, (-1, 0): 180, (0, -1): 270}.get((a >> 16, b_ >> 16), 0)
    return dict(kind=kind, ts=ts, etype=etype, entry=entry, stsd=moov[ds - 8:de], samples=samples, durs=durs,
                keys=keys, media_time=media_time, rotation=rotation)


def sample_offsets(chunks, runs, sizes):
    """stco/co64 + stsc + stsz -> each sample's file offset"""
    out, s = [], 0
    for r, (first, per) in enumerate(runs):
        last = runs[r + 1][0] - 1 if r + 1 < len(runs) else len(chunks)
        for c in range(first - 1, min(last, len(chunks))):
            at = chunks[c]
            for _ in range(per):
                if s >= len(sizes):
                    return out
                out.append(at)
                at += sizes[s]
                s += 1
    if len(out) < len(sizes):
        raise Bad('format: the chunk table names fewer samples than stsz')
    return out


def avc_config(entry):
    """an avc1/avc3 sample entry -> (avcC payload, w, h)"""
    w, h = struct.unpack_from('>HH', entry, 8 + 24)
    for t, s, e in Y.boxes(entry, 8 + 78):
        if t == b'avcC':
            return entry[s:e], w, h
    raise Bad('codec: H.264 without avcC')


class Progress:
    def __init__(self, total):
        self.total, self.done, self.said = max(1, total), 0, -1

    def add(self, n):
        self.done += n
        pct = min(99, self.done * 100 // self.total)
        if pct != self.said:
            self.said = pct
            emit(ev='progress', pct=pct)


def write_video(f, v, d, prog):
    """the video track -> video.h264.part (renamed at the end) + index.bin; returns (frames, max ms)"""
    if v['etype'] in (b'hvc1', b'hev1', b'dvh1', b'dvhe'):
        raise Bad('hevc: HEVC (H.265) video')
    if v['etype'] not in (b'avc1', b'avc3'):
        raise Bad('codec: ' + v['etype'].decode('latin-1', 'replace').strip() + ' video')
    avcc, w, h = avc_config(v['entry'])
    conv = Y.AnnexB(avcc)
    samples, keys = v['samples'], v['keys']
    first = 0 if keys is None else min(keys) if keys else None
    if first is None:
        raise Bad('format: no keyframe')
    samples = samples[first:]
    # 0 ms: the edit list's start (the frame the phone shows first), else the earliest presentation time
    base = v['media_time'] if v['media_time'] else min(s[2] + s[3] for s in samples)
    steps = sorted(b[2] - a[2] for a, b in zip(samples, samples[1:]) if b[2] > a[2])
    step = steps[len(steps) // 2] if steps else v['ts'] // 30 or 1
    fps = Fraction(v['ts'], step).limit_denominator(1001)
    fn, fd = (fps.numerator, fps.denominator) if 0 < fps.numerator < 65536 else (30, 1)
    vpath, ipath = os.path.join(d, 'video.h264.part'), os.path.join(d, 'index.bin')
    recs, pos, max_ms = [], 0, 0
    with open(vpath, 'wb') as out:
        for i, (off, sz, dts, cto) in enumerate(samples):
            f.seek(off)
            data = f.read(sz)
            if len(data) != sz:
                raise Bad('format: a video sample is outside the file (the file is not complete)')
            au = conv.convert(data)
            k = 1 if (i == 0 or keys is None or (i + first) in keys) else 0
            ms = max(0, round((dts + cto - base) * 1000 / v['ts']))
            max_ms = max(max_ms, ms)
            out.write(au)
            recs.append(H.REC.pack(ms, pos, len(au), k))
            pos += len(au)
            prog.add(sz)
    with open(ipath, 'wb') as o:
        o.write(H.HDR.pack(b'MGYI', 1, w, h, fn, fd, len(recs), bytes(4)))
        o.write(b''.join(recs))
    os.replace(vpath, os.path.join(d, 'video.h264'))
    return len(recs), max_ms, w, h


def write_audio(f, a, d, prog):
    """the sound track -> audio.m4a: ftyp + moov (the source's own stsd) + mdat, chunks of AUDIO_CHUNK samples"""
    if a['etype'] != b'mp4a':
        raise Bad('audio: ' + a['etype'].decode('latin-1', 'replace').strip() + ' sound')
    samples, durs = a['samples'], a['durs'][:len(a['samples'])]
    sizes = [s[1] for s in samples]
    chunks = [[None, min(AUDIO_CHUNK, len(samples) - i)] for i in range(0, len(samples), AUDIO_CHUNK)]
    ftyp = Y.box(b'ftyp', b'M4A ', struct.pack('>I', 0x200), b'M4A isomiso2')
    head = len(ftyp) + len(Y.flat_moov(a['ts'], a['stsd'], durs, sizes, chunks, [0] * len(chunks))) + 8
    offsets, o, i = [], head, 0
    for _, k in chunks:
        offsets.append(o)
        o += sum(sizes[i:i + k])
        i += k
    if o > 0xffffffff:
        raise Bad('audio: sound over 4 GB')
    tmp = os.path.join(d, 'audio.m4a.part')
    with open(tmp, 'wb') as g:
        g.write(ftyp + Y.flat_moov(a['ts'], a['stsd'], durs, sizes, chunks, offsets) + struct.pack('>I4s', o - head + 8, b'mdat'))
        for off, sz, _, _ in samples:
            f.seek(off)
            data = f.read(sz)
            if len(data) != sz:
                raise Bad('format: a sound sample is outside the file (the file is not complete)')
            g.write(data)
            prog.add(sz)
    os.replace(tmp, os.path.join(d, 'audio.m4a'))
    return sum(durs) * 1000 // a['ts']


def run(f, d, title):
    size = os.fstat(f.fileno()).st_size
    moov = read_moov(f, size)
    tracks = []
    for t, s, e in Y.boxes(moov, 8):
        if t == b'trak':
            try:
                tracks.append(track(moov, s, e))
            except (ValueError, struct.error, IndexError):
                continue      # a track this cannot read (a timecode, chapters...): left out
    v = next((t for t in tracks if t['kind'] == b'vide'), None)
    a = next((t for t in tracks if t['kind'] == b'soun'), None)
    if v is None:
        if any(t['etype'] in (b'hvc1', b'hev1') for t in tracks):
            raise Bad('hevc: HEVC (H.265) video')
        raise Bad('novideo: no video in the file')
    if v['etype'] in (b'hvc1', b'hev1', b'dvh1', b'dvhe'):
        raise Bad('hevc: HEVC (H.265) video')
    if a is None:
        raise Bad('noaudio: no sound in the file (the car plays the picture to the sound\'s clock)')
    if a['etype'] != b'mp4a':
        raise Bad('audio: ' + a['etype'].decode('latin-1', 'replace').strip() + ' sound')
    dur_s = round(max(sum(v['durs']) / v['ts'], sum(a['durs']) / a['ts']))
    emit(ev='meta', duration_s=dur_s, rotation=v['rotation'])
    prog = Progress(sum(s[1] for s in v['samples']) + sum(s[1] for s in a['samples']))
    write_audio(f, a, d, prog)
    frames, max_ms, w, h = write_video(f, v, d, prog)
    with open(os.path.join(d, 'meta.json.tmp'), 'w') as m:
        json.dump({'title': title, 'channel': 'From the phone', 'duration_s': dur_s, 'w': w, 'h': h, 'rotation': v['rotation'],
                   'local': True}, m)
    os.replace(os.path.join(d, 'meta.json.tmp'), os.path.join(d, 'meta.json'))
    emit(ev='done', duration_s=dur_s, frames=frames, w=w, h=h, rotation=v['rotation'])


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('dir')
    ap.add_argument('--title', default='')
    a = ap.parse_args(argv)
    try:
        f = os.fdopen(os.dup(sys.stdin.fileno()), 'rb')
        with f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                raise Bad('format: the source is not a file')
            run(f, a.dir, a.title[:300])
    except Bad as e:
        emit(ev='error', msg=str(e))
        return 1
    except OSError as e:
        emit(ev='error', msg=('space: ' if e.errno == 28 else 'format: ') + (e.strerror or str(e)))
        return 1
    except (ValueError, struct.error, IndexError, KeyError) as e:
        emit(ev='error', msg='format: ' + str(e)[:200])
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
