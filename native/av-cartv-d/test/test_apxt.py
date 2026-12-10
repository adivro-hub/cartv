# SPDX-License-Identifier: GPL-3.0-or-later
"""apfetch.py xt / catalog xtream against a local fake Xtream Codes server (player_api.php).

    python3 -I test/test_apxt.py

Login (wrong password refused, the account kept 0600 in cache/ap/xt), the categories as tiles, a category's channels
with their live addresses, search, the account lost, sign out. No network.
"""
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.parse

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APF = os.path.join(HERE, 'apfetch.py')
FAILS = []
USER, PASSWORD = 'car', 'p@ss word'


def check(cond, what):
    print(('ok   ' if cond else 'FAIL ') + what)
    if not cond:
        FAILS.append(what)


class State:
    active = True


CATS = [{'category_id': '1', 'category_name': 'News'}, {'category_id': '2', 'category_name': 'Sport'}, {'category_id': 'x', 'category_name': 'bad'}]
STREAMS = [{'stream_id': 11, 'name': 'News One', 'category_id': '1'}, {'stream_id': 12, 'name': 'News Two', 'category_id': '1'},
           {'stream_id': 21, 'name': 'Sport HD', 'category_id': '2'}, {'stream_id': 'bad', 'name': 'x', 'category_id': '2'}]


def handler():
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            u = urllib.parse.urlparse(self.path)
            q = dict(urllib.parse.parse_qsl(u.query))
            if u.path != '/player_api.php':
                self.send_response(404)
                self.end_headers()
                return
            ok = q.get('username') == USER and q.get('password') == PASSWORD
            act = q.get('action')
            if not act:
                body = {'user_info': {'auth': 1 if ok else 0, 'status': 'Active' if State.active else 'Expired'}}
            elif not ok:
                self.send_response(401)
                self.end_headers()
                return
            elif act == 'get_live_categories':
                body = CATS
            elif act == 'get_live_streams':
                body = [s for s in STREAMS if 'category_id' not in q or s['category_id'] == q['category_id']]
            else:
                body = []
            raw = json.dumps(body).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
    return H


def run(args, cache, stdin=None):
    cookies = os.path.join(os.path.dirname(cache), 'ap', 'cookies.txt')
    p = subprocess.run([sys.executable, '-I', APF] + args + ['--cache-dir', cache, '--cookies', cookies, '--lease', 'none'],
                       input=stdin, capture_output=True, text=True, timeout=60)
    evs = []
    for line in p.stdout.splitlines():
        try:
            evs.append(json.loads(line))
        except ValueError:
            pass
    return p.returncode, evs, p.stderr


def main():
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler())
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    server = f'http://127.0.0.1:{srv.server_port}'
    tmp = tempfile.mkdtemp(prefix='apxt-')
    try:
        cache = os.path.join(tmp, 'cache')
        os.makedirs(os.path.join(tmp, 'ap'))
        os.makedirs(cache)
        xtd = os.path.join(tmp, 'ap', 'xt')

        code, evs, err = run(['catalog', 'explore', 'xtream'], cache)
        check(code != 0 and evs[-1].get('msg', '').startswith('xtream: not signed in'), 'no account: xtream: not signed in')

        code, evs, err = run(['xt', 'login'], cache, json.dumps({'server': server, 'user': USER, 'password': 'nope'}) + '\n')
        check(code != 0 and 'wrong user or password' in evs[-1].get('msg', ''), 'a wrong password refused ' + err[-200:])
        check(not os.path.exists(os.path.join(xtd, 'server.json')), 'nothing kept after a refused login')

        code, evs, err = run(['xt', 'login'], cache, json.dumps({'server': server.replace('http://', '') + '/', 'user': USER, 'password': PASSWORD}) + '\n')
        check(code == 0 and evs[-1] == {'ev': 'xt', 'signed_in': True}, 'login (an address without http://, a slash after) ' + err[-300:])
        f = os.path.join(xtd, 'server.json')
        check(os.path.isfile(f) and json.load(open(f))['server'] == server, 'the account kept in cache/ap/xt, the address made whole')
        if os.name != 'nt':
            check(os.stat(f).st_mode & 0o777 == 0o600, 'server.json 0600')
        check(PASSWORD not in ''.join(json.dumps(e) for e in evs) + err, 'the password never printed')

        code, evs, err = run(['catalog', 'explore', 'xtream'], cache)
        secs = evs[-1].get('data') if evs else None
        tiles = secs[0]['items'] if secs else []
        check(code == 0 and [t['url'] for t in tiles] == ['/xt/1', '/xt/2'] and all(t['kind'] == 'show' and len(t['id']) == 9 and t['id'][0] == '8' for t in tiles),
              'explore: the categories as show tiles (a bad id left out) ' + err[-300:])

        code, evs, err = run(['catalog', 'show', '/xt/1'], cache)
        d = evs[-1].get('data', {}) if evs else {}
        eps = d.get('episodes', [])
        check(code == 0 and d.get('title') == 'News' and [e['id'] for e in eps] == ['x-11', 'x-12'] and all(e['kind'] == 'channel' for e in eps),
              'show: a category\'s channels ' + err[-300:])
        check(eps and eps[0]['stream'] == f'{server}/live/car/p%40ss%20word/11.m3u8', 'a channel\'s live address (user and password quoted)')

        code, evs, err = run(['catalog', 'search', 'sport', '--xtream'], cache)
        check(code == 0 and [e['id'] for e in evs[-1]['data']['episodes']] == ['x-21'], 'search --xtream: by name, every category')

        code, evs, _ = run(['xt', 'session'], cache)
        check(evs[-1] == {'ev': 'xt', 'signed_in': True}, 'session: signed in')

        # the provider changed the password: the next session forgets the account
        globals()['PASSWORD'] = 'changed'
        code, evs, _ = run(['catalog', 'explore', 'xtream'], cache)
        check(code != 0 and evs[-1].get('msg', '').startswith('xtream: signed out'), 'a refused account: xtream: signed out')
        code, evs, _ = run(['xt', 'session'], cache)
        check(evs[-1] == {'ev': 'xt', 'signed_in': False} and not os.path.exists(f), 'session: signed out, the account forgotten')

        # an expired account is refused at login
        State.active = False
        code, evs, _ = run(['xt', 'login'], cache, json.dumps({'server': server, 'user': USER, 'password': 'changed'}) + '\n')
        check(code != 0 and 'account is Expired' in evs[-1].get('msg', ''), 'an expired account: refused, said so')
        State.active = True
        code, evs, _ = run(['xt', 'login'], cache, json.dumps({'server': server, 'user': USER, 'password': 'changed'}) + '\n')
        code, evs, _ = run(['xt', 'sign_out'], cache)
        check(evs[-1] == {'ev': 'xt', 'signed_in': False} and not os.path.exists(f), 'sign_out: the account removed')
    finally:
        srv.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)
    print('all passed' if not FAILS else f'{len(FAILS)} failed')
    return 1 if FAILS else 0


if __name__ == '__main__':
    sys.exit(main())
