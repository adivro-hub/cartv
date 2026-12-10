# SPDX-License-Identifier: GPL-3.0-or-later
"""aphls.py - HLS AntenaPlay -> fisierele RideTube (din prototipul x5-termene/proto/antenaplay/apfetch.py).

parse_m3u8 / pick_variant / split_urls: listele HLS (nginx-vod: pista video index-v1, audio index-a1).
TS: demultiplexor MPEG-TS (H.264 0x1B, AAC ADTS 0x0F). VideoOut: video.h264.part + index.bin (MGYI v1) pe masura
ce vin segmentele, in ordinea pe care o cere ytdec (octetii, inregistrarile, apoi numarul). AudioOut: cadrele AAC
-> audio.head.m4a / audio.m4a (MP4 simplu, cu etichetele udta date). Doar biblioteca standard (mgu-python).
"""
import os
import struct
import urllib.parse

HDR = struct.Struct('<4sHHHHHxxI4s8x')   # MGYI: 32 B, numarul de inregistrari la offset 16, codec la 20
REC = struct.Struct('<IQIB')             # 17 B: pts_ms, pos, size, key


def parse_m3u8(text, base):
    """-> ('master', [(attrs, url)]) sau ('media', [(duration, url)])"""
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    if not lines or lines[0] != '#EXTM3U':
        raise ValueError('nu e o lista HLS')
    if any(l.startswith('#EXT-X-STREAM-INF') for l in lines):
        out, attrs = [], None
        for l in lines:
            if l.startswith('#EXT-X-STREAM-INF:'):
                attrs = parse_attrs(l.split(':', 1)[1])
            elif attrs is not None and not l.startswith('#'):
                out.append((attrs, urllib.parse.urljoin(base, l)))
                attrs = None
        return 'master', out
    if any(l.startswith('#EXT-X-KEY') and 'METHOD=NONE' not in l for l in lines):
        raise ValueError('segmentele sunt criptate (EXT-X-KEY): nu continuam')
    out, dur = [], None
    for l in lines:
        if l.startswith('#EXTINF:'):
            dur = float(l.split(':', 1)[1].split(',')[0])
        elif dur is not None and not l.startswith('#'):
            out.append((dur, urllib.parse.urljoin(base, l)))
            dur = None
    return 'media', out


def parse_attrs(s):
    out, key, val, q, cur = {}, '', '', False, ''
    for ch in s + ',':
        if ch == '"':
            q = not q
        elif ch == ',' and not q:
            if '=' in cur:
                k, v = cur.split('=', 1)
                out[k.strip()] = v.strip()
            cur = ''
            continue
        cur += ch if ch != '"' else ''
    return out


def pick_variant(variants, height):
    def h(a):
        try:
            return int(a.get('RESOLUTION', '0x0').split('x')[1])
        except ValueError:
            return 0
    ok = [v for v in variants if h(v[0]) <= height] or variants
    return max(ok, key=lambda v: (h(v[0]), int(v[0].get('BANDWIDTH', 0))))


# ------------------------------------------------------------------ MPEG-TS -> PES
class TS:
    """Demultiplexor MPEG-TS minimal: PAT/PMT, apoi PES pentru H.264 (0x1B) si AAC ADTS (0x0F)."""

    def __init__(self, on_video, on_audio):
        self.on_video, self.on_audio = on_video, on_audio
        self.pmt_pid, self.vpid, self.apid = None, None, None
        self.buf = {}           # pid -> bytearray (PES in curs)

    def feed(self, data):
        if len(data) % 188:
            raise ValueError('segment TS cu lungime gresita')
        for i in range(0, len(data), 188):
            self.packet(data[i:i + 188])

    def packet(self, p):
        if p[0] != 0x47:
            raise ValueError('sincronizare TS pierduta')
        pusi = p[1] & 0x40
        pid = ((p[1] & 0x1F) << 8) | p[2]
        afc = (p[3] >> 4) & 3
        off = 4
        if afc in (2, 3):
            off += 1 + p[4]
        if afc in (0, 2) or off >= 188:
            return
        payload = p[off:]
        if pid == 0:
            self.pat(payload, pusi)
        elif pid == self.pmt_pid:
            self.pmt(payload, pusi)
        elif pid in (self.vpid, self.apid):
            if pusi:
                self.flush(pid)
                self.buf[pid] = bytearray(payload)
            elif pid in self.buf:
                self.buf[pid] += payload

    def pat(self, d, pusi):
        if pusi:
            d = d[1 + d[0]:]
        n = ((d[1] & 0x0F) << 8) | d[2]
        for i in range(8, 3 + n - 4, 4):
            prog = (d[i] << 8) | d[i + 1]
            if prog:
                self.pmt_pid = ((d[i + 2] & 0x1F) << 8) | d[i + 3]
                return

    def pmt(self, d, pusi):
        if pusi:
            d = d[1 + d[0]:]
        n = ((d[1] & 0x0F) << 8) | d[2]
        info = ((d[10] & 0x0F) << 8) | d[11]
        i = 12 + info
        while i < 3 + n - 4:
            st, pid = d[i], ((d[i + 1] & 0x1F) << 8) | d[i + 2]
            es = ((d[i + 3] & 0x0F) << 8) | d[i + 4]
            if st == 0x1B and self.vpid is None:
                self.vpid = pid
            elif st == 0x0F and self.apid is None:
                self.apid = pid
            i += 5 + es

    def flush(self, pid=None):
        for p in ([pid] if pid is not None else list(self.buf)):
            b = self.buf.pop(p, None)
            if not b or len(b) < 9 or b[0:3] != b'\x00\x00\x01':
                continue
            flags, hl = b[7], b[8]
            pts = ts90(b, 9) if flags & 0x80 else None
            dts = ts90(b, 14) if flags & 0xC0 == 0xC0 else pts
            es = bytes(b[9 + hl:])
            (self.on_video if p == self.vpid else self.on_audio)(pts, dts, es)


def ts90(b, i):
    return (((b[i] >> 1) & 7) << 30) | (b[i + 1] << 22) | ((b[i + 2] >> 1) << 15) | (b[i + 3] << 7) | (b[i + 4] >> 1)


# ------------------------------------------------------------------ H.264
def nals(au):
    """unitatile NAL dintr-un buffer Annex-B -> [bytes] (fara codul de start)"""
    out, i, n, start = [], 0, len(au), None
    while i + 3 <= n:
        if au[i] == 0 and au[i + 1] == 0 and (au[i + 2] == 1 or (i + 4 <= n and au[i + 2] == 0 and au[i + 3] == 1)):
            sc = 3 if au[i + 2] == 1 else 4
            if start is not None:
                out.append(au[start:i])
            start = i + sc
            i += sc
        else:
            i += 1
    if start is not None:
        out.append(au[start:])
    return [x.rstrip(b'\x00') or x for x in out if x]


class Bits:
    def __init__(self, data):
        self.d = bytearray()
        z = 0
        for b in data:              # scoate octetii de prevenire 0x03
            if z >= 2 and b == 3:
                z = 0
                continue
            self.d.append(b)
            z = z + 1 if b == 0 else 0
        self.p = 0

    def u(self, n):
        v = 0
        for _ in range(n):
            v = (v << 1) | ((self.d[self.p >> 3] >> (7 - (self.p & 7))) & 1)
            self.p += 1
        return v

    def ue(self):
        z = 0
        while self.u(1) == 0:
            z += 1
        return (1 << z) - 1 + self.u(z)

    def se(self):
        v = self.ue()
        return (v + 1) // 2 if v & 1 else -(v // 2)


def sps_size(sps):
    """latimea si inaltimea din SPS (nal_unit incluzand octetul de antet)"""
    b = Bits(sps[1:])
    profile = b.u(8); b.u(16); b.ue()
    cf = 1
    if profile in (100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135):
        cf = b.ue()
        if cf == 3:
            b.u(1)
        b.ue(); b.ue(); b.u(1)
        if b.u(1):
            for i in range(8 if cf != 3 else 12):
                if b.u(1):
                    last, nxt = 8, 8
                    for _ in range(16 if i < 6 else 64):
                        if nxt:
                            nxt = (last + b.se() + 256) % 256
                        last = nxt or last
    b.ue()
    poc = b.ue()
    if poc == 0:
        b.ue()
    elif poc == 1:
        b.u(1); b.se(); b.se()
        for _ in range(b.ue()):
            b.se()
    b.ue(); b.u(1)
    wm, hm = b.ue() + 1, b.ue() + 1
    frame_mbs = b.u(1)
    if not frame_mbs:
        b.u(1)
    b.u(1)
    w, h = wm * 16, hm * 16 * (2 - frame_mbs)
    if b.u(1):
        l, r, t, bo = b.ue(), b.ue(), b.ue(), b.ue()
        cx = 1 if cf == 0 else 2 if cf in (1, 2) else 1
        cy = (2 if cf == 1 else 1) * (2 - frame_mbs)
        w -= (l + r) * cx
        h -= (t + bo) * cy
    return w, h


# ------------------------------------------------------------------ AAC ADTS
SR = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]


def adts_frames(es, whole=False):
    """-> [(profile, sr_index, channels, raw_frame)]; whole: the frame with its ADTS header (CarTV's .aac pieces)"""
    out, i = [], 0
    while i + 7 <= len(es):
        if es[i] != 0xFF or (es[i + 1] & 0xF6) != 0xF0:
            i += 1
            continue
        prot_abs = es[i + 1] & 1
        prof = ((es[i + 2] >> 6) & 3) + 1
        sri = (es[i + 2] >> 2) & 0xF
        ch = ((es[i + 2] & 1) << 2) | (es[i + 3] >> 6)
        ln = ((es[i + 3] & 3) << 11) | (es[i + 4] << 3) | (es[i + 5] >> 5)
        hl = 7 if prot_abs else 9
        if ln < hl or i + ln > len(es):
            break
        out.append((prof, sri, ch, es[i:i + ln] if whole else es[i + hl:i + ln]))
        i += ln
    return out


# ------------------------------------------------------------------ MP4 (neframgmentat)
def box(t, *parts):
    body = b''.join(parts)
    return struct.pack('>I4s', 8 + len(body), t) + body


def full(t, flags, *parts):
    return box(t, struct.pack('>I', flags), *parts)


MATRIX = struct.pack('>9I', 0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000)


def desc(tag, body):
    return bytes([tag, 0x80, 0x80, 0x80, len(body)]) + body


def esds(cfg):
    # DecoderConfigDescriptor: objectType 0x40 (AAC), streamType audio, buffer 0, bitrate 0/0
    dcd = bytes([0x40, 0x15, 0, 0, 0]) + struct.pack('>II', 0, 0) + desc(0x05, cfg)
    es = struct.pack('>HB', 1, 0) + desc(0x04, dcd) + desc(0x06, b'\x02')
    return full(b'esds', 0, desc(0x03, es))


def run_length(vals):
    out = []
    for v in vals:
        if out and out[-1][1] == v:
            out[-1][0] += 1
        else:
            out.append([1, v])
    return out


def trak(tid, kind, ts, samples, offsets, extra):
    """samples: [(size, duration, cto, key)]; kind 'vide' | 'soun'; extra: stsd entry + dims"""
    total = sum(s[1] for s in samples)
    stbl = [full(b'stsd', 0, struct.pack('>I', 1), extra['entry']),
            full(b'stts', 0, struct.pack('>I', len(rl := run_length([s[1] for s in samples]))),
                 *(struct.pack('>II', n, v) for n, v in rl)),
            full(b'stsc', 0, struct.pack('>I', 1), struct.pack('>III', 1, 1, 1)),
            full(b'stsz', 0, struct.pack('>II', 0, len(samples)), struct.pack('>%dI' % len(samples), *(s[0] for s in samples))),
            full(b'co64', 0, struct.pack('>I', len(offsets)), struct.pack('>%dQ' % len(offsets), *offsets))]
    if kind == 'vide':
        ct = run_length([s[2] for s in samples])
        stbl.append(full(b'ctts', 0, struct.pack('>I', len(ct)), *(struct.pack('>II', n, v) for n, v in ct)))
        keys = [i + 1 for i, s in enumerate(samples) if s[3]]
        stbl.append(full(b'stss', 0, struct.pack('>I', len(keys)), struct.pack('>%dI' % len(keys), *keys)))
    hdlr = full(b'hdlr', 0, b'\0' * 4, kind.encode(), b'\0' * 12, b'\0')
    mh = full(b'vmhd', 1, b'\0' * 8) if kind == 'vide' else full(b'smhd', 0, b'\0' * 4)
    minf = box(b'minf', mh, box(b'dinf', full(b'dref', 0, struct.pack('>I', 1), full(b'url ', 1))), box(b'stbl', *stbl))
    mdia = box(b'mdia', full(b'mdhd', 0, struct.pack('>IIIIHH', 0, 0, ts, total, 0x55c4, 0)), hdlr, minf)
    w, h = extra.get('w', 0), extra.get('h', 0)
    tkhd = full(b'tkhd', 3, struct.pack('>IIIII', 0, 0, tid, 0, int(total * 1000 / ts)), b'\0' * 8,
                struct.pack('>HHHH', 0, 0, 0x0100 if kind == 'soun' else 0, 0), MATRIX, struct.pack('>II', w << 16, h << 16))
    return box(b'trak', tkhd, mdia), total * 1000 // ts


def write_mp4(path, tracks, brand=b'isom'):
    """tracks: [(kind, ts, [(bytes, duration, cto, key)], extra)] -> fisier cu ftyp + mdat + moov"""
    ftyp = box(b'ftyp', brand, struct.pack('>I', 0x200), b'isomiso2mp41')
    with open(path, 'wb') as f:
        f.write(ftyp)
        f.write(struct.pack('>I4sQ', 1, b'mdat', 0))   # mdat pe 64 de biti, lungimea dupa
        mdat_at, pos = len(ftyp), len(ftyp) + 16
        traks, dur = [], 0
        for tid, (kind, ts, samples, extra) in enumerate(tracks, 1):
            offs = []
            for s in samples:
                offs.append(pos)
                f.write(s[0])
                pos += len(s[0])
            t, d = trak(tid, kind, ts, [(len(s[0]), s[1], s[2], s[3]) for s in samples], offs, extra)
            traks.append(t)
            dur = max(dur, d)
        f.seek(mdat_at + 8)
        f.write(struct.pack('>Q', pos - mdat_at))
        f.seek(pos)
        mvhd = full(b'mvhd', 0, struct.pack('>IIIIIH', 0, 0, 1000, dur, 0x10000, 0x0100), b'\0' * 10, MATRIX,
                    b'\0' * 24, struct.pack('>I', len(tracks) + 1))
        f.write(box(b'moov', mvhd, *traks))


def aac_entry(cfg, ch, sr):
    return box(b'mp4a', b'\0' * 6, struct.pack('>H', 1), b'\0' * 8, struct.pack('>HHHHI', ch, 16, 0, 0, sr << 16), esds(cfg))


def avc_entry(sps, pps, w, h):
    avcc = (bytes([1, sps[1], sps[2], sps[3], 0xFF, 0xE1]) + struct.pack('>H', len(sps)) + sps
            + b'\x01' + struct.pack('>H', len(pps)) + pps)
    return box(b'avc1', b'\0' * 6, struct.pack('>H', 1), b'\0' * 16, struct.pack('>HH', w, h),
               struct.pack('>II', 0x480000, 0x480000), b'\0' * 4, struct.pack('>H', 1), b'\0' * 32,
               struct.pack('>Hh', 0x18, -1), box(b'avcC', avcc))


# ------------------------------------------------------------------ fetch (progresiv, ca ytfetch.py din RideTube)
HEAD_MIN_S = 60          # audio.head.m4a: cel putin atat, si 1,5 x timpul estimat pentru restul audio-ului
START_VIDEO_S = 10       # RideTube porneste la audio_head (sau audio_ready) + 10 s de video


def split_urls(media_url):
    """playlistul muxat (index-v1-a1.m3u8, nginx-vod) -> (doar video, doar audio); altfel ambele = cel muxat"""
    path = urllib.parse.urlsplit(media_url).path
    if path.endswith('/index-v1-a1.m3u8'):
        return media_url.replace('/index-v1-a1.m3u8', '/index-v1.m3u8'), media_url.replace('/index-v1-a1.m3u8', '/index-a1.m3u8')
    return media_url, media_url


def is_key(au):
    return any(n[0] & 0x1F == 5 for n in nals(au))


class VideoOut:
    """video.h264.part + index.bin pe masura ce vin segmentele; la final redenumit video.h264 (ytdec il urmareste).
    ms_of (CarTV): pts90 -> ms din cronologia data (tvfetch.Timeline), in locul bazei proprii; live: close(False),
    deci fara redenumire (ytdec citeste .part cat ruleaza)."""

    def __init__(self, d, offset_s=0.0, trim=None, ms_of=None):
        self.d, self.offset90, self.trim, self.ms_of = d, round(offset_s * 90000), trim, ms_of
        self.vfd = os.open(os.path.join(d, 'video.h264.part'), os.O_RDWR | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_BINARY', 0), 0o644)
        self.ifd = None
        self.base = self.info = None
        self.pos = self.count = self.keys = self.max_ms = 0

    def segment(self, aus):
        """aus: [(pts90, dts90, au)] dintr-un segment, in ordinea decodarii"""
        if self.base is None:
            first = next((i for i, v in enumerate(aus) if is_key(v[2])), None)
            if first is None:
                return              # inca niciun cadru cheie: segmentul urmator
            aus = aus[first:]
            # pornit de la un segment din mijloc: indexul spune aceleasi ms ca o descarcare de la 0
            self.base = min(v[0] if v[0] is not None else v[1] for v in aus[:30]) - self.offset90
            sps = next((n for n in nals(aus[0][2]) if n[0] & 0x1F == 7), None)
            pps = next((n for n in nals(aus[0][2]) if n[0] & 0x1F == 8), None)
            if sps is None or pps is None:
                raise RuntimeError('primul cadru cheie fara SPS/PPS')
            w, h = sps_size(sps)
            steps = sorted(b[1] - a[1] for a, b in zip(aus, aus[1:]) if b[1] > a[1])
            step = steps[len(steps) // 2] if steps else 3600
            fps = (90000, step)
            for n, dd in ((30000, 1001), (25, 1), (30, 1), (50, 1), (60000, 1001), (24000, 1001), (24, 1)):
                if abs(90000 * dd / n - step) < 2:
                    fps = (n, dd)
            self.info = dict(w=w, h=h, fps=fps, step=step, sps=sps, pps=pps)
            self.ifd = os.open(os.path.join(self.d, 'index.bin'), os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_BINARY', 0), 0o644)
            os.write(self.ifd, HDR.pack(b'MGYI', 1, w, h, fps[0], fps[1], 0, bytes(4)))
        vbuf, ibuf = [], []
        for p, d, au in aus:
            t = p if p is not None else d
            ms = max(0, round(self.ms_of(t) if self.ms_of else (t - self.base) / 90))
            k = 1 if (self.count == 0 or is_key(au)) else 0
            vbuf.append(au)
            ibuf.append(REC.pack(ms, self.pos, len(au), k))
            if k and self.trim is not None:
                self.trim.key(ms, self.pos)
            self.pos += len(au)
            self.count += 1
            self.keys += k
            self.max_ms = max(self.max_ms, ms)
        # ordinea conteaza pentru ytdec: octetii, apoi inregistrarile lor, apoi numarul
        os.write(self.vfd, b''.join(vbuf))
        os.write(self.ifd, b''.join(ibuf))
        os.lseek(self.ifd, 16, os.SEEK_SET)
        os.write(self.ifd, struct.pack('<I', self.count))
        os.lseek(self.ifd, 0, os.SEEK_END)
        if self.trim is not None:
            self.trim.after_write(self.vfd)

    def close(self, complete):
        os.close(self.vfd)
        if self.ifd is not None:
            os.close(self.ifd)
        if complete and self.count:
            os.replace(os.path.join(self.d, 'video.h264.part'), os.path.join(self.d, 'video.h264'))


class AudioOut:
    """cadrele AAC intr-un fisier brut + dimensiunile; audio.head.m4a si audio.m4a se scriu din el"""

    def __init__(self, d):
        self.d = d
        self.raw = os.path.join(d, 'audio.raw')
        self.f = open(self.raw, 'wb')
        self.sizes, self.cfg, self.first_pts = [], None, None

    def segment(self, pes, base):
        for p, es in pes:
            fr = adts_frames(es)
            if not fr:
                continue
            prof, sri, ch = fr[0][:3]
            sr = SR[sri]
            self.cfg = self.cfg or (prof, sri, ch, sr)
            for j, f in enumerate(fr):
                t = p + j * 1024 * 90000 // sr if p is not None else None
                if t is not None and base is not None and t < base:
                    continue        # inainte de primul cadru video
                if self.first_pts is None and t is not None:
                    self.first_pts = t
                self.f.write(f[3])
                self.sizes.append(len(f[3]))
        self.f.flush()

    def ms(self, n=None):
        return (len(self.sizes) if n is None else n) * 1024 * 1000 // self.cfg[3] if self.cfg else 0

    def write(self, name, n=None, udta=b''):
        """MP4 cu primele n cadre (toate daca n e None), scris atomic; udta: etichetele (titlu, emisiune, coperta)"""
        prof, sri, ch, sr = self.cfg
        sizes = self.sizes[:n] if n is not None else list(self.sizes)
        asc = bytes([(prof << 3) | (sri >> 1), ((sri & 1) << 7) | (ch << 3)])
        ftyp = box(b'ftyp', b'M4A ', struct.pack('>I', 0x200), b'isomiso2mp41')
        path, tmp = os.path.join(self.d, name), os.path.join(self.d, name + '.tmp')
        total = sum(sizes)
        with open(tmp, 'wb') as o, open(self.raw, 'rb') as r:
            o.write(ftyp)
            o.write(struct.pack('>I4sQ', 1, b'mdat', 16 + total))
            start = len(ftyp) + 16
            left = total
            while left:
                chunk = r.read(min(left, 1 << 20))
                if not chunk:
                    raise RuntimeError('audio.raw mai scurt decat se astepta')
                o.write(chunk)
                left -= len(chunk)
            offs, pos = [], start
            for z in sizes:
                offs.append(pos)
                pos += z
            t, dur = trak(1, 'soun', sr, [(z, 1024, 0, 1) for z in sizes], offs, {'entry': aac_entry(asc, ch, sr)})
            mvhd = full(b'mvhd', 0, struct.pack('>IIIIIH', 0, 0, 1000, dur, 0x10000, 0x0100), b'\0' * 10, MATRIX,
                        b'\0' * 24, struct.pack('>I', 2))
            o.write(box(b'moov', mvhd, t, udta))
        os.replace(tmp, path)
        return total

    def close(self):
        self.f.close()
