# SPDX-License-Identifier: GPL-3.0-or-later
"""cartv-d fetcher: one live HLS channel (MPEG-TS, H.264 + AAC ADTS, no encryption) -> the files ytdec and the car's
player read, as long as the service keeps it running.

  tvfetch.py live <dir> --url <master or media playlist> [--height 720] [--video-dir D]
                 [--back 3] [--piece-ms 30000] [--first-min-ms 6000] [--first-max-ms 20000]
                 [--ahead-ms 120000] [--behind-ms 10000] [--lease f] [--no-cert-time]

Files (in --video-dir when given, else <dir>; the audio pieces always in <dir>):
  video.h264.part + index.bin   grow while it runs (aphls.VideoOut with tvfetch's Timeline; never renamed)
  a00000.aac, a00001.aac, ...   whole ADTS pieces, each written as .tmp and then renamed: the player only ever sees
                                a complete file (a growing one is played only up to its size at playFile)

stdout, one JSON event a line:
  start   {variant, bandwidth, td, seq}                the media playlist chosen (<= --height), first load
  video   {ms, frames, bytes}                          after each segment
  piece   {n, file, start_ms, ms, after_gap}           a new audio piece is complete
  edge    {ms, td, seq}                                the session ms the newest fetched segment reaches
  gap     {from_ms, to_ms, why}                        content left out (fell behind the window, segment missing,
                                                       skip): the clock jumps, ytdec seeks
  disc    {ms, why}                                    a discontinuity joined without a gap (the timeline goes on)
  trim    {ms, bytes}                                  the video punched up to there (RAM window)
  net     {ok, msg?}                                   the link down / back
  stale   {secs}                                       the playlist has not grown for a while
  restart {why}                                        the stream changed in a way the session cannot follow
                                                       (a new SPS): start a new session; then exit 0
  ended   {}                                           #EXT-X-ENDLIST (an event that finished); then exit 0
  error   {msg}                                        then exit 1
stdin, one command a line (the service; closing stdin stops the fetcher):
  pos <ms>      the playback clock (the RAM window and the punching follow it)
  need          close the piece being written now, if it has at least 4 s (the player is near the end of its piece)
  played <n>    pieces before n are no longer needed: deleted
  skip <ms>     catching up with the live edge: the piece being written is dropped, the next starts at >= ms
  stop          exit 0

Timeline: one session clock in ms for audio and video, 0 at the first keyframe. PTS (90 kHz, 33 bits) is unwrapped;
at #EXT-X-DISCONTINUITY or a PTS jump over max(2 s, TD) the offset is set again so the segment starts one frame after
the last one (no hole); after missing segments it starts after their estimated length (a gap: the clock jumps).

Network, TLS, the uplink's DNS and the Store's proxy come from ytfetch.py, as for apfetch.py. No cookies, no tokens:
the channels are public addresses (channels.json).
"""
import argparse
import json
import concurrent.futures
import http.client
import os
import queue
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # -I leaves the script's folder out
import ytfetch as Y   # noqa: E402
import aphls as H     # noqa: E402

UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36'
W33 = 1 << 33
STALE_EV_TDS = 3          # no new segment for 3 x TD: "stale"
STALE_FAIL_S = 60         # ... for this long: the channel is off
SEG_TRIES = 3             # network errors on one segment before it counts as missing
NEED_MIN_MS = 4000        # "need" closes a piece only from this length
PIECE_MIN_MS = 500        # a piece shorter than this (cut by a gap) is dropped, not played
FETCH_CONNS = 3           # segments fetched at once (the first ones, and catching up)
GAP_TOL_MS = 150          # audio frames further apart than this: a gap (a joined discontinuity stays under it)


# ---------------------------------------------------------------- HTTP
class HTTPStatus(OSError):
    def __init__(self, code):
        super().__init__(f'HTTP {code}')
        self.code = code


def get(url, timeout=20):
    req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': '*/*'})
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=Y.tls_ctx()) as r:
            return r.geturl(), r.read()
    except urllib.error.HTTPError as e:
        e.close()
        raise HTTPStatus(e.code) from None
    except http.client.HTTPException as e:
        # a connection cut mid-body (IncompleteRead, seen on the car) is not an OSError: as a network error,
        # tried again like the others instead of ending the channel
        raise ConnectionError(f'{type(e).__name__}: {str(e)[:80]}') from None


# ---------------------------------------------------------------- playlists
class Seg:
    __slots__ = ('seq', 'dur', 'url', 'disc')

    def __init__(self, seq, dur, url, disc):
        self.seq, self.dur, self.url, self.disc = seq, dur, url, disc


def parse_media(text, base):
    """-> (target_duration_s, media_sequence, [Seg], endlist); ValueError for encryption or fMP4"""
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    if not lines or lines[0] != '#EXTM3U':
        raise ValueError('not an HLS playlist')
    td, seq, segs, endlist, dur, disc = None, 0, [], False, None, False
    for l in lines:
        if l.startswith('#EXT-X-TARGETDURATION:'):
            td = float(l.split(':', 1)[1])
        elif l.startswith('#EXT-X-MEDIA-SEQUENCE:'):
            seq = int(l.split(':', 1)[1])
        elif l.startswith('#EXT-X-DISCONTINUITY') and not l.startswith('#EXT-X-DISCONTINUITY-SEQUENCE'):
            disc = True
        elif l.startswith('#EXT-X-KEY') and 'METHOD=NONE' not in l:
            raise ValueError('the segments are encrypted (EXT-X-KEY): not played')
        elif l.startswith('#EXT-X-MAP'):
            raise ValueError('fMP4 segments (EXT-X-MAP): not supported')
        elif l.startswith('#EXT-X-ENDLIST'):
            endlist = True
        elif l.startswith('#EXTINF:'):
            dur = float(l.split(':', 1)[1].split(',')[0])
        elif not l.startswith('#'):
            segs.append(Seg(seq + len(segs), dur if dur is not None else (td or 6), urllib.parse.urljoin(base, l), disc))
            dur, disc = None, False
    if td is None:
        td = max([s.dur for s in segs] or [6])
    return td, seq, segs, endlist


class LivePlaylist:
    """the master (if one) -> the variant <= height; load() reads the media playlist again"""

    def __init__(self, url, height):
        self.url, self.height, self.attrs = url, height, {}

    def resolve(self):
        final, body = get(self.url)
        text = body.decode('utf-8', 'replace')
        if '#EXT-X-STREAM-INF' in text:
            _kind, variants = H.parse_m3u8(text, final)
            if not variants:
                raise ValueError('master playlist without variants')
            self.attrs, self.url = H.pick_variant(variants, self.height)
            return self.load()
        return parse_media(text, final)

    def load(self):
        final, body = get(self.url)
        return parse_media(body.decode('utf-8', 'replace'), final)


# ---------------------------------------------------------------- timeline
class Timeline:
    """PTS (90 kHz) -> session ms, continuous over discontinuities; 0 at the first keyframe"""

    def __init__(self):
        self.off = None        # unwrapped 90 kHz value at ms 0 (moved at each discontinuity)
        self.ref = None        # last unwrapped value (the wrap of the next one is chosen near it)
        self.end90 = None      # unwrapped end of the last segment
        self.last_ms = 0.0     # its session ms

    def unwrap(self, t):
        if self.ref is None:
            self.ref = t
            return t
        u = t + round((self.ref - t) / W33) * W33
        self.ref = u
        return u

    def start(self, key90):
        self.ref = None
        self.off = self.unwrap(key90)

    def begin(self, first90, disc, gap_ms, td_ms):
        """a new segment from first90: -> None, 'disc' (joined after the last one) or 'gap' (placed after gap_ms)"""
        u = self.unwrap(first90)
        jump = abs(u - self.end90) / 90 if self.end90 is not None else 0
        if not (disc or gap_ms or jump > max(2000, td_ms)):
            return None
        self.off = u - round((self.last_ms + gap_ms) * 90)     # last_ms is already the end of the last frame
        self.end90 = None                                       # (a jump back would hide every later end)
        return 'gap' if gap_ms else 'disc'

    def ms(self, t):
        return (self.unwrap(t) - self.off) / 90

    def end(self, end90):
        u = self.unwrap(end90)
        if self.end90 is None or u > self.end90:
            self.end90 = u
            self.last_ms = (u - self.off) / 90


# ---------------------------------------------------------------- audio pieces
class Pieces:
    """ADTS frames with their session ms -> whole aNNNNN.aac files (written .tmp, then renamed) + "piece" events"""

    def __init__(self, d, first_min, first_max, target):
        self.d, self.first_min, self.first_max, self.target = d, first_min, first_max, target
        self.n = 0
        self.buf, self.start_ms, self.next_ms, self.cfg, self.frame_ms = [], None, None, None, 0.0
        self.after_gap = False
        self.caught_up = False      # the first segments are in: the first piece may close from first_min
        self.need = False
        self.skip_to = None

    def length(self):
        return len(self.buf) * self.frame_ms

    def add(self, ms, frame, cfg):
        sr = H.SR[cfg[1]]
        fms = 1024 * 1000 / sr
        if self.skip_to is not None:
            if ms < self.skip_to:
                self.next_ms = ms + fms
                return
            self.skip_to = None
        if self.buf and (cfg != self.cfg or abs(ms - self.next_ms) > GAP_TOL_MS):
            gap = cfg == self.cfg
            self.close()
            self.after_gap = self.after_gap or gap
        elif not self.buf and self.next_ms is not None and abs(ms - self.next_ms) > GAP_TOL_MS:
            self.after_gap = True
        if not self.buf:
            self.start_ms, self.cfg, self.frame_ms = ms, cfg, fms
        self.buf.append(frame)
        self.next_ms = ms + fms
        if self.length() >= (self.first_max if self.n == 0 else self.target):
            self.close()

    def tick(self):
        """after each segment: the first piece once caught up, or what the service asked for (need)"""
        ln = self.length()
        if self.n == 0 and self.caught_up and ln >= self.first_min:
            self.close()
        elif self.need and ln >= NEED_MIN_MS:
            self.close()

    def skip(self, to_ms):
        if self.buf:
            self.buf = []
        self.skip_to = to_ms
        self.after_gap = True

    def close(self):
        if not self.buf:
            return
        ln = self.length()
        if ln < PIECE_MIN_MS:
            self.buf = []
            self.after_gap = True
            return
        name = 'a%05d.aac' % self.n
        tmp = os.path.join(self.d, name + '.tmp')
        with open(tmp, 'wb') as f:
            f.write(b''.join(self.buf))
        os.replace(tmp, os.path.join(self.d, name))
        Y.emit(ev='piece', n=self.n, file=name, start_ms=round(self.start_ms), ms=round(ln), after_gap=self.after_gap)
        self.n += 1
        self.buf, self.after_gap, self.need = [], False, False

    def played(self, n):
        for k in range(max(0, n - 50), n):
            try:
                os.remove(os.path.join(self.d, 'a%05d.aac' % k))
            except OSError:
                pass


# ---------------------------------------------------------------- the loop
class Control:
    """stdin commands -> a queue the loop reads between segments and while it waits"""

    def __init__(self, f):
        self.q = queue.Queue()

        def run():
            try:
                for line in f:
                    p = line.split()
                    if p:
                        self.q.put(p)
            except (OSError, ValueError):
                pass
            self.q.put(['stop'])
        threading.Thread(target=run, daemon=True).start()


class Live:
    def __init__(self, a, out_in=sys.stdin):
        self.a = a
        self.pl = LivePlaylist(a.url, a.height)
        self.tl = Timeline()
        self.pieces = Pieces(a.dir, a.first_min_ms, a.first_max_ms, a.piece_ms)
        self.ctl = Control(out_in)
        self.vdir, self.w, self.trim = a.dir, None, None
        self.vo = None
        self.last_seq = None
        self.td = 6.0
        self.pending_gap = 0.0     # ms of content skipped before the next segment
        self.gap_why = None
        self.pos = 0
        self.stopping = False

    # -- setup
    def window(self):
        """the RAM window (punched behind the clock) when --video-dir can punch; else everything stays in <dir>"""
        if not self.a.video_dir:
            return
        punch = Y.punch_fn()
        if not Y.can_punch(self.a.video_dir, punch):
            return
        self.vdir = self.a.video_dir
        self.w = Y.Window(self.a.ahead_ms, self.a.behind_ms, 0)
        self.trim = Y.Trimmer(self.w, punch)

    # -- stdin
    def commands(self, wait=0.0):
        """handles what the service sent; waits up to wait s for a first command"""
        deadline = time.monotonic() + wait
        while not self.stopping:
            left = deadline - time.monotonic()
            try:
                p = self.ctl.q.get(timeout=left) if left > 0 else self.ctl.q.get_nowait()
            except queue.Empty:
                return
            c = p[0]
            if c == 'stop':
                self.stopping = True
            elif c == 'pos' and len(p) == 2 and p[1].isdigit():
                self.pos = int(p[1])
                if self.w is not None:
                    with self.w.cv:
                        self.w.play = self.pos
                    if self.trim is not None:
                        self.trim.poll()
            elif c == 'need':
                self.pieces.need = True
                self.pieces.tick()
            elif c == 'played' and len(p) == 2 and p[1].isdigit():
                self.pieces.played(int(p[1]))
            elif c == 'skip' and len(p) == 2 and p[1].isdigit():
                self.pieces.skip(int(p[1]))
            deadline = time.monotonic()    # after the first command: only what is already queued

    # -- network
    def seg_data(self, s):
        """the segment's bytes, or None when it is missing (404 & co., or SEG_TRIES network errors)"""
        for k in range(SEG_TRIES):
            try:
                return get(s.url, timeout=max(15, 3 * self.td))[1]
            except HTTPStatus as e:
                print(f'segment {s.seq}: HTTP {e.code}', file=sys.stderr, flush=True)
                return None
            except (OSError, ValueError) as e:
                print(f'segment {s.seq}: {e}', file=sys.stderr, flush=True)
                time.sleep(Y.NET_BACKOFF[min(k, len(Y.NET_BACKOFF) - 1)])
        return None

    def load(self, first):
        """the media playlist, tried again with backoff while the link is down; net events once each way"""
        tries, said = 0, False
        while not self.stopping:
            try:
                r = self.pl.resolve() if first else self.pl.load()
                if said:
                    Y.emit(ev='net', ok=True, tries=tries)
                return r
            except ValueError as e:
                Y.fail(Y.clock_wrong(e) or f'playlist: {e}')
            except (OSError, HTTPStatus) as e:
                if first and isinstance(e, HTTPStatus) and e.code in (403, 404, 410):
                    Y.fail(f'playlist: {e}')
                tries += 1
                if not said:
                    said = True
                    Y.emit(ev='net', ok=False, msg=(Y.clock_wrong(e) or str(e))[:120])
                if time.monotonic() - self.last_new > STALE_FAIL_S:
                    Y.fail('the channel is not reachable: ' + str(e)[:120])
                self.commands(Y.NET_BACKOFF[min(tries - 1, len(Y.NET_BACKOFF) - 1)])
        return None

    # -- one segment
    def segment(self, s, data):
        aus, aud = [], []
        ts = H.TS(lambda p, d, es: aus.append((p, d, es)), lambda p, d, es: aud.append((p, es)))
        try:
            ts.feed(data)
            ts.flush()
        except (ValueError, IndexError) as e:
            print(f'segment {s.seq}: {e}', file=sys.stderr, flush=True)
            self.missing(s, 'bad segment')
            return
        frames = []    # (pts90, frame, cfg)
        for p, es in aud:
            if p is None:
                continue
            fr = H.adts_frames(es, whole=True)
            for j, f in enumerate(fr):
                frames.append((p + j * 1024 * 90000 // H.SR[f[1]], f[3], f[:3]))
        firsts = [v[0] if v[0] is not None else v[1] for v in aus[:30] if (v[0] if v[0] is not None else v[1]) is not None]
        if self.tl.off is None:
            k = next((i for i, v in enumerate(aus) if H.is_key(v[2])), None)
            if k is None:
                return                         # no keyframe yet: the next segment
            self.tl.start(min(v[0] if v[0] is not None else v[1] for v in aus[k:k + 30]))
            self.vo = H.VideoOut(self.vdir, 0.0, self.trim, ms_of=self.tl.ms)
        elif firsts or frames:
            first90 = min(firsts[:1] + [f[0] for f in frames[:1]])
            gap = self.pending_gap
            joined = self.tl.begin(first90, s.disc, gap, self.td * 1000)
            if joined == 'gap':
                Y.emit(ev='gap', from_ms=round(self.tl.last_ms), to_ms=round(self.tl.last_ms + gap),
                       why=self.gap_why or 'missing')
            elif joined == 'disc':
                Y.emit(ev='disc', ms=round(self.tl.last_ms), why='tag' if s.disc else 'pts')
            self.pending_gap, self.gap_why = 0.0, None
        if self.vo.info is not None:
            key = next((v for v in aus if H.is_key(v[2])), None)
            sps = next((n for n in H.nals(key[2]) if n[0] & 0x1F == 7), None) if key else None
            if sps is not None and sps != self.vo.info['sps'] and H.sps_size(sps) != (self.vo.info['w'], self.vo.info['h']):
                Y.emit(ev='restart', why='the picture size changed')
                self.stopping = True
                return
        self.vo.segment(aus)
        if self.vo.base is None:
            return
        end90 = []
        for p, f, cfg in frames:
            ms = self.tl.ms(p)
            if ms < 0:
                continue                       # before the first keyframe
            self.pieces.add(ms, f, cfg)
        if frames:
            p, _f, cfg = frames[-1]
            end90.append(p + 1024 * 90000 // H.SR[cfg[1]])
        if aus and self.vo.info:
            end90.append(max(v[0] if v[0] is not None else v[1] for v in aus) + self.vo.info['step'])
        if end90:
            self.tl.end(max(end90))
        if self.w is not None:
            with self.w.cv:
                self.w.fetched = self.vo.max_ms
        Y.emit(ev='video', ms=self.vo.max_ms, frames=self.vo.count, bytes=self.vo.pos)
        Y.emit(ev='edge', ms=round(self.tl.last_ms), td=self.td, seq=s.seq)

    def missing(self, s, why):
        if self.tl.off is not None:
            self.pending_gap += s.dur * 1000
            self.gap_why = self.gap_why or why

    # -- run
    def run(self):
        os.makedirs(self.a.dir, exist_ok=True)
        self.window()
        self.last_new = time.monotonic()
        r = self.load(True)
        if r is None:
            return 0
        td, seq, segs, endlist = r
        self.td = td
        Y.emit(ev='start', variant=self.pl.url, bandwidth=int(self.pl.attrs.get('BANDWIDTH', 0) or 0), td=td, seq=seq)
        stale_said = False
        pool = concurrent.futures.ThreadPoolExecutor(FETCH_CONNS)
        try:
            while not self.stopping:
                t_load = time.monotonic()
                todo = []
                if self.last_seq is None:
                    todo = segs[max(0, len(segs) - self.a.back):]
                elif segs:
                    if segs[0].seq > self.last_seq + 1:
                        # fell behind the window: back to n - back, the skipped part as a gap
                        jump = segs[max(0, len(segs) - self.a.back):]
                        lost = (segs[0].seq - self.last_seq - 1) * self.td * 1000
                        lost += sum(x.dur for x in segs if x.seq < jump[0].seq) * 1000
                        if self.tl.off is not None:
                            self.pending_gap += lost
                            self.gap_why = 'behind'
                        todo = jump
                    else:
                        todo = [x for x in segs if x.seq > self.last_seq]
                if todo:
                    self.last_new = time.monotonic()
                    stale_said = False
                futs = [pool.submit(self.seg_data, x) for x in todo]
                for x, fu in zip(todo, futs):
                    data = fu.result()
                    if self.stopping:
                        break
                    if data is None:
                        self.missing(x, 'missing')
                    else:
                        self.segment(x, data)
                    self.last_seq = x.seq
                    if self.stopping:
                        break
                    self.pieces.tick()
                    self.commands()
                if self.stopping:
                    break
                if not self.pieces.caught_up and self.last_seq is not None:
                    self.pieces.caught_up = True
                    self.pieces.tick()
                if endlist and not todo:
                    self.pieces.close()
                    Y.emit(ev='ended')
                    return 0
                quiet = time.monotonic() - self.last_new
                if quiet > STALE_EV_TDS * self.td and not stale_said:
                    stale_said = True
                    Y.emit(ev='stale', secs=round(quiet))
                if quiet > STALE_FAIL_S:
                    Y.fail('the channel stopped: no new segment for %d s' % quiet)
                # the next load: TD after a change, TD/2 when unchanged (RFC 8216 6.3.4); paused (window full): wait
                nxt = t_load + (self.td if todo else self.td / 2)
                while not self.stopping:
                    self.commands(max(0.0, nxt - time.monotonic()))
                    if time.monotonic() >= nxt and not (self.w is not None and self.w.fetched - self.w.play > self.w.ahead):
                        break
                    if time.monotonic() >= nxt:
                        self.commands(1.0)
                        self.last_new = time.monotonic()   # paused on purpose: not stale
                if self.stopping:
                    break
                r = self.load(False)
                if r is None:
                    break
                td, _seq, segs, endlist = r
                self.td = td
        finally:
            pool.shutdown(wait=False)
            if self.vo is not None:
                self.vo.close(False)
        return 0


# ---------------------------------------------------------------- probe (the phone's "my sources")
PROBE_MAX = 2 << 20
M3U_MAX = 500


def extinf_title(line):
    """the title after the first comma outside quotes: an attribute may hold one (user-agent="... (KHTML, like Gecko) ...")"""
    quoted = False
    for i, ch in enumerate(line):
        if ch == '"':
            quoted = not quoted
        elif ch == ',' and not quoted:
            return line[i + 1:].strip() or None
    return None


def probe(url):
    """what a source the user added is: {"kind": "hls"} (one stream) or {"kind": "m3u", "items": [{name, url}]}"""
    final, body = get(url)
    if len(body) > PROBE_MAX:
        raise ValueError('too big for a playlist')
    text = body.decode('utf-8', 'replace').lstrip('\ufeff')
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    if not lines or not lines[0].startswith('#EXTM3U'):
        raise ValueError('not an M3U / HLS playlist')
    if any(l.startswith(('#EXT-X-TARGETDURATION', '#EXT-X-STREAM-INF', '#EXT-X-MEDIA-SEQUENCE')) for l in lines):
        return {'kind': 'hls'}
    items, name, group = [], None, ''
    for l in lines[1:]:
        if l.startswith('#EXTINF'):
            name = extinf_title(l)
            g = re.search(r'group-title="([^"]*)"', l)
            group = g.group(1).split(';')[0].strip()[:40] if g else ''
        elif l.startswith('#EXTGRP:'):
            group = l[8:].strip()[:40]
        elif not l.startswith('#'):
            u = urllib.parse.urljoin(final, l)
            if u.startswith(('http://', 'https://')) and len(u) <= 500:
                items.append({'name': (name or u.rsplit('/', 1)[-1])[:80], 'url': u, 'group': group})
            name, group = None, ''
            if len(items) >= M3U_MAX:
                break
    if not items:
        raise ValueError('the playlist lists no stream')
    return {'kind': 'm3u', 'items': items}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('cmd', choices=('live', 'probe'))
    ap.add_argument('dir')
    ap.add_argument('--url', required=True)
    ap.add_argument('--height', type=int, default=720)
    ap.add_argument('--video-dir')
    ap.add_argument('--back', type=int, default=3, help='start this many segments behind the live edge')
    ap.add_argument('--piece-ms', type=int, default=30000)
    ap.add_argument('--first-min-ms', type=int, default=6000)
    ap.add_argument('--first-max-ms', type=int, default=20000)
    ap.add_argument('--ahead-ms', type=int, default=120000)
    ap.add_argument('--behind-ms', type=int, default=10000)
    ap.add_argument('--lease', default=Y.LEASE)
    ap.add_argument('--no-cert-time', action='store_true')
    a = ap.parse_args(argv)
    Y.cert_time = not a.no_cert_time
    if os.environ.get('TVLIVE_CAFILE'):            # a computer whose store lacks a root the car's bundle has
        Y.CA = os.environ['TVLIVE_CAFILE']
    if not Y._PROXY_SET:
        Y._PROXY_SET = True
        Y.install_proxy(Y.proxy_env())
        os.environ.pop('RT_PROXY', None)
        os.environ.pop('RT_PROXY_ERROR', None)
    if Y.PROXY and 'error' in Y.PROXY:
        Y.fail(Y.PROXY['error'])
    Y.install_dns(a.lease)
    os.umask(0o022)
    if a.cmd == 'probe':
        try:
            print(json.dumps(probe(a.url)), flush=True)
            return 0
        except HTTPStatus as e:
            print(json.dumps({'error': f'HTTP {e.code}'}), flush=True)
        except Exception as e:   # noqa: BLE001
            print(json.dumps({'error': f'{e}'[:200]}), flush=True)
        return 1
    try:
        return Live(a).run()
    except Exception as e:   # noqa: BLE001
        Y.fail(f'{type(e).__name__}: {e}')


if __name__ == '__main__':
    sys.exit(main())
