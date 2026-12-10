# SPDX-License-Identifier: GPL-3.0-or-later
"""av-cartv-d on-car fetcher for AntenaPlay, in place of ytfetch.py: the same commands, arguments and events.

  apfetch.py fetch <id> <dir> --cache-dir <d> --cookies <f> [--height 720] [--info f]
                   [--stream AHEAD,BEHIND [--video-dir D --budget N] [--start-ms N] [--video-only]]
  apfetch.py extract <id> <info.json> --cache-dir <d> --cookies <f>
  apfetch.py serve --cache-dir <d> [...]      {"ev":"warm"}, then the one argv list read from stdin
  apfetch.py check --json --cache-dir <d> [--lease f]
  apfetch.py request --cache-dir <d> [--lease f]      (ytfetch.py's: one request as JSON on stdin)
  apfetch.py update --cache-dir <d>           {"ev":"ytdlp","state":"current"}: there is no yt-dlp to update
  apfetch.py login --cache-dir <d> --cookies <f>      one JSON line on stdin {"email","password"} -> {"ev":"login"}
  apfetch.py session --cache-dir <d> --cookies <f>    {"ev":"session","signed_in":bool}
  apfetch.py catalog explore|show|search <arg> --cache-dir <d> --cookies <f>   {"ev":"catalog",...}
  apfetch.py jf login|session|sign_out --cache-dir <d>   the user's Jellyfin server (apjf.py; login: {"server","user",
                  "password"} on stdin) -> {"ev":"jf","signed_in","server"}; catalog explore acasa / show /jf/<id> list it
  apfetch.py xt login|session|sign_out --cache-dir <d>   an Xtream Codes account (apxt.py; login: {"server","user",
                  "password"} on stdin) -> {"ev":"xt","signed_in"}; catalog explore xtream / show /xt/<category> list it

login: the site's own form (/intra-in-cont, its CSRF token), then only the session's cookies are kept in <f> (0600,
the fetch uid's). The password comes on stdin only (never argv, env, a file or a log line) and is dropped after the
POST. Nothing of the email, the password or the cookies is printed.

<id>: an AntenaPlay episode id (11 characters, as in https://antenaplay.ro/<slug>/<id>; /x/<id> opens it too).
The lookup reads the episode page with the user's session (--cookies, a Netscape cookie file: only its antenaplay.ro
cookies are sent, nothing of it is printed) and takes the signed HLS address the page holds (valid ~2 h) into
<dir>/stream-info.json (or <info.json>). fetch then writes what ytdec and the car's player read, as ytfetch.py does:
video.h264(.part) + index.bin (in --video-dir, <dir>/win or <dir>), audio.head.m4a then audio.m4a and meta.json in
<dir>, and prints the same JSON events: meta, stream | spill, audio, audio_head, audio_ready, video, trim, net, done |
error. Video and audio come from the server's separate tracks (nginx-vod: index-v1 / index-a1).
The network: the uplink's DNS, the Store's proxy and TLS (--no-cert-time) come from ytfetch.py, as do the window,
the hole punching and the RAM checks.
"""
import argparse
import concurrent.futures
import http.cookiejar
import html
import json
import os
import re
import shutil
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # -I leaves the script's folder out
import ytfetch as Y   # noqa: E402
import aphls as H     # noqa: E402
import apcat as C     # noqa: E402
import apjf as J      # noqa: E402
import apxt as X      # noqa: E402

JF = None        # the Jellyfin server (apjf.Server), made in main() from --cache-dir
XT = None        # the Xtream Codes account (apxt.Account), made there too
HEIGHT = 720     # --height, for a Jellyfin lookup (the server converts to it)

BASE = os.environ.get('AP_BASE') or 'https://antenaplay.ro'   # AP_BASE: the tests' local server only
HOST = 'antenaplay.ro'
UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36'
INFO_MIN_S = 15 * 60       # a looked-up address with less than this left is looked up again
AUDIO_CONNS = 4
SIGNED_OUT = 'signed out: sign in to AntenaPlay again'
UNAVAILABLE = 'unavailable: this episode has no video for this account'
REFRESH_ON = (403, 404, 410)


# ---------------------------------------------------------------- HTTP
class HTTPStatus(OSError):
    def __init__(self, code):
        super().__init__(f'HTTP {code}')
        self.code = code


def get(url, headers=None, timeout=20, limit=None, data=None):
    """-> (final url, body bytes); HTTPStatus for an answer >= 400. The Jellyfin server's own URLs get its token
    (a header) and no AntenaPlay referer"""
    h = {'User-Agent': UA, 'Referer': BASE + '/', 'Accept-Language': 'ro-RO,ro;q=0.9'}
    jh = JF.headers_for(url) if JF is not None else None
    if jh:
        del h['Referer']
        h.update(jh)
    elif XT is not None and XT.cfg.get('server') and url.startswith(XT.cfg['server'] + '/'):
        del h['Referer']   # (the provider's own API: no AntenaPlay referer)
    h.update(headers or {})
    req = urllib.request.Request(url, headers=h, data=data)
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=Y.tls_ctx()) as r:
            return r.geturl(), r.read(limit) if limit else r.read()
    except urllib.error.HTTPError as e:
        e.close()
        raise HTTPStatus(e.code) from None


def cookie_header(path):
    """the antenaplay.ro cookies of a Netscape cookie file as a Cookie header ('' when none)"""
    if not path or not os.path.isfile(path):
        return ''
    jar = http.cookiejar.MozillaCookieJar(path)
    try:
        jar.load(ignore_discard=True, ignore_expires=False)
    except (OSError, http.cookiejar.LoadError):
        return ''
    now = time.time()
    return '; '.join(f'{c.name}={c.value}' for c in jar
                     if c.domain.lstrip('.').endswith(HOST) and (not c.expires or c.expires > now))


class Web:
    """the site with the session's cookie jar (<f>, Netscape format): req(path, data, headers) -> (url, text)"""

    def __init__(self, path):
        self.path = path
        self.jar = http.cookiejar.MozillaCookieJar(path)
        if path and os.path.isfile(path):
            try:
                self.jar.load(ignore_discard=True, ignore_expires=True)
            except (OSError, http.cookiejar.LoadError):
                pass
        self.op = urllib.request.build_opener(urllib.request.HTTPSHandler(context=Y.tls_ctx()),
                                              urllib.request.HTTPCookieProcessor(self.jar))

    def req(self, path, data=None, headers=None):
        url = urllib.parse.urljoin(BASE + '/', path)
        h = {'User-Agent': UA, 'Accept-Language': 'ro-RO,ro;q=0.9', 'Accept': 'text/html,application/xhtml+xml'}
        if data is not None:
            h.update({'Content-Type': 'application/x-www-form-urlencoded', 'Origin': BASE, 'Referer': url})
        h.update(headers or {})
        body = urllib.parse.urlencode(data).encode() if data is not None else None
        try:
            with self.op.open(urllib.request.Request(url, data=body, headers=h), timeout=20) as r:
                return r.geturl(), r.read().decode('utf-8', 'replace')
        except urllib.error.HTTPError as e:
            e.close()
            raise HTTPStatus(e.code) from None

    def signed_in(self):
        return 'href="/logout"' in self.req('/cont/profil')[1]   # anonymous, /cont/profil opens too, without it

    def save(self):
        keep = http.cookiejar.MozillaCookieJar(self.path)
        for c in self.jar:
            if c.domain.lstrip('.').endswith(HOST):
                keep.set_cookie(c)
        os.makedirs(os.path.dirname(os.path.abspath(self.path)), exist_ok=True)
        tmp = self.path + '.tmp'
        keep.save(tmp, ignore_discard=True, ignore_expires=True)
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)


def login_cmd(a):
    try:
        cred = json.loads(sys.stdin.readline())
        email, pw = str(cred['email']).strip(), str(cred['password'])
    except (ValueError, KeyError, TypeError):
        Y.fail('login: bad input')
    cred = None
    if not email or not pw or len(email) > 200 or len(pw) > 200:
        Y.fail('login: email and password needed')
    Y.install_dns(a.lease)
    w = Web(None)
    w.path = a.cookies
    try:
        _, page = w.req('/intra-in-cont')
        m = re.search(r'name="_token"\s+value="([^"]+)"', page) or re.search(r'value="([^"]+)"\s+name="_token"', page)
        if not m:
            Y.fail('login: the sign-in form changed')
        try:
            w.req('/intra-in-cont', {'email': email, 'password': pw, '_token': m.group(1)})
        finally:
            pw = None
        ok = w.signed_in()
    except HTTPStatus as e:
        Y.fail(f'login: {e}')
    except OSError as e:
        Y.fail(Y.clock_wrong(e) or f'login offline: {e}')
    if not ok:
        Y.fail('login: wrong email or password, or the site asks for a check this cannot do')
    w.save()
    Y.emit(ev='login', ok=True)
    return 0


def session_cmd(a):
    Y.install_dns(a.lease)
    if not a.cookies or not os.path.isfile(a.cookies):
        Y.emit(ev='session', signed_in=False)
        return 0
    try:
        ok = Web(a.cookies).signed_in()
    except OSError as e:
        Y.fail(Y.clock_wrong(e) or f'session offline: {e}')
    Y.emit(ev='session', signed_in=ok)
    return 0


def catalog_cmd(a):
    kind, arg = a.id, a.dir
    Y.install_dns(a.lease)
    w = Web(a.cookies)
    try:
        if kind == 'explore' and arg == J.EXPLORE or kind == 'show' and arg.startswith('/jf/'):
            if not JF.signed_in:
                Y.fail('jellyfin: not signed in, sign in from the phone remote')
            data = JF.explore() if kind == 'explore' else JF.show(arg)
        elif kind == 'explore' and arg == X.EXPLORE or kind == 'show' and arg.startswith('/xt/'):
            if not XT.signed_in:
                Y.fail('xtream: not signed in, sign in from the phone remote')
            data = XT.explore() if kind == 'explore' else XT.show(arg)
        elif kind == 'search' and a.own:   # CarTV: only the user's own sources, the films at home first
            data = {'shows': [], 'episodes': []}
            for name, src, fn in (('jf', JF, JF.search), ('xtream', XT, XT.search)):
                if not src.signed_in:
                    continue
                try:
                    r = fn(arg[:200])
                    if isinstance(r, dict):
                        data['shows'] += r['shows']
                        data['episodes'] += r['episodes']
                    else:
                        data['episodes'] += r
                except (OSError, ValueError, J.SignedOut, X.SignedOut) as e:
                    print(f'{name} search: {e}', file=sys.stderr, flush=True)
        elif kind == 'explore':
            if arg not in C.EXPLORE:
                Y.fail('catalog: explore emisiuni|seriale|filme|sport')
            data = C.explore(w, arg)
        elif kind == 'show':
            data = C.show(w, arg, a.pages)
        elif kind == 'search':
            data = C.search(w, arg[:200])
            if JF.signed_in:   # the films at home first
                try:
                    j = JF.search(arg[:200])
                    data = {'shows': j['shows'] + list(data.get('shows') or []),
                            'episodes': j['episodes'] + list(data.get('episodes') or [])}
                except (OSError, ValueError, J.SignedOut) as e:
                    print(f'jf search: {e}', file=sys.stderr, flush=True)
        else:
            Y.fail('catalog: explore|show|search')
    except (J.SignedOut, X.SignedOut) as e:
        Y.fail(str(e))
    except OSError as e:
        Y.fail(Y.clock_wrong(e) or f'catalog offline: {e}')
    except (ValueError, KeyError, IndexError, AttributeError) as e:
        Y.fail(f'catalog: the page changed ({e})')
    Y.emit(ev='catalog', kind=kind, arg=arg, data=data)
    return 0


# ---------------------------------------------------------------- the episode
def meta_text(page, *pats):
    for p in pats:
        m = re.search(p, page)
        if m:
            return html.unescape(m.group(1)).strip()
    return ''


def jf_film(vid):
    """a Jellyfin film's short id (apjf: "j" + 10 characters) that the server knows"""
    if not vid.startswith('j') or JF is None or not JF.signed_in:
        return False
    try:
        return bool(JF.guid_of(vid))
    except (OSError, ValueError, J.SignedOut):
        return False


def lookup(vid, cookies):
    """the episode page with the user's session -> info {id, hls, title, channel, thumb, expires, at}; a Jellyfin
    film: the server's HLS address (apjf.Server.lookup)"""
    if jf_film(vid):
        try:
            return JF.lookup(vid, HEIGHT)
        except J.SignedOut as e:
            raise LookupError(str(e)) from None
    ck = cookie_header(cookies)
    _, body = get(f'{BASE}/x/{vid}', {'Cookie': ck} if ck else None)
    page = body.decode('utf-8', 'replace')
    m = re.search(r'"streamURL"\s*:\s*"((?:[^"\\]|\\.)+)"', page) or \
        re.search(r'"contentUrl"\s*:\s*"((?:[^"\\]|\\.)+\.m3u8[^"]*)"', page)
    if not m:
        raise LookupError(UNAVAILABLE if 'href="/logout"' in page else SIGNED_OUT)
    hls = json.loads('"' + m.group(1) + '"')
    if not hls.startswith('https://') and not (os.environ.get('AP_BASE') and hls.startswith(BASE)):
        raise LookupError('lookup: not an https address')
    title = meta_text(page, r'<h1[^>]*>\s*([^<]+?)\s*</h1>', r'<title>\s*([^<]+?)\s*</title>')
    channel = ''   # the show: the part of "S18 E12 | Chefi la cutite" / "Conclave | Trailer" that is no episode number
    if ' | ' in title:
        first, rest = title.split(' | ', 1)
        channel = rest if re.match(r'^(?:S\d+\s*)?E[\d ,si]+$|^Episod', first, re.I) else first
    thumb = meta_text(page, r'<meta property="og:image" content="(https://[^"]+)"', r'"thumbnailUrl"\s*:\s*"(https://[^"]+)"')
    q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(hls).query))
    exp = int(q['endtime']) if q.get('endtime', '').isdigit() else int(time.time()) + 3600
    return {'id': vid, 'hls': hls, 'title': title, 'channel': channel, 'thumb': thumb, 'expires': exp, 'at': int(time.time())}


def load_info(path, vid):
    try:
        with open(path) as f:
            info = json.load(f)
    except (OSError, ValueError, TypeError):
        return None
    if not isinstance(info, dict) or info.get('id') != vid or info.get('expires', 0) - time.time() < INFO_MIN_S:
        return None
    return info


def save_info(path, info):
    tmp = path + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)   # a signed address: the fetch uid only
    with os.fdopen(fd, 'w') as f:
        json.dump(info, f)
    os.replace(tmp, path)


def lookup_or_fail(a):
    try:
        return lookup(a.id, a.cookies)
    except LookupError as e:
        Y.fail(str(e))
    except Exception as e:   # noqa: BLE001
        Y.fail(Y.clock_wrong(e) or f'lookup: {e}')


class Hls:
    """the variant's video and audio segment lists; refresh() looks the episode up again (the address expired)"""

    def __init__(self, a, info):
        self.a, self.info, self.lock = a, info, threading.Lock()
        self.load()

    def load(self):
        url = self.info['hls']
        kind, items = H.parse_m3u8(get(url)[1].decode('utf-8', 'replace'), url)
        if kind != 'master':
            raise ValueError('not a master playlist')
        self.attrs, media = H.pick_variant(items, self.a.height)
        vurl, aurl = H.split_urls(media)
        self.separate = vurl != aurl
        v = self.segments(vurl)
        jf = bool(self.info.get('jf'))   # Jellyfin: the sound comes apart (jf_audio), not from these segments
        aa = self.segments(aurl) if self.a.cmd == 'fetch' and not self.a.video_only and not jf else v
        if hasattr(self, 'video') and (len(v) != len(self.video)):
            raise ValueError('the episode changed (%d segments, was %d)' % (len(v), len(self.video)))
        self.video, self.audio = v, aa

    @staticmethod
    def segments(url):
        kind, items = H.parse_m3u8(get(url)[1].decode('utf-8', 'replace'), url)
        if kind != 'media':
            raise ValueError('not a media playlist')
        return items

    def refresh(self, seen):
        """a new address once for every caller that saw the old one (seen: the info's 'at' they used)"""
        with self.lock:
            if self.info['at'] != seen:
                return
            self.info = lookup(self.a.id, self.a.cookies)
            save_info(os.path.join(self.a.dir, 'stream-info.json'), self.info)
            self.load()


def seg_get(hls, which, i, window=None, refreshes=Y.REFRESH_MAX):
    """segment i of 'video' or 'audio', tried again while the window lasts (net events), a new lookup on 403/404/410"""
    tries, said, left = 0, False, refreshes
    while True:
        seen = hls.info['at']
        url = getattr(hls, which)[i][1]
        try:
            _, data = get(url, timeout=30)
            if said:
                Y.emit(ev='net', ok=True, tries=tries)
            return data
        except HTTPStatus as e:
            if e.code not in REFRESH_ON or left <= 0:
                raise
            left -= 1
            try:
                hls.refresh(seen)
            except LookupError as le:
                Y.fail(str(le))
        except (OSError, ValueError) as e:
            if window is not None and window.gone:
                raise
            tries += 1
            if not said:
                said = True
                Y.emit(ev='net', ok=False, msg=str(e)[:120])
            time.sleep(Y.NET_BACKOFF[min(tries - 1, len(Y.NET_BACKOFF) - 1)])
            if window is None and tries > 8:
                raise


def cover(url):
    if not url:
        return None
    try:
        _, data = get(url, timeout=5, limit=Y.COVER_MAX + 1)
    except (OSError, ValueError) as e:
        print(f'cover: {e}', file=sys.stderr, flush=True)
        return None
    ok = 0 < len(data) <= Y.COVER_MAX and (data[:2] == b'\xff\xd8' or data[:8] == b'\x89PNG\r\n\x1a\n')
    return data if ok else None


# ---------------------------------------------------------------- fetch
def plan_window(a, bps):
    """as ytfetch.plan_stream: the window in --video-dir (RAM) when it fits, else <dir>/win; None: the whole video"""
    ahead, behind = Y.window_ms(a.stream[0], a.stream[1], bps)
    need = int(bps * (ahead + behind) // 1000 + 3 * Y.VIDEO_CHUNK + Y.RAM_FLOOR)
    punch, vdir, why = Y.punch_fn(), None, None
    if not a.video_dir:
        why = 'no RAM folder'
    elif not Y.mem_ok():
        why = f'{Y.mem_available() >> 20} MiB of memory available'
    else:
        room = min(a.budget, Y.ram_free(a.video_dir)) if a.budget else Y.ram_free(a.video_dir)
        if need > room:
            why = f'needs {need >> 20} MiB of RAM, {room >> 20} MiB there'
        elif not Y.can_punch(a.video_dir, punch):
            why = 'no hole punching on ' + a.video_dir
        else:
            vdir = a.video_dir
    if vdir is None:
        vdir = os.path.join(a.dir, 'win')
        os.makedirs(vdir, exist_ok=True)
        if not Y.can_punch(vdir, punch):
            Y.emit(ev='spill', why='no hole punching on ' + vdir, dir=a.dir)
            return None
    return {'ahead': ahead, 'behind': behind, 'need': need, 'punch': punch, 'dir': vdir, 'ram': vdir == a.video_dir,
            'why': why}


def fetch(a):
    if not Y.ID_RE.match(a.id):
        Y.fail('bad id')
    os.umask(0o022)
    Y.install_dns(a.lease)
    info = load_info(a.info, a.id) if a.info else None
    looked_up = info is None
    info = info or lookup_or_fail(a)
    try:
        hls = Hls(a, info)
    except Exception as e:   # noqa: BLE001
        Y.fail(Y.clock_wrong(e) or f'playlist: {e}')
    if looked_up:
        save_info(os.path.join(a.dir, 'stream-info.json'), info)
    vsegs = hls.video
    starts, t = [], 0.0
    for d, _ in vsegs:
        starts.append(t)
        t += d
    duration = t
    meta = {'id': a.id, 'title': info.get('title'), 'channel': info.get('channel'), 'duration_s': round(duration),
            'chapters': []}
    with open(os.path.join(a.dir, 'meta.json.tmp'), 'w') as f:
        json.dump(meta, f)
    os.replace(os.path.join(a.dir, 'meta.json.tmp'), os.path.join(a.dir, 'meta.json'))
    Y.emit(ev='meta', title=meta['title'], duration_s=meta['duration_s'], chapters=[])

    bps = max(1, int(hls.attrs.get('BANDWIDTH', 0) or 2500000) // 8)
    plan = plan_window(a, bps) if a.stream else None
    if a.video_only and not plan:
        Y.fail('video: cannot stream it again from there')
    i0 = 0
    if plan:
        while i0 + 1 < len(vsegs) and starts[i0 + 1] <= a.start_ms / 1000:
            i0 += 1
    from_ms = round(starts[i0] * 1000)
    w = trim = None
    vdir = a.dir
    if plan:
        vdir = plan['dir']
        w = Y.Window(plan['ahead'], plan['behind'], from_ms)
        w.listen(sys.stdin)
        trim = Y.Trimmer(w, plan['punch'])
        Y.emit(ev='stream', ahead_ms=w.ahead, behind_ms=w.behind, need=plan['need'], video_bytes=int(bps * duration),
               from_ms=from_ms, fragment=i0, fragments=len(vsegs), dir=vdir, stored='ram' if plan['ram'] else 'flash',
               codec='h264', **({'why': plan['why']} if plan['why'] else {}))
    vo = H.VideoOut(vdir, starts[i0], trim)
    st = {'err': None}
    base_ready = threading.Event()

    if plan and plan['ram']:
        def free_ok():
            return Y.ram_free(vdir) >= Y.RAM_FLOOR and Y.mem_ok()
    else:
        def free_ok():
            return Y.ram_free(vdir) >= Y.MIN_FREE

    def video():
        try:
            for i in range(i0, len(vsegs)):
                if w is not None:
                    w.wait_room(free_ok, tick=trim.poll)
                elif shutil.disk_usage(vdir).free < Y.MIN_FREE:   # (the whole video lands on /var/opt)
                    raise OSError('head unit storage almost full: video stopped')
                aus = []
                ts = H.TS(lambda p, dd, es: aus.append((p, dd, es)), lambda *x: None)
                ts.feed(seg_get(hls, 'video', i, w))
                ts.flush()
                vo.segment(aus)
                if vo.base is not None:
                    base_ready.set()
                if w is not None:
                    with w.cv:
                        w.fetched = vo.max_ms
                Y.emit(ev='video', ms=vo.max_ms, frames=vo.count, bytes=vo.pos,
                       waited=round(w.waited) if w else 0, pct=min(100, round(vo.max_ms / 10 / duration)) if duration else 0)
            vo.close(True)
        except BaseException as e:   # noqa: BLE001
            st['err'] = st['err'] or e
            base_ready.set()
            vo.close(False)

    tv = threading.Thread(target=video, daemon=True)
    tv.start()
    if not a.video_only:
        art = {'cover': None}
        tc = threading.Thread(target=lambda: art.__setitem__('cover', cover(info.get('thumb'))), daemon=True)
        tc.start()
        base_ready.wait()
        if st['err']:
            Y.fail(f"video: {st['err']}")
        (jf_audio if info.get('jf') else audio)(a, hls, vo, meta, art, tc)
    tv.join()
    if st['err']:
        Y.fail(f"video: {st['err']}")
    Y.emit(ev='video', ms=vo.max_ms, frames=vo.count, bytes=vo.pos, waited=round(w.waited) if w else 0, pct=100)
    Y.emit(ev='done')
    return 0


def audio(a, hls, vo, meta, art, tc):
    """the whole audio track into <dir>: audio.head.m4a once the gap-free part covers max(60 s, 1.5 x the rest's
    estimated time), then audio.m4a (the car's player needs a complete file)"""
    ao = H.AudioOut(a.dir)
    asegs = hls.audio
    t0, got = time.time(), 0
    tick = Y.Throttle()

    def udta():
        return Y.tags_udta(meta['title'], meta['channel'], art['cover'])

    def one(i):
        pes = []
        ts = H.TS(lambda *x: None, lambda p, dd, es: pes.append((p, es)))
        data = seg_get(hls, 'audio', i)
        ts.feed(data)
        ts.flush()
        return pes, len(data)

    head = False
    try:
        with concurrent.futures.ThreadPoolExecutor(AUDIO_CONNS) as ex:
            for i, (pes, nb) in enumerate(ex.map(one, range(len(asegs)))):
                ao.segment(pes, vo.base)
                got += nb
                done = i + 1
                if tick():
                    Y.emit(ev='audio', pct=min(100, round(done * 100 / len(asegs))))
                if not head and done < len(asegs):
                    rate = got / max(0.001, time.time() - t0)
                    rest = got / done * (len(asegs) - done) / rate
                    if ao.ms() >= max(Y.HEAD_MIN_MS, 1500 * rest):
                        ao.write('audio.head.m4a', udta=udta())
                        head = True
                        Y.emit(ev='audio_head', ms=ao.ms(), bytes=os.path.getsize(os.path.join(a.dir, 'audio.head.m4a')))
        ao.close()
        tc.join(timeout=5)
        n = ao.write('audio.m4a', udta=udta())
        os.remove(ao.raw)
    except BaseException as e:   # noqa: BLE001
        Y.fail(f'audio: {e}')
    Y.emit(ev='audio_ready', bytes=n)


def jf_head_due(done_ms, total_ms, secs, start_ms=0):
    """audio.head.m4a now? It covers HEAD_MIN_MS and 1.5x the rest's estimated time, as audio()'s, and past the place
    the play resumes at plus HEAD_MIN_MS: the car plays the head from there (a head that ends before it, the car waits
    for audio.m4a with the picture held, car 2026-12-10: a resume at 13:18 never went on)"""
    if done_ms >= total_ms - 5000:
        return False
    rate = done_ms / max(0.001, secs)       # ms of sound per s
    rest = (total_ms - done_ms) / max(1.0, rate)
    return done_ms >= max(Y.HEAD_MIN_MS, 1500 * rest, (start_ms or 0) + Y.HEAD_MIN_MS)


def jf_audio(a, hls, vo, meta, art, tc):
    """a Jellyfin film's sound: the server's AAC (ADTS) conversion of the whole track, one download (the server
    converts ~90x faster than real time), audio.head.m4a then audio.m4a as audio() writes them"""
    ao = H.AudioOut(a.dir)
    url = hls.info['jf']['audio']
    total_ms = max(1, meta['duration_s'] * 1000)
    t0, head, tick, tries = time.time(), False, Y.Throttle(), 0

    def udta():
        return Y.tags_udta(meta['title'], meta['channel'], art['cover'])

    try:
        while True:
            h = {'User-Agent': UA}
            h.update(JF.headers_for(url) or {})
            got, buf = 0, b''
            ao.close()
            ao = H.AudioOut(a.dir)
            try:
                with urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=60, context=Y.tls_ctx()) as r:
                    while True:
                        chunk = r.read(256 * 1024)
                        if not chunk:
                            break
                        got += len(chunk)
                        buf += chunk
                        n = J.adts_complete(buf)
                        if n:
                            ao.segment([(None, buf[:n])], None)
                            buf = buf[n:]
                        done_ms = ao.ms()
                        if tick():
                            Y.emit(ev='audio', pct=min(99, round(done_ms * 100 / total_ms)))
                        if not head and jf_head_due(done_ms, total_ms, time.time() - t0, a.start_ms):
                            ao.write('audio.head.m4a', udta=udta())
                            head = True
                            Y.emit(ev='audio_head', ms=done_ms, bytes=os.path.getsize(os.path.join(a.dir, 'audio.head.m4a')))
                break
            except urllib.error.HTTPError as e:
                e.close()
                if e.code == 401:
                    raise RuntimeError('jellyfin: signed out, sign in again from the phone remote') from None
                raise RuntimeError(f'HTTP {e.code}') from None
            except OSError as e:
                if head:
                    raise      # the head is playing: the daemon fetches again
                tries += 1
                if tries > 3:
                    raise
                Y.emit(ev='net', ok=False, msg=str(e)[:120])
                time.sleep(Y.NET_BACKOFF[min(tries - 1, len(Y.NET_BACKOFF) - 1)])
        if not ao.cfg:
            raise RuntimeError('the server sent no sound')
        ao.close()
        tc.join(timeout=5)
        n = ao.write('audio.m4a', udta=udta())
        os.remove(ao.raw)
    except BaseException as e:   # noqa: BLE001
        Y.fail(f'audio: {e}')
    Y.emit(ev='audio_ready', bytes=n)


def jf_cmd(a):
    """jf login|session|sign_out: the Jellyfin server (login: one JSON line on stdin {server, user, password})"""
    Y.install_dns(a.lease)
    what = a.id
    try:
        if what == 'login':
            try:
                cred = json.loads(sys.stdin.readline())
                server, user, pw = str(cred['server']), str(cred['user']).strip(), str(cred['password'])
            except (ValueError, KeyError, TypeError):
                Y.fail('jf login: bad input')
            cred = None
            if not server or not user or len(server) > 200 or len(user) > 200 or len(pw) > 200:
                Y.fail('jf login: server and user needed')
            try:
                JF.login(server, user, pw)
            finally:
                pw = None
            Y.emit(ev='jf', signed_in=True, server=JF.cfg['server'])
        elif what == 'session':
            if JF.signed_in:
                JF.req(f"/Users/{JF.cfg['user']}")
            Y.emit(ev='jf', signed_in=JF.signed_in, server=JF.cfg.get('server') if JF.signed_in else None)
        elif what == 'sign_out':
            JF.sign_out()
            Y.emit(ev='jf', signed_in=False, server=None)
        else:
            Y.fail('jf: login|session|sign_out')
    except J.SignedOut:
        JF.sign_out() if what == 'session' else None
        if what == 'session':
            Y.emit(ev='jf', signed_in=False, server=None)
            return 0
        Y.fail('jf login: wrong user or password')
    except HTTPStatus as e:
        Y.fail(f'jf: the server answered {e.code}')
    except ValueError as e:
        Y.fail(f'jf: {e}')
    except OSError as e:
        Y.fail(Y.clock_wrong(e) or f'jf offline: {e}')
    return 0


def xt_cmd(a):
    """xt login|session|sign_out: the Xtream Codes account (login: one JSON line on stdin {server, user, password})"""
    Y.install_dns(a.lease)
    what = a.id
    try:
        if what == 'login':
            try:
                cred = json.loads(sys.stdin.readline())
                server, user, pw = str(cred['server']), str(cred['user']).strip(), str(cred['password'])
            except (ValueError, KeyError, TypeError):
                Y.fail('xtream login: bad input')
            cred = None
            if not server or not user or not pw or len(server) > 200 or len(user) > 200 or len(pw) > 200:
                Y.fail('xtream login: server, user and password needed')
            try:
                XT.login(server, user, pw)
            finally:
                pw = None
            Y.emit(ev='xt', signed_in=True)
        elif what == 'session':
            if XT.signed_in:
                XT.check()
            Y.emit(ev='xt', signed_in=XT.signed_in)
        elif what == 'sign_out':
            XT.sign_out()
            Y.emit(ev='xt', signed_in=False)
        else:
            Y.fail('xt: login|session|sign_out')
    except X.SignedOut as e:
        if what == 'session':
            XT.sign_out()
            Y.emit(ev='xt', signed_in=False)
            return 0
        Y.fail(str(e) if 'account is' in str(e) else 'xtream login: wrong user or password')
    except HTTPStatus as e:
        Y.fail(f'xtream: the server answered {e.code}')
    except ValueError as e:
        Y.fail(str(e) if str(e).startswith('xtream') else f'xtream: {e}')
    except OSError as e:
        Y.fail(Y.clock_wrong(e) or f'xtream offline: {e}')
    return 0


def extract_cmd(a):
    """the lookup only, into <info.json> (a prefetch: play then skips it while the address is fresh)"""
    if not Y.ID_RE.match(a.id):
        Y.fail('bad id')
    Y.install_dns(a.lease)
    info = lookup_or_fail(a)
    os.makedirs(os.path.dirname(os.path.abspath(a.dir)), exist_ok=True)
    save_info(a.dir, info)
    Y.emit(ev='done')
    return 0


def check_json(a):
    """the daemon's health rows (its keys ytdlp, dns, tls): the fetcher, the uplink's DNS, HTTPS to antenaplay.ro"""
    Y.emit(ev='check', name='ytdlp', ok=True, info='AntenaPlay fetcher (HLS, no yt-dlp)', version='apfetch')
    servers = Y.install_dns(a.lease)
    try:
        import socket
        ip = socket.getaddrinfo(HOST, 443)[0][4][0]
        Y.emit(ev='check', name='dns', ok=True, info=f'{HOST} resolves' + (' (uplink DNS)' if servers else ''))
    except OSError as e:
        Y.emit(ev='check', name='dns', ok=False, info=f'{HOST}: {e}'[:120])
        Y.emit(ev='done', ok=False)
        return 1
    del ip
    try:
        get(BASE + '/', timeout=8, limit=1024)
        Y.emit(ev='check', name='tls', ok=True, info=f'HTTPS to {HOST}')
        ok = True
    except Exception as e:   # noqa: BLE001
        Y.emit(ev='check', name='tls', ok=False, info=(Y.clock_wrong(e) or f'{HOST}: {e}')[:120])
        ok = False
    Y.emit(ev='done', ok=ok)
    return 0 if ok else 1


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('cmd', choices=('fetch', 'extract', 'serve', 'check', 'request', 'update', 'login', 'session', 'catalog', 'jf', 'xt'))
    ap.add_argument('id', nargs='?')
    ap.add_argument('dir', nargs='?')
    ap.add_argument('--cache-dir', required=True)
    ap.add_argument('--cookies', help='the AntenaPlay session (Netscape cookie file)')
    ap.add_argument('--height', type=int, default=720)
    ap.add_argument('--lease', default=Y.LEASE)
    ap.add_argument('--info')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--no-cert-time', action='store_true')
    ap.add_argument('--stream', type=lambda s: tuple(int(x) for x in s.split(',')), metavar='AHEAD_MS,BEHIND_MS')
    ap.add_argument('--video-dir')
    ap.add_argument('--budget', type=int, default=0)
    ap.add_argument('--start-ms', type=int, default=0)
    ap.add_argument('--video-only', action='store_true')
    ap.add_argument('--pages', type=int, default=0, help='catalog show: at most N pages of episodes (0: all)')
    ap.add_argument('--own', action='store_true', help='catalog search: only the user\'s own sources (Jellyfin, Xtream)')
    for x in ('--node', '--pyz', '--releases'):   # ytfetch.py's, which the daemon may still pass: unused here
        ap.add_argument(x)
    ap.add_argument('--uid', type=int)
    ap.add_argument('--avc1', action='store_true')
    a = ap.parse_args(argv)
    if (a.start_ms or a.video_only or a.video_dir) and not a.stream:
        Y.fail('--start-ms, --video-only and --video-dir go with --stream')
    Y.cert_time = not a.no_cert_time
    global JF, XT, HEIGHT
    HEIGHT = a.height
    if a.cmd in ('fetch', 'extract', 'catalog', 'jf', 'xt'):   # (serve: the job it reads makes it, with its --cookies)
        try:
            JF = J.Server(get, a.cache_dir, a.cookies)
            XT = X.Account(get, a.cache_dir, a.cookies)
        except OSError as e:
            Y.fail(f'jellyfin: its folder: {e}')
    if not Y._PROXY_SET:
        Y._PROXY_SET = True
        Y.install_proxy(Y.proxy_env())
        os.environ.pop('RT_PROXY', None)
        os.environ.pop('RT_PROXY_ERROR', None)
    if Y.PROXY and 'error' in Y.PROXY and a.cmd in ('fetch', 'extract', 'serve', 'login', 'session', 'catalog', 'jf', 'xt'):
        Y.fail(Y.PROXY['error'])
    if a.cmd == 'request':
        Y.install_dns(a.lease)
        return Y.request_cmd()
    if a.cmd == 'check':
        return check_json(a)
    if a.cmd == 'update':
        Y.emit(ev='ytdlp', state='current', version='none', bundled='none')
        return 0
    if a.cmd == 'login':
        return login_cmd(a)
    if a.cmd == 'jf':
        return jf_cmd(a)
    if a.cmd == 'xt':
        return xt_cmd(a)
    if a.cmd == 'session':
        return session_cmd(a)
    if a.cmd == 'catalog':
        if not a.id or a.dir is None:
            Y.fail('usage: catalog explore|show|search <arg>')
        return catalog_cmd(a)
    if a.cmd == 'serve':
        Y.install_dns(a.lease)
        Y.emit(ev='warm')
        try:
            job = json.loads(sys.stdin.readline())
        except ValueError:
            return 0
        if not isinstance(job, list) or not job or job[0] not in ('fetch', 'extract'):
            Y.fail('bad job')
        return main([str(x) for x in job])
    if not a.id or not a.dir:
        Y.fail('usage: fetch|extract <id> <dir|info.json> --cache-dir <d> --cookies <f>')
    return extract_cmd(a) if a.cmd == 'extract' else fetch(a)


if __name__ == '__main__':
    sys.exit(main())
