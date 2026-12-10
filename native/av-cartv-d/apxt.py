# SPDX-License-Identifier: GPL-3.0-or-later
"""apxt.py - an Xtream Codes IPTV account as a CarTV source, used by apfetch.py.

The user's own provider account (server, user name, password), typed on the phone page. Only the live channels for
now: the provider's categories are the page's tiles ("/xt/<category id>"), a category's channels its show page, each
played as a live HLS channel (<server>/live/<user>/<password>/<stream id>.m3u8) through tvfetch.py like any source.

State: <the --cookies file's folder>/xt/server.json {server, user, password} (cache/ap/xt on the car: the fetch uid's
own folder, 0700; the file 0600). The provider's API wants the password in every request (player_api.php), so it is
kept, never printed or logged: a channel's address carries it only to the daemon (the card's "stream"), which keeps
it in its own state (root's, 0600).

Ids: a category tile "s8" + 8 digits; a channel "x-" + its stream id (the daemon's channel id, CH_RE).
"""
import hashlib
import json
import os
import re
import urllib.parse

SERVER_RE = re.compile(r'^https?://[A-Za-z0-9.\-]{1,200}(?::\d{1,5})?$')
PATH_RE = re.compile(r'^/xt/(\d{1,12})$')
EXPLORE = 'xtream'
CHANNELS_MAX = 2000     # channels in one category's page
CATEGORIES_MAX = 400


class SignedOut(Exception):
    pass


def state_dir(cache_dir, cookies=None):
    return os.path.join(os.path.dirname(os.path.abspath(cookies or cache_dir)), 'xt')


def _save(path, obj):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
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


def normalize(server):
    # (typed on the iDrive: the keyboard may capitalize the first letter or put a space after a dot)
    s = re.sub(r'\s+', '', str(server or '')).rstrip('/')
    m = re.match(r'^(https?)://', s, re.I)
    s = (m.group(1).lower() + '://' + s[m.end():]) if m else 'http://' + s
    s = re.sub(r'^(https?://)([^/:]+)', lambda x: x.group(1) + x.group(2).lower(), s)
    if not SERVER_RE.match(s):
        raise ValueError('xtream: the server address is not valid')
    return s


def cat_id(cid):
    return '8' + str(int(hashlib.sha1(str(cid).encode()).hexdigest()[:12], 16) % 10 ** 8).zfill(8)


class Account:
    """the signed-in Xtream account: api(action, **params) -> JSON"""

    def __init__(self, get, cache_dir, cookies=None):
        self.get, self.dir = get, state_dir(cache_dir, cookies)
        self.cfg = _load(os.path.join(self.dir, 'server.json')) or {}

    @property
    def signed_in(self):
        return bool(self.cfg.get('server') and self.cfg.get('user') and self.cfg.get('password'))

    def api(self, action=None, cfg=None, **params):
        c = cfg or self.cfg
        q = {'username': c['user'], 'password': c['password']}
        if action:
            q['action'] = action
        q.update({k: str(v) for k, v in params.items()})
        try:
            _, raw = self.get(c['server'] + '/player_api.php?' + urllib.parse.urlencode(q), {'Accept': 'application/json'})
        except OSError as e:   # apfetch's HTTPStatus (an OSError with .code)
            if getattr(e, 'code', None) in (401, 403):
                raise SignedOut('xtream: signed out, sign in again from the phone remote') from None
            raise
        try:
            return json.loads(raw.decode('utf-8', 'replace')) if raw else None
        except ValueError:
            raise ValueError('xtream: the server did not answer as an Xtream server') from None

    # -------------------------------------------------------------- login
    def login(self, server, user, password):
        cfg = {'server': normalize(server), 'user': str(user).strip(), 'password': str(password)}
        if not cfg['user'] or not cfg['password']:
            raise ValueError('xtream: user and password needed')
        info = self.api(cfg=cfg)
        ui = (info or {}).get('user_info') if isinstance(info, dict) else None
        if not isinstance(ui, dict) or str(ui.get('auth')) != '1':
            raise SignedOut('xtream: wrong user or password')
        if str(ui.get('status') or 'Active').lower() not in ('active', ''):
            raise SignedOut('xtream: the account is ' + str(ui.get('status'))[:40])
        self.cfg = cfg
        _save(os.path.join(self.dir, 'server.json'), cfg)

    def check(self):
        """the account still accepted (player_api.php answers 200 with auth 0 to a changed password): SignedOut if not"""
        info = self.api()
        ui = (info or {}).get('user_info') if isinstance(info, dict) else None
        if not isinstance(ui, dict) or str(ui.get('auth')) != '1':
            raise SignedOut('xtream: signed out, sign in again from the phone remote')

    def sign_out(self):
        self.cfg = {}
        try:
            os.remove(os.path.join(self.dir, 'server.json'))
        except OSError:
            pass

    # -------------------------------------------------------------- catalog
    def live_url(self, sid):
        c = self.cfg
        return f"{c['server']}/live/{urllib.parse.quote(c['user'], safe='')}/{urllib.parse.quote(c['password'], safe='')}/{sid}.m3u8"

    def explore(self):
        cats = self.api('get_live_categories')
        items = []
        for c in (cats if isinstance(cats, list) else [])[:CATEGORIES_MAX]:
            cid = str((c or {}).get('category_id', ''))
            if not re.match(r'^\d{1,12}$', cid):
                continue
            items.append({'kind': 'show', 'id': cat_id(cid), 'title': str(c.get('category_name') or cid)[:120],
                          'url': f'/xt/{cid}', 'img': None, 'date': None})
        return [{'section': 'Categories', 'items': items}] if items else []

    def show(self, path):
        m = PATH_RE.match(path)
        if not m:
            raise ValueError('not an Xtream category')
        cid = m.group(1)
        streams = self.api('get_live_streams', category_id=cid)
        cats = self.api('get_live_categories')
        title = next((str(c.get('category_name') or '') for c in (cats if isinstance(cats, list) else [])
                      if str((c or {}).get('category_id')) == cid), '')
        out = []
        for s in (streams if isinstance(streams, list) else []):
            sid = str((s or {}).get('stream_id', ''))
            if not re.match(r'^\d{1,12}$', sid):
                continue
            out.append({'kind': 'channel', 'id': 'x-' + sid, 'title': str(s.get('name') or sid)[:80], 'url': path,
                        'stream': self.live_url(sid)})
            if len(out) >= CHANNELS_MAX:
                break
        return {'title': title, 'episodes': out}

    def search(self, q):
        """channels whose name has every word of q (any case), across all categories: [card]"""
        words = [w for w in q.lower().split() if w]
        if not words:
            return []
        out = []
        streams = self.api('get_live_streams')
        for s in (streams if isinstance(streams, list) else []):
            name = str((s or {}).get('name') or '')
            sid = str(s.get('stream_id', ''))
            if re.match(r'^\d{1,12}$', sid) and all(w in name.lower() for w in words):
                out.append({'kind': 'channel', 'id': 'x-' + sid, 'title': name[:80], 'url': '/xt/0', 'stream': self.live_url(sid)})
                if len(out) >= 100:
                    break
        return out
