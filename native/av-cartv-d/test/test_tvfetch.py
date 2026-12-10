# SPDX-License-Identifier: GPL-3.0-or-later
"""tvfetch.py against a local live HLS simulator (synthetic MPEG-TS: H.264 1280x720 25 fps + AAC-LC 48 kHz ADTS).

    python -I test/test_tvfetch.py            (no network, no ffmpeg; ~40 s, the scenarios run side by side)

Scenarios: a steady channel (pieces, index, edge), #EXT-X-DISCONTINUITY with a PTS jump, the 33-bit PTS wrap, a
missing segment (404 -> gap), a 3-segment window with a stalled playlist (fell behind -> gap), "need" and "played",
#EXT-X-ENDLIST (ended), an encrypted playlist (error), a master playlist (variant <= 720p). Plus the VOD path of the
changed aphls.py: the same files as x5-antenaplay's aphls.py when ms_of is not given.
It ends with TVFETCH: PASS or FAIL.
"""
import http.server
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HERE)
import aphls as H   # noqa: E402

TVF = os.path.join(HERE, 'tvfetch.py')
FAILS = []
LOCK = threading.Lock()


def check(cond, what):
    with LOCK:
        print(('ok   ' if cond else 'FAIL ') + what, flush=True)
        if not cond:
            FAILS.append(what)


# ---------------------------------------------------------------- a tiny TS muxer
class BitW:
    def __init__(self):
        self.bits = []

    def u(self, n, v):
        self.bits += [(v >> (n - 1 - i)) & 1 for i in range(n)]

    def ue(self, v):
        v += 1
        n = v.bit_length()
        self.u(n - 1, 0)
        self.u(n, v)

    def rbsp(self):
        self.bits.append(1)
        while len(self.bits) % 8:
            self.bits.append(0)
        out = bytearray(int(''.join(map(str, self.bits[i:i + 8])), 2) for i in range(0, len(self.bits), 8))
        ep, z = bytearray(), 0
        for b in out:
            if z >= 2 and b <= 3:
                ep.append(3)
                z = 0
            ep.append(b)
            z = z + 1 if b == 0 else 0
        return bytes(ep)


def make_sps(w=1280, h=720):
    b = BitW()
    b.u(8, 66); b.u(8, 0); b.u(8, 31); b.ue(0)      # baseline, level 3.1, sps id 0
    b.ue(0)                                          # log2_max_frame_num - 4
    b.ue(2)                                          # pic_order_cnt_type 2
    b.ue(1); b.u(1, 0)                               # max_num_ref_frames, gaps
    b.ue(w // 16 - 1); b.ue(h // 16 - 1)
    b.u(1, 1); b.u(1, 1); b.u(1, 0); b.u(1, 0)       # frame_mbs_only, direct_8x8, cropping, vui
    return b'\x67' + b.rbsp()


SC = b'\x00\x00\x00\x01'
PPS = b'\x68\xce\x3c\x80'
FPS_STEP = 3600            # 25 fps
AFR = 1920                 # an AAC frame at 48 kHz, in 90 kHz ticks
W33 = 1 << 33


def pts_bytes(prefix, t):
    t %= W33
    return bytes([(prefix << 4) | (((t >> 30) & 7) << 1) | 1, (t >> 22) & 0xFF, (((t >> 15) & 0x7F) << 1) | 1,
                  (t >> 7) & 0xFF, ((t & 0x7F) << 1) | 1])


def pes(sid, pts, payload):
    hdr = b'\x80\x80\x05' + pts_bytes(2, pts)
    ln = len(hdr) + len(payload)
    return b'\x00\x00\x01' + bytes([sid]) + struct.pack('>H', ln if sid != 0xE0 and ln < 65536 else 0) + hdr + payload


def packets(pid, data):
    out, first = [], True
    while data:
        chunk, data = data[:184], data[184:]
        pusi = 0x40 if first else 0
        first = False
        if len(chunk) == 184:
            out.append(bytes([0x47, pusi | (pid >> 8), pid & 0xFF, 0x10]) + chunk)
        else:
            al = 183 - len(chunk)
            ad = bytes([al]) + (b'\x00' + b'\xff' * (al - 1) if al else b'')
            out.append(bytes([0x47, pusi | (pid >> 8), pid & 0xFF, 0x30]) + ad + chunk)
    return out


def section(table, body):
    s = bytes([table]) + struct.pack('>H', 0xB000 | (len(body) + 4)) + body
    return packets_psi(s + b'\x00\x00\x00\x00')


def packets_psi(s):
    return b'\x00' + s + b'\xff' * (183 - len(s))


PAT = bytes([0x47, 0x40, 0x00, 0x10]) + section(0x00, b'\x00\x01\xc1\x00\x00' + b'\x00\x01\xf0\x00')
PMT = bytes([0x47, 0x50, 0x00, 0x10]) + section(0x02, b'\x00\x01\xc1\x00\x00' + b'\xe1\x00\xf0\x00'
                                                + b'\x1b\xe1\x00\xf0\x00' + b'\x0f\xe1\x01\xf0\x00')


def adts(n):
    payload = bytes([(n * 7 + i) % 251 + 1 for i in range(120)])
    ln = 7 + len(payload)
    hdr = bytes([0xFF, 0xF1, (1 << 6) | (3 << 2) | 0, (2 << 6) | (ln >> 11), (ln >> 3) & 0xFF, ((ln & 7) << 5) | 0x1F, 0xFC])
    return hdr + payload


def make_segment(v0, nframes, a0, aframes, afirst, sps):
    """v0: pts of the first video frame (a keyframe); a0: pts of audio frame afirst; aframes in this segment"""
    out = [PAT, PMT]
    for i in range(nframes):
        slice_ = (b'\x65' if i == 0 else b'\x41') + bytes([(i * 13 + j) % 250 + 1 for j in range(200)])
        au = (SC + sps + SC + PPS if i == 0 else b'') + SC + slice_
        out += packets(0x100, pes(0xE0, v0 + i * FPS_STEP, au))
    for i in range(0, aframes, 3):
        k = min(3, aframes - i)
        out += packets(0x101, pes(0xC0, a0 + i * AFR, b''.join(adts(afirst + i + j) for j in range(k))))
    return b''.join(out)


# ---------------------------------------------------------------- the live channel
class Chan:
    def __init__(self, segdur=1.0, window=6, start_avail=8, base=900000, disc=None, jump=None, missing=(),
                 endlist_at=None, stall=None, key=False, sps=None, cut=()):
        self.segdur, self.window, self.start_avail, self.base = segdur, window, start_avail, base
        self.disc, self.jump = disc or {}, jump or {}     # seq -> tag before it / pts jump (90 kHz) from it on
        self.missing, self.endlist_at, self.stall, self.key = set(missing), endlist_at, stall, key
        self.sps = sps or make_sps()
        self.t0 = None   # the live clock starts at the first playlist asked (a slow runner's start counts for nothing)
        self.hits = []
        self.cut = set(cut)   # seqs whose first answer stops mid-body (IncompleteRead), then whole

    def head(self, now=None):
        now = time.monotonic() if now is None else now
        if self.t0 is None:
            self.t0 = now
        if self.stall and self.stall[0] <= now - self.t0 < self.stall[1]:
            now = self.t0 + self.stall[0]
        h = self.start_avail + int((now - self.t0) / self.segdur)
        return min(h, self.endlist_at) if self.endlist_at is not None else h

    def v0(self, k):
        return self.base + round(k * self.segdur * 90000) + sum(j for s, j in self.jump.items() if s <= k)

    def segment(self, k):
        v0 = self.v0(k)
        per = round(self.segdur * 90000)
        # the audio frames continuous within a stretch without jumps: frame i at base' + i*AFR
        js = sum(j for s, j in self.jump.items() if s <= k)
        f0 = -(-(k * per) // AFR)
        f1 = -(-((k + 1) * per) // AFR)
        return make_segment(v0, round(self.segdur * 25), self.base + js + f0 * AFR, f1 - f0, f0, self.sps)

    def playlist(self):
        h = self.head()
        first = max(0, h - self.window)
        td = max(1, round(self.segdur))
        lines = ['#EXTM3U', '#EXT-X-VERSION:3', f'#EXT-X-TARGETDURATION:{td}', f'#EXT-X-MEDIA-SEQUENCE:{first}']
        if self.key:
            lines.append('#EXT-X-KEY:METHOD=AES-128,URI="k.bin"')
        for k in range(first, h):
            if k in self.disc:
                lines.append('#EXT-X-DISCONTINUITY')
            lines += [f'#EXTINF:{self.segdur:.3f},', f'seg/{k}.ts']
        if self.endlist_at is not None and h >= self.endlist_at:
            lines.append('#EXT-X-ENDLIST')
        return '\n'.join(lines) + '\n'


def serve(chan):
    class Hd(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def send(self, code, body=b'', ctype='application/octet-stream'):
            self.send_response(code)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            p = self.path.split('?')[0]
            chan.hits.append(p)
            if p == '/master.m3u8':
                body = ('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\nhi/live.m3u8\n'
                        '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\nlive.m3u8\n'
                        '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlo/live.m3u8\n')
                return self.send(200, body.encode(), 'application/vnd.apple.mpegurl')
            if p == '/live.m3u8':
                return self.send(200, chan.playlist().encode(), 'application/vnd.apple.mpegurl')
            if p.startswith('/seg/') and p.endswith('.ts'):
                k = int(p[5:-3])
                if k in chan.missing or k >= chan.head():
                    return self.send(404)
                if k in chan.cut:
                    chan.cut.discard(k)
                    body = chan.segment(k)
                    self.send_response(200)
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body[:len(body) // 2])
                    self.close_connection = True
                    return
                return self.send(200, chan.segment(k), 'video/mp2t')
            return self.send(404)

    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Hd)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


# ---------------------------------------------------------------- running tvfetch
class Run:
    def __init__(self, name, chan, secs, extra=(), path='/live.m3u8', on_event=None):
        self.name, self.chan, self.secs = name, chan, secs
        self.srv = serve(chan)
        self.dir = tempfile.mkdtemp(prefix='tvf-' + name + '-')
        url = 'http://127.0.0.1:%d%s' % (self.srv.server_address[1], path)
        self.p = subprocess.Popen([sys.executable, '-I', TVF, 'live', self.dir, '--url', url, '--lease',
                                   os.path.join(self.dir, 'no-lease.json')] + list(extra),
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.evs, self.err = [], []
        self.on_event = on_event
        threading.Thread(target=lambda: self.err.extend(self.p.stderr), daemon=True).start()

    def send(self, line):
        try:
            self.p.stdin.write(line + '\n')
            self.p.stdin.flush()
        except OSError:
            pass

    def go(self):
        t_end = time.monotonic() + self.secs
        killer = threading.Timer(self.secs + 15, self.p.kill)
        killer.start()

        def stop_later():
            while time.monotonic() < t_end and self.p.poll() is None:
                time.sleep(0.1)
            self.send('stop')
        threading.Thread(target=stop_later, daemon=True).start()
        for line in self.p.stdout:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            e['t'] = round(time.monotonic() - (self.chan.t0 or time.monotonic()), 2)
            self.evs.append(e)
            if self.on_event:
                self.on_event(self, e)
        self.p.wait()
        killer.cancel()
        self.srv.shutdown()
        return self

    def ev(self, kind):
        return [e for e in self.evs if e.get('ev') == kind]

    def index(self):
        with open(os.path.join(self.dir, 'index.bin'), 'rb') as f:
            b = f.read()
        hdr = H.HDR.unpack(b[:32])
        n = struct.unpack('<I', b[16:20])[0]
        recs = [H.REC.unpack(b[32 + i * 17:49 + i * 17]) for i in range(n)]
        return hdr, recs

    def done(self):
        shutil.rmtree(self.dir, ignore_errors=True)


def pieces_ok(r, gaps_expected=0):
    ps = r.ev('piece')
    good = True
    for a, b in zip(ps, ps[1:]):
        cont = abs(b['start_ms'] - (a['start_ms'] + a['ms'])) <= 30
        if b['after_gap'] == cont:
            good = False
    return good and sum(1 for p in ps if p['after_gap']) == gaps_expected


def piece_bytes_ok(r):
    """every piece file still there is whole ADTS: frames back to back, the length the event says"""
    for p in r.ev('piece'):
        f = os.path.join(r.dir, p['file'])
        if not os.path.exists(f):
            continue
        b = open(f, 'rb').read()
        fr = H.adts_frames(b, whole=True)
        if sum(len(x[3]) for x in fr) != len(b) or abs(len(fr) * 1024000 / 48000 - p['ms']) > 1:
            return False
    return True


# ---------------------------------------------------------------- scenarios
def steady():
    r = Run('steady', Chan(), 11, ['--piece-ms', '4000', '--first-min-ms', '2000', '--first-max-ms', '5000']).go()
    st = r.ev('start')
    check(st and st[0]['td'] == 1 and st[0]['seq'] == 2, 'steady: start event (TD 1, window from seq 2)')
    first_segs = [h for h in r.chan.hits if h.startswith('/seg/')][:3]
    check(sorted(first_segs) == ['/seg/5.ts', '/seg/6.ts', '/seg/7.ts'], 'steady: starts 3 segments behind the edge (%s; 3 connections: any order)' % first_segs)
    ps = r.ev('piece')
    check(len(ps) >= 3, 'steady: several pieces (%d)' % len(ps))
    check(ps and ps[0]['start_ms'] <= 25 and 2000 <= ps[0]['ms'] <= 5000, 'steady: the first piece from 0, 2-5 s (%s)' % (ps[:1],))
    check(all(abs(p['ms'] - 4000) <= 25 for p in ps[1:]), 'steady: then 4 s pieces')
    check(pieces_ok(r, 0), 'steady: pieces back to back, none after a gap')
    check(piece_bytes_ok(r), 'steady: piece files are whole ADTS')
    hdr, recs = r.index()
    check(hdr[2] == 1280 and hdr[3] == 720 and (hdr[4], hdr[5]) == (25, 1), 'steady: index header 1280x720 25 fps')
    steps = {b[0] - a[0] for a, b in zip(recs, recs[1:])}
    check(recs[0][0] == 0 and steps == {40}, 'steady: index from 0 ms, every 40 ms (%s)' % sorted(steps)[:5])
    check(sum(x[3] for x in recs) == len(recs) // 25, 'steady: one keyframe a second')
    check(os.path.getsize(os.path.join(r.dir, 'video.h264.part')) == recs[-1][1] + recs[-1][2], 'steady: video bytes match the index')
    check(not os.path.exists(os.path.join(r.dir, 'video.h264')), 'steady: never renamed (live)')
    ed = r.ev('edge')
    check(ed and abs(ed[-1]['ms'] - (recs[-1][0] + 40)) <= 25, 'steady: edge = end of the last frame')
    check(r.p.returncode == 0 and not r.ev('error'), 'steady: stop -> exit 0')
    check(not any(f.endswith('.tmp') for f in os.listdir(r.dir)), 'steady: no .tmp left')
    r.done()


def discontinuity():
    r = Run('disc', Chan(disc={10: 1}, jump={10: 5_000_000}), 7, ['--piece-ms', '4000', '--first-min-ms', '2000']).go()
    d = r.ev('disc')
    check(len(d) == 1 and d[0]['why'] == 'tag', 'disc: one discontinuity, from the tag (%s)' % d)
    _h, recs = r.index()
    steps = {b[0] - a[0] for a, b in zip(recs, recs[1:])}
    check(all(40 <= x <= 62 for x in steps), 'disc: the index goes on without a hole (%s)' % sorted(steps))
    check(not r.ev('gap') and pieces_ok(r, 0), 'disc: no gap, the pieces go on')
    r.done()


def pts_jump_untagged():
    r = Run('jump', Chan(jump={9: -3_000_000}), 6, ['--piece-ms', '4000', '--first-min-ms', '2000']).go()
    d = r.ev('disc')
    check(len(d) == 1 and d[0]['why'] == 'pts', 'pts jump: found without a tag (%s)' % d)
    _h, recs = r.index()
    check(all(0 <= b[0] - a[0] <= 62 for a, b in zip(recs, recs[1:])), 'pts jump: the index stays continuous')
    r.done()


def wrap():
    base = W33 - 4 * 90000 - 8 * 90000      # wraps ~4 s after the first fetched segment
    r = Run('wrap', Chan(base=base), 9, ['--piece-ms', '4000', '--first-min-ms', '2000']).go()
    _h, recs = r.index()
    steps = {b[0] - a[0] for a, b in zip(recs, recs[1:])}
    check(recs[-1][0] > 6000 and steps == {40}, 'wrap: the 33-bit PTS wrap is invisible (%s, last %d)' % (sorted(steps), recs[-1][0]))
    check(not r.ev('disc') and not r.ev('gap') and pieces_ok(r, 0), 'wrap: no disc / gap')
    r.done()


def missing():
    r = Run('missing', Chan(missing={10}), 11, ['--piece-ms', '4000', '--first-min-ms', '2000']).go()
    g = r.ev('gap')
    check(len(g) == 1 and 950 <= g[0]['to_ms'] - g[0]['from_ms'] <= 1100 and g[0]['why'] == 'missing',
          'missing: a 404 segment -> one ~1 s gap (%s)' % g)
    _h, recs = r.index()
    big = [b[0] - a[0] for a, b in zip(recs, recs[1:]) if b[0] - a[0] > 62]
    check(len(big) == 1 and 1000 <= big[0] <= 1100, 'missing: the index jumps ~1 s once (%s)' % big)
    check(pieces_ok(r, 1), 'missing: the piece after it says after_gap (%s)' % [(p['start_ms'], p['ms'], p['after_gap']) for p in r.ev('piece')])
    r.done()


def cut():
    r = Run('cut', Chan(cut={10}), 11, ['--piece-ms', '4000', '--first-min-ms', '2000']).go()
    check(not r.ev('error') and not r.ev('gap'), 'cut: a segment cut mid-body is fetched again, no gap, no error (%s %s)'
          % (r.ev('error'), r.ev('gap')))
    check(pieces_ok(r, 0), 'cut: the pieces run on')
    r.done()


def behind():
    # Kanal D: 3 segments in the playlist; the playlist stalls 5 s, then the channel is 5 segments further
    ch = Chan(window=3, start_avail=4, stall=(2.0, 7.0))
    r = Run('behind', ch, 11, ['--piece-ms', '4000', '--first-min-ms', '2000']).go()
    g = [e for e in r.ev('gap') if e['why'] == 'behind']
    check(len(g) == 1, 'behind: fell out of a 3-segment window -> one "behind" gap (%s)' % r.ev('gap'))
    check(r.ev('stale'), 'behind: the stalled playlist said "stale"')
    _h, recs = r.index()
    big = [b[0] - a[0] for a, b in zip(recs, recs[1:]) if b[0] - a[0] > 62]
    check(len(big) == 1 and big[0] > 1500, 'behind: the index jumps once (%s)' % big)
    check(r.p.returncode == 0, 'behind: still running until stop')
    r.done()


def need_played():
    sent = {'need': False, 'played': False}

    def on(run, e):
        if e.get('ev') == 'piece' and e['n'] == 0 and not sent['need']:
            sent['need'] = True
            threading.Timer(4.5, lambda: run.send('need')).start()
        if e.get('ev') == 'piece' and e['n'] == 1 and not sent['played']:
            sent['played'] = True
            run.send('played 1')
    r = Run('need', Chan(), 9, ['--piece-ms', '30000', '--first-min-ms', '2000', '--first-max-ms', '3000'], on_event=on).go()
    ps = r.ev('piece')
    check(len(ps) >= 2 and 4000 <= ps[1]['ms'] < 30000, 'need: the second piece closed early, >= 4 s (%s)' % ps[1:2])
    check(not os.path.exists(os.path.join(r.dir, 'a00000.aac')) and os.path.exists(os.path.join(r.dir, 'a00001.aac')),
          'played 1: piece 0 deleted, piece 1 kept')
    r.done()


def skip():
    def on(run, e):
        if e.get('ev') == 'piece' and e['n'] == 0:
            run.send('skip %d' % (e['start_ms'] + e['ms'] + 2500))
    r = Run('skip', Chan(), 8, ['--piece-ms', '3000', '--first-min-ms', '2000', '--first-max-ms', '3000'], on_event=on).go()
    ps = r.ev('piece')
    check(len(ps) >= 2 and ps[1]['after_gap'] and ps[1]['start_ms'] >= ps[0]['start_ms'] + ps[0]['ms'] + 2400,
          'skip: the next piece starts past the skipped part (%s)' % ps[:2])
    r.done()


def ended():
    r = Run('ended', Chan(endlist_at=11), 10, ['--piece-ms', '4000', '--first-min-ms', '2000']).go()
    check(r.ev('ended') and r.p.returncode == 0, 'ended: #EXT-X-ENDLIST -> ended, exit 0')
    ps = r.ev('piece')
    check(ps and ps[-1]['start_ms'] + ps[-1]['ms'] >= 5900, 'ended: the last audio was written out (%s)' % ps[-1:])
    r.done()


def encrypted():
    r = Run('key', Chan(key=True), 5).go()
    e = r.ev('error')
    check(e and 'encrypted' in e[0]['msg'] and r.p.returncode == 1, 'encrypted: refused (%s)' % e)
    r.done()


def master():
    r = Run('master', Chan(), 4, path='/master.m3u8').go()
    st = r.ev('start')
    check(st and st[0]['variant'].endswith('/live.m3u8') and '/hi/' not in st[0]['variant'] and st[0]['bandwidth'] == 3000000,
          'master: the 720p variant (%s)' % st)
    r.done()


def vod_same():
    """the changed aphls.py, without ms_of / whole, writes what x5-antenaplay's does"""
    orig = os.environ.get('APHLS_ORIG') or os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))),
                                                       'x5-antenaplay', 'native', 'av-antenaplay-d', 'aphls.py')
    orig = os.path.normpath(orig)
    if not os.path.isfile(orig):
        print('skip vod: x5-antenaplay aphls.py not found at ' + orig + ' (APHLS_ORIG)', flush=True)
        return
    import importlib.util
    spec = importlib.util.spec_from_file_location('aphls_orig', orig)
    O = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(O)
    ch = Chan()
    outs = []
    for mod in (O, H):
        d = tempfile.mkdtemp(prefix='tvf-vod-')
        vo = mod.VideoOut(d, 12.0)
        au = mod.AudioOut(d)
        for k in range(3, 7):
            aus, aud = [], []
            ts = mod.TS(lambda p, dd, es: aus.append((p, dd, es)), lambda p, dd, es: aud.append((p, es)))
            ts.feed(ch.segment(k))
            ts.flush()
            vo.segment(aus)
            au.segment(aud, vo.base)
        vo.close(True)
        au.write('audio.m4a')
        au.close()
        outs.append([open(os.path.join(d, n), 'rb').read() for n in ('video.h264', 'index.bin', 'audio.m4a')])
        shutil.rmtree(d, ignore_errors=True)
    check(outs[0] == outs[1], 'vod: VideoOut/AudioOut write the same files as x5-antenaplay aphls.py')
    seg = ch.segment(3)
    es = []
    H.TS(lambda *a: None, lambda p, dd, e: es.append(e)).feed(seg)
    check(all(H.adts_frames(e) == O.adts_frames(e) for e in es), 'vod: adts_frames() unchanged without whole')


def titles():
    import importlib.util
    spec = importlib.util.spec_from_file_location('tvfetch_t', TVF)
    T = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(T)
    ua = '#EXTINF:-1 tvg-id="X.ro" http-user-agent="Mozilla/5.0 (KHTML, like Gecko) Chrome/131" group-title="News",PROTV News (1080p)'
    check(T.extinf_title(ua) == 'PROTV News (1080p)', 'titles: a comma inside a quoted attribute')
    check(T.extinf_title('#EXTINF:-1,Digi 24, live') == 'Digi 24, live', 'titles: plain, a comma in the title')
    check(T.extinf_title('#EXTINF:-1') is None, 'titles: none')


def main():
    t0 = time.monotonic()
    titles()
    vod_same()
    ths = [threading.Thread(target=f) for f in (steady, discontinuity, pts_jump_untagged, wrap, missing, behind,
                                                need_played, skip, ended, encrypted, master, cut)]
    for t in ths:
        t.start()
    for t in ths:
        t.join()
    print('%.0f s' % (time.monotonic() - t0))
    print('TVFETCH: ' + ('FAIL (%d)' % len(FAILS) if FAILS else 'PASS'))
    return 1 if FAILS else 0


if __name__ == '__main__':
    sys.exit(main())
