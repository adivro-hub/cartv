# SPDX-License-Identifier: GPL-3.0-or-later
"""apjf.py - the user's own Jellyfin server as a CarTV source, used by apfetch.py.

The server converts each film on the fly (its own GPU/CPU) into what the car plays: an HLS stream of H.264 (720p at
most, ~3 Mbit/s) whose TS segments the fetcher reads like an AntenaPlay episode's, with the Romanian subtitles burnt
into the picture when the file has them, and the sound as a separate AAC (ADTS) download, which becomes audio.m4a.

State: <the --cookies file's folder>/jf/ (cache/ap/jf on the car: the fetch uid's own folder, 0700; the cache folder
itself is root's), else <cache-dir>/../jf/: server.json {server, user, token, device} (0600, written at login)
and ids.json (the short ids of the catalog's films and episodes -> the server's item ids).

Ids: an episode or film is "j" + 10 base64url characters of its item id (11 characters, as the daemon's ID_RE); a
series is "s9" + 8 digits (a show tile's id), its page "/jf/<item id>".
The password goes to the server once, at login, from stdin; only the server's token is kept. Nothing of the token is
printed: the HLS address in stream-info.json carries none (every request sends it in a header).
"""
import base64
import hashlib
import json
import os
import re
import secrets
import time
import urllib.parse

GUID_RE = re.compile(r'^[0-9a-f]{32}$')
PATH_RE = re.compile(r'^/jf/([0-9a-f]{32})$')
SERVER_RE = re.compile(r'^https?://[A-Za-z0-9.\-]{1,200}(?::\d{1,5})?$')
CLIENT, VERSION = 'CarTV BMW', '0.1.0'
ROMANIAN = ('rum', 'ron', 'rom', 'ro')
ENGLISH = ('eng', 'en')


def pick_sub(streams):
    """the subtitle to burn in: Romanian, else English; a full one before a forced one (only the foreign lines) or
    one for the hard of hearing (SDH), the file's default first -> its Index or None"""
    best = None
    for s in streams or []:
        if s.get('Type') != 'Subtitle' or s.get('Index') is None:
            continue
        lang = (s.get('Language') or '').lower()
        tier = 0 if lang in ROMANIAN else 1 if lang in ENGLISH else None
        if tier is None:
            continue
        title = ' '.join(str(s.get(k) or '') for k in ('Title', 'DisplayTitle')).lower()
        sdh = bool(s.get('IsHearingImpaired')) or 'sdh' in title or 'hearing' in title
        forced = bool(s.get('IsForced')) or 'forced' in title
        key = (tier, forced, sdh, not s.get('IsDefault'))
        if best is None or key < best[0]:
            best = (key, s.get('Index'))
    return best[1] if best else None
# the video's bitrate by height: phone data in mind (0.3.2: about half of 0.3.1's; the car's screen is 1920x720 at most)
BITRATE = {360: 450000, 480: 800000, 720: 1600000}
LIMIT = 200          # films / series per section
EXPLORE = 'acasa'


class SignedOut(Exception):
    pass


def state_dir(cache_dir, cookies=None):
    return os.path.join(os.path.dirname(os.path.abspath(cookies or cache_dir)), 'jf')


def _save(path, obj):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)   # (made when first written, never only to read)
    tmp = path + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump(obj, f)
    os.replace(tmp, path)


def _load(path):
    try:
        with open(path) as f:
            v = json.load(f)
        return v if isinstance(v, dict) else None
    except (OSError, ValueError):
        return None


def short_id(guid):
    return 'j' + base64.urlsafe_b64encode(bytes.fromhex(guid)[:8]).decode()[:10]


def show_id(guid):
    return '9' + str(int(hashlib.sha1(guid.encode()).hexdigest()[:12], 16) % 10 ** 8).zfill(8)


class Server:
    """the logged-in server: req(path, query, body) -> JSON, the auth header for its own URLs only"""

    def __init__(self, get, cache_dir, cookies=None):
        self.get, self.dir = get, state_dir(cache_dir, cookies)
        self.cfg = _load(os.path.join(self.dir, 'server.json')) or {}

    @property
    def signed_in(self):
        return bool(self.cfg.get('token') and self.cfg.get('server') and self.cfg.get('user'))

    def auth(self, token=None):
        dev = self.cfg.get('device') or 'cartv-' + secrets.token_hex(6)
        self.cfg['device'] = dev
        tok = token if token is not None else self.cfg.get('token')
        v = f'MediaBrowser Client="{CLIENT}", Device="BMW", DeviceId="{dev}", Version="{VERSION}"'
        return {'Authorization': v + (f', Token="{tok}"' if tok else '')}

    def headers_for(self, url):
        s = self.cfg.get('server')
        if s and self.cfg.get('token') and (url == s or url.startswith(s + '/')):
            return self.auth()
        return None

    def req(self, path, query=None, body=None, server=None, token=None):
        url = (server or self.cfg['server']) + path + ('?' + urllib.parse.urlencode(query) if query else '')
        h = dict(self.auth(token), Accept='application/json')
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h['Content-Type'] = 'application/json'
        try:
            _, raw = self.get(url, h, data=data)
        except OSError as e:   # apfetch's HTTPStatus (an OSError with .code; apfetch runs as __main__)
            if getattr(e, 'code', None) == 401:
                raise SignedOut('jellyfin: signed out, sign in again from the phone remote') from None
            raise
        return json.loads(raw.decode('utf-8')) if raw else None

    # -------------------------------------------------------------- login
    def login(self, server, user, password):
        # (typed on the iDrive: the keyboard may capitalize the first letter or put a space after a dot)
        server = re.sub(r'\s+', '', str(server)).rstrip('/')
        m = re.match(r'^(https?)://', server, re.I)
        server = (m.group(1).lower() + '://' + server[m.end():]) if m else 'https://' + server
        server = re.sub(r'^(https?://)([^/:]+)', lambda x: x.group(1) + x.group(2).lower(), server)
        if not SERVER_RE.match(server):
            raise ValueError('the server address is not valid')
        self.cfg = {'device': self.cfg.get('device')}
        r = self.req('/Users/AuthenticateByName', body={'Username': user, 'Pw': password}, server=server, token='')
        tok, uid = r.get('AccessToken'), (r.get('User') or {}).get('Id')
        if not tok or not uid:
            raise ValueError('the server gave no token')
        self.cfg.update(server=server, token=tok, user=uid, name=(r.get('User') or {}).get('Name', ''))
        _save(os.path.join(self.dir, 'server.json'), self.cfg)

    def sign_out(self):
        try:
            os.remove(os.path.join(self.dir, 'server.json'))
        except FileNotFoundError:
            pass
        self.cfg = {}

    # -------------------------------------------------------------- catalog
    def img(self, guid, kind='Primary', w=480):
        return f"{self.cfg['server']}/Items/{guid}/Images/{kind}?maxWidth={w}&quality=85&format=Jpg"

    def card(self, it, ids):
        guid, t = it.get('Id', ''), it.get('Type')
        if not GUID_RE.match(guid):
            return None
        if t == 'Series':
            return {'kind': 'show', 'id': show_id(guid), 'title': it.get('Name', ''), 'url': f'/jf/{guid}',
                    'img': self.img(guid), 'date': str(it.get('ProductionYear') or '') or None}
        if t not in ('Movie', 'Episode', 'Video'):
            return None
        sid = short_id(guid)
        ids[sid] = guid
        title, date = it.get('Name', ''), str(it.get('ProductionYear') or '') or None
        if t == 'Episode':
            s, e = it.get('ParentIndexNumber'), it.get('IndexNumber')
            num = (f'S{s} ' if s is not None else '') + (f'E{e}' if e is not None else '')
            date = (it.get('SeriesName') or '') + (' | ' + num if num else '')
            title = (num + ' | ' if num else '') + title
        img_id = guid if (it.get('ImageTags') or {}).get('Primary') or t != 'Episode' else it.get('SeriesId', guid)
        return {'kind': 'episode', 'id': sid, 'title': title, 'url': f'/jf/{guid}', 'img': self.img(img_id), 'date': date}

    def _ids(self):
        return _load(os.path.join(self.dir, 'ids.json')) or {}

    def _keep(self, ids):
        old = self._ids()
        old.update(ids)
        if len(old) > 20000:
            old = dict(list(old.items())[-20000:])
        _save(os.path.join(self.dir, 'ids.json'), old)

    def explore(self):
        u, ids, out = self.cfg['user'], {}, []
        common = {'Recursive': 'true', 'Fields': 'ProductionYear,ImageTags,SeriesId', 'EnableTotalRecordCount': 'false',
                  'Limit': str(LIMIT)}
        resume = self.req(f'/Users/{u}/Items/Resume', {'MediaTypes': 'Video', 'Limit': '30', 'Fields': 'ImageTags,SeriesId'})
        nxt = self.req('/Shows/NextUp', {'UserId': u, 'Limit': '30', 'Fields': 'ImageTags,SeriesId'})
        for title, items in (('Continue watching', (resume or {}).get('Items')), ('Next up', (nxt or {}).get('Items')),
                             ('Series', self.req(f'/Users/{u}/Items', dict(common, IncludeItemTypes='Series',
                                                                            SortBy='SortName')).get('Items')),
                             ('Films', self.req(f'/Users/{u}/Items', dict(common, IncludeItemTypes='Movie',
                                                                          SortBy='SortName')).get('Items')),
                             ('Recently added', self.req(f'/Users/{u}/Items', dict(common, IncludeItemTypes='Movie,Episode',
                                                                                     SortBy='DateCreated', SortOrder='Descending',
                                                                                     Limit='30')).get('Items'))):
            cards = [c for c in (self.card(it, ids) for it in (items or [])) if c]
            if cards:
                out.append({'section': title, 'items': cards})
        self._keep(ids)
        return out

    def show(self, path):
        m = PATH_RE.match(path)
        if not m:
            raise ValueError('not a Jellyfin series')
        guid, u, ids = m.group(1), self.cfg['user'], {}
        series = self.req(f'/Users/{u}/Items/{guid}')
        eps = self.req(f'/Shows/{guid}/Episodes', {'UserId': u, 'Fields': 'ImageTags,SeriesId'}).get('Items') or []
        cards = [c for c in (self.card(it, ids) for it in eps) if c]
        self._keep(ids)
        return {'title': series.get('Name', ''), 'episodes': cards}

    def search(self, q):
        u, ids = self.cfg['user'], {}
        items = self.req(f'/Users/{u}/Items', {'SearchTerm': q, 'Recursive': 'true', 'Limit': '40',
                                                'IncludeItemTypes': 'Movie,Series,Episode',
                                                'Fields': 'ProductionYear,ImageTags,SeriesId'}).get('Items') or []
        cards = [c for c in (self.card(it, ids) for it in items) if c]
        self._keep(ids)
        return {'shows': [c for c in cards if c['kind'] == 'show'], 'episodes': [c for c in cards if c['kind'] == 'episode']}

    # -------------------------------------------------------------- one film
    def guid_of(self, sid):
        g = self._ids().get(sid)
        if g:
            return g
        items = self.req(f"/Users/{self.cfg['user']}/Items", {'Recursive': 'true', 'IncludeItemTypes': 'Movie,Episode,Video',
                                                             'EnableTotalRecordCount': 'false'}).get('Items') or []
        ids = {short_id(it['Id']): it['Id'] for it in items if GUID_RE.match(it.get('Id', ''))}
        self._keep(ids)
        return ids.get(sid)

    def lookup(self, sid, height):
        """-> the fetcher's info {id, hls, title, channel, thumb, expires, at, jf: {audio, sub}}"""
        guid = self.guid_of(sid)
        if not guid:
            raise LookupError('unavailable: this film is no longer on the Jellyfin server')
        it = self.req(f"/Users/{self.cfg['user']}/Items/{guid}", {'Fields': 'MediaStreams'})
        streams = it.get('MediaStreams') or []
        sub = pick_sub(streams)   # Romanian, else English
        audio_idx = next((s.get('Index') for s in streams if s.get('Type') == 'Audio' and s.get('IsDefault')), None)
        h = min((x for x in BITRATE if x >= min(height or 720, 720)), default=720)
        play = secrets.token_hex(8)
        q = {'MediaSourceId': guid, 'DeviceId': self.cfg['device'], 'PlaySessionId': play,
             # (the video's own sound is not played - the sound is the aac below: as little of it as Jellyfin makes)
             'VideoCodec': 'h264', 'AudioCodec': 'aac', 'AudioChannels': '1', 'AudioBitrate': '32000',
             'VideoBitrate': str(BITRATE[h]), 'MaxHeight': str(h), 'MaxWidth': str(h * 16 // 9),
             'SegmentContainer': 'ts', 'BreakOnNonKeyFrames': 'false'}
        if audio_idx is not None:
            q['AudioStreamIndex'] = str(audio_idx)
        if sub is not None:
            q.update(SubtitleMethod='Encode', SubtitleStreamIndex=str(sub))
        s = self.cfg['server']
        aq = {'MediaSourceId': guid, 'DeviceId': self.cfg['device'], 'PlaySessionId': play + 'a', 'AudioCodec': 'aac',
              'AudioChannels': '2', 'AudioBitrate': '96000', 'Container': 'aac'}
        if audio_idx is not None:
            aq['AudioStreamIndex'] = str(audio_idx)
        if it.get('Type') == 'Episode':
            num = f"S{it.get('ParentIndexNumber', '?')} E{it.get('IndexNumber', '?')}"
            title, channel = f"{num} | {it.get('Name', '')}", it.get('SeriesName', '')
        else:
            title, channel = it.get('Name', ''), str(it.get('ProductionYear') or 'Jellyfin')
        img = guid if (it.get('ImageTags') or {}).get('Primary') else it.get('SeriesId', guid)
        return {'id': sid, 'hls': f'{s}/Videos/{guid}/master.m3u8?' + urllib.parse.urlencode(q),
                'title': title, 'channel': channel, 'thumb': self.img(img), 'expires': int(time.time()) + 30 * 86400,
                'at': int(time.time()), 'jf': {'audio': f'{s}/Audio/{guid}/stream.aac?' + urllib.parse.urlencode(aq),
                                               'sub': sub is not None}}


def adts_complete(buf):
    """the length of buf's leading whole ADTS frames (the rest waits for more bytes)"""
    i = 0
    while i + 7 <= len(buf):
        if buf[i] != 0xFF or (buf[i + 1] & 0xF6) != 0xF0:
            i += 1
            continue
        ln = ((buf[i + 3] & 3) << 11) | (buf[i + 4] << 3) | (buf[i + 5] >> 5)
        if ln < 7:
            i += 1
            continue
        if i + ln > len(buf):
            break
        i += ln
    return i
