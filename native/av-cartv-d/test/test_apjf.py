# SPDX-License-Identifier: GPL-3.0-or-later
"""apfetch.py jf / catalog acasa / fetch against a local fake Jellyfin server.

    python3 -I test/test_apjf.py      (the whole fetch needs ffmpeg on PATH; the rest runs without)

Covers: login (only the token kept, never the password; a wrong password), the catalog (sections, short ids, a series'
episodes, posters), the lookup (Romanian subtitles burnt in, no token in the address), adts_complete, a whole fetch
(video.h264 + index.bin from the HLS, audio.m4a from the AAC download, the same length) and a lost token (401).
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
import urllib.parse

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HERE)
import apjf as J   # noqa: E402

APF = os.path.join(HERE, 'apfetch.py')
SERIES, EP1, EP2, MOVIE = 'a' * 32, 'b' * 32, 'c' * 32, 'd' * 32
TOKEN, PASSWORD = 'tok123secret', 'parola-buna'
SECS, SEG = 12, 3
FAILS = []


def check(cond, what):
    print(('ok   ' if cond else 'FAIL ') + what, flush=True)
    if not cond:
        FAILS.append(what)


class State:
    token_ok = True
    seen = []          # (path, query, authorization)
    root = None


def item(guid, typ, name, **kw):
    d = {'Id': guid, 'Type': typ, 'Name': name, 'ImageTags': {'Primary': 'x'}}
    d.update(kw)
    return d


ITEMS = {
    SERIES: item(SERIES, 'Series', 'Trinity', ProductionYear=2026),
    EP1: item(EP1, 'Episode', 'The Boat', SeriesName='Trinity', SeriesId=SERIES, ParentIndexNumber=1, IndexNumber=1,
              MediaStreams=[{'Index': 0, 'Type': 'Video'}, {'Index': 1, 'Type': 'Audio', 'IsDefault': True},
                            {'Index': 2, 'Type': 'Subtitle', 'Language': 'eng'}, {'Index': 7, 'Type': 'Subtitle', 'Language': 'ron'}]),
    EP2: item(EP2, 'Episode', 'Follow', SeriesName='Trinity', SeriesId=SERIES, ParentIndexNumber=1, IndexNumber=2, ImageTags={}),
    MOVIE: item(MOVIE, 'Movie', 'Un film', ProductionYear=1999,
                MediaStreams=[{'Index': 0, 'Type': 'Video'}, {'Index': 1, 'Type': 'Audio'}]),
}


def handler():
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def authed(self):
            a = self.headers.get('Authorization') or ''
            State.seen.append((self.path.split('?')[0], self.path.partition('?')[2], a))
            return State.token_ok and f'Token="{TOKEN}"' in a

        def do_POST(self):
            n = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(n) or b'{}')
            State.seen.append((self.path, '', self.headers.get('Authorization') or ''))
            if self.path == '/Users/AuthenticateByName':
                if body.get('Username') == 'masina' and body.get('Pw') == PASSWORD:
                    return self.send(200, json.dumps({'AccessToken': TOKEN, 'User': {'Id': 'u' * 32, 'Name': 'masina'}}).encode(), 'application/json')
                return self.send(401, b'', 'text/plain')
            self.send(404, b'', 'text/plain')

        def do_GET(self):
            path, _, q = self.path.partition('?')
            if not self.authed():
                return self.send(401, b'', 'text/plain')
            js = lambda o: self.send(200, json.dumps(o).encode(), 'application/json')   # noqa: E731
            if path == f"/Users/{'u' * 32}":
                return js({'Id': 'u' * 32})
            if path.endswith('/Items/Resume'):
                return js({'Items': [ITEMS[EP1]]})
            if path == '/Shows/NextUp':
                return js({'Items': [ITEMS[EP2]]})
            if path == f"/Users/{'u' * 32}/Items":
                qs = dict(urllib.parse.parse_qsl(q))
                types = qs.get('IncludeItemTypes', '').split(',')
                return js({'Items': [i for i in ITEMS.values() if i['Type'] in types]})
            if path.startswith(f"/Users/{'u' * 32}/Items/"):
                return js(ITEMS[path.rsplit('/', 1)[1]])
            if path == f'/Shows/{SERIES}/Episodes':
                return js({'Items': [ITEMS[EP1], ITEMS[EP2]]})
            if path.startswith('/Videos/') and State.root:
                name = path.rsplit('/', 1)[1]
                f = os.path.join(State.root, name)
                if name == 'main.m3u8' or path.endswith('/master.m3u8'):
                    f = os.path.join(State.root, 'main.m3u8' if name == 'main.m3u8' else 'master.m3u8')
                elif path.startswith('/Videos/') and '/hls1/main/' in path:
                    f = os.path.join(State.root, name)
                with open(f, 'rb') as fh:
                    return self.send(200, fh.read(), 'application/octet-stream')
            if path.startswith('/Audio/') and State.root:
                with open(os.path.join(State.root, 'audio.aac'), 'rb') as fh:
                    return self.send(200, fh.read(), 'audio/aac')
            self.send(404, b'', 'text/plain')

        def send(self, code, body, ctype):
            self.send_response(code)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
    return H


def run(args, cache, stdin=None):
    cookies = os.path.join(os.path.dirname(cache), 'ap', 'cookies.txt')   # as the daemon: the state goes to cache/ap/jf
    p = subprocess.run([sys.executable, '-I', APF] + args + ['--cache-dir', cache, '--cookies', cookies, '--lease', 'none'],
                       input=stdin, capture_output=True, text=True, timeout=180)
    evs = []
    for line in p.stdout.splitlines():
        try:
            evs.append(json.loads(line))
        except ValueError:
            pass
    return p.returncode, evs, p.stderr


def make_media(root):
    """master.m3u8 -> main.m3u8 -> hls1/main/N.ts (H.264 + AAC, as Jellyfin's), audio.aac (ADTS), SECS s each"""
    src = os.path.join(root, 'src.mp4')
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', f'testsrc=size=320x240:rate=25:duration={SECS}',
                    '-f', 'lavfi', '-i', f'sine=frequency=440:sample_rate=48000:duration={SECS}',
                    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '75', '-keyint_min', '75', '-sc_threshold', '0',
                    '-c:a', 'aac', '-ac', '2', src], check=True)
    subprocess.run(['ffmpeg', '-v', 'error', '-i', src, '-c', 'copy', '-f', 'hls', '-hls_time', str(SEG),
                    '-hls_list_size', '0', '-hls_playlist_type', 'vod', '-hls_segment_filename',
                    os.path.join(root, '%d.ts'), os.path.join(root, 'plain.m3u8')], check=True)
    with open(os.path.join(root, 'plain.m3u8')) as f:
        lines = [('hls1/main/' + l.strip() + '?runtimeTicks=0') if l.strip().endswith('.ts') else l.rstrip('\n') for l in f]
    with open(os.path.join(root, 'main.m3u8'), 'w') as f:
        f.write('\n'.join(lines) + '\n')
    with open(os.path.join(root, 'master.m3u8'), 'w') as f:
        f.write('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240,CODECS="avc1.64000d,mp4a.40.2"\n'
                'main.m3u8?MediaSourceId=x\n')
    subprocess.run(['ffmpeg', '-v', 'error', '-i', src, '-vn', '-c:a', 'copy', '-f', 'adts',
                    os.path.join(root, 'audio.aac')], check=True)


def main():
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler())
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    server = f'http://127.0.0.1:{srv.server_port}'
    tmp = tempfile.mkdtemp(prefix='apjf-')
    cache = os.path.join(tmp, 'cache', 'ytdlp')
    os.makedirs(cache)
    os.makedirs(os.path.join(tmp, 'cache', 'ap'))
    jfd = os.path.join(tmp, 'cache', 'ap', 'jf')   # the fetch uid's folder (cache/ap), never the root-owned cache
    try:
        # login
        code, evs, _ = run(['jf', 'login'], cache, json.dumps({'server': server, 'user': 'masina', 'password': 'gresit'}) + '\n')
        check(code != 0 and evs and evs[-1].get('msg', '').startswith('jf login: wrong user'), 'a wrong password: refused')
        code, evs, _ = run(['jf', 'login'], cache, json.dumps({'server': server + '/', 'user': 'masina', 'password': PASSWORD}) + '\n')
        check(code == 0 and evs[-1] == {'ev': 'jf', 'signed_in': True, 'server': server}, 'login: signed in ' + str(evs[-1:]))
        with open(os.path.join(jfd, 'server.json')) as f:
            raw = f.read()
        cfg = json.loads(raw)
        check(cfg['token'] == TOKEN and PASSWORD not in raw and cfg['server'] == server, 'only the token kept, never the password')
        if os.name == 'posix':
            check(os.stat(os.path.join(jfd, 'server.json')).st_mode & 0o777 == 0o600, 'server.json 0600')
        code, evs, _ = run(['jf', 'session'], cache)
        check(evs[-1].get('signed_in') is True, 'session: signed in')

        # catalog
        code, evs, err = run(['catalog', 'explore', 'acasa'], cache)
        secs = {s['section']: s['items'] for s in evs[-1]['data']} if code == 0 else {}
        check(list(secs) == ['Continua', 'Urmatorul episod', 'Seriale', 'Filme', 'Adaugate recent'], 'sections ' + str(list(secs)) + err[-300:])
        ep1 = secs.get('Continua', [{}])[0]
        check(ep1.get('id') == J.short_id(EP1) and len(ep1['id']) == 11 and ep1['url'] == f'/jf/{EP1}'
              and ep1['title'] == 'S1 E1 | The Boat' and ep1['date'] == 'Trinity | S1 E1', 'an episode card ' + str(ep1))
        show = secs.get('Seriale', [{}])[0]
        check(show.get('kind') == 'show' and show['id'].isdigit() and len(show['id']) == 9 and show['url'] == f'/jf/{SERIES}', 'a series card')
        ep2 = secs.get('Urmatorul episod', [{}])[0]
        check(ep2.get('img', '').endswith(f'/Items/{SERIES}/Images/Primary?maxWidth=480&quality=85&format=Jpg'),
              'an episode without a picture: the series poster')
        code, evs, _ = run(['catalog', 'show', f'/jf/{SERIES}'], cache)
        d = evs[-1]['data'] if code == 0 else {}
        check(d.get('title') == 'Trinity' and [e['id'] for e in d.get('episodes', [])] == [J.short_id(EP1), J.short_id(EP2)],
              'a series: its episodes in order')
        with open(os.path.join(jfd, 'ids.json')) as f:
            ids = json.load(f)
        check(ids.get(J.short_id(EP1)) == EP1 and ids.get(J.short_id(MOVIE)) == MOVIE, 'ids.json maps the short ids')
        check(all(TOKEN not in q for _, q, _ in State.seen) and all(f'Token="{TOKEN}"' in a for p, _, a in State.seen
              if p.startswith('/Users/u') or p.startswith('/Shows')), 'the token in a header, never in an address')

        # lookup
        info_path = os.path.join(tmp, 'info.json')
        code, evs, _ = run(['extract', J.short_id(EP1), info_path], cache)
        with open(info_path) as f:
            info = json.load(f)
        q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(info['hls']).query))
        check(q.get('SubtitleStreamIndex') == '7' and q.get('SubtitleMethod') == 'Encode' and q.get('VideoCodec') == 'h264'
              and q.get('MaxHeight') == '720', 'lookup: the Romanian subtitles burnt in, 720p H.264')
        check(TOKEN not in json.dumps(info) and info['title'] == 'S1 E1 | The Boat' and info['channel'] == 'Trinity',
              'stream-info: no token, the title and the series')
        os.remove(os.path.join(jfd, 'ids.json'))
        code, evs, _ = run(['extract', J.short_id(MOVIE), info_path], cache)
        with open(info_path) as f:
            info = json.load(f)
        check(code == 0 and 'SubtitleStreamIndex' not in info['hls'] and info['channel'] == '1999',
              'a film found without ids.json, no subtitles when none in Romanian')

        # adts_complete
        fr = bytes([0xFF, 0xF1, 0x50, 0x80, 0x01, 0x1F, 0xFC]) + b'\0' * 1   # one 8-byte frame
        fr = fr[:3] + bytes([0x80, (8 >> 3) & 0xFF, ((8 & 7) << 5) | 0x1F, 0xFC]) + b'\0'
        check(J.adts_complete(fr * 3) == 24 and J.adts_complete(fr * 3 + fr[:5]) == 24, 'adts_complete: whole frames only')

        # the sound's head: past where a resume starts (the car plays the head from there, never waits with it)
        sys.path.insert(0, HERE)
        import apfetch as AF
        sys.path.pop(0)
        S = lambda i, lang, **kw: dict(Type='Subtitle', Index=i, Language=lang, **kw)
        check(J.pick_sub([S(2, 'eng'), S(3, 'rum'), S(4, 'fre')]) == 3, 'subtitle: Romanian first')
        check(J.pick_sub([S(2, 'eng', Title='SDH'), S(3, 'eng'), S(4, 'ger')]) == 3, 'subtitle: no Romanian -> English, the plain one before SDH')
        check(J.pick_sub([S(2, 'eng', IsForced=True), S(3, 'eng', IsHearingImpaired=True)]) == 3, 'subtitle: a forced one last')
        check(J.pick_sub([S(2, 'ger'), dict(Type='Audio', Index=1, Language='rum')]) is None, 'subtitle: none in Romanian or English -> none')
        check(AF.jf_head_due(61000, 2096000, 1.0) and not AF.jf_head_due(59000, 2096000, 1.0), 'head: 60 s from 0')
        check(not AF.jf_head_due(870000, 2096000, 10.0, 819000) and AF.jf_head_due(880000, 2096000, 10.0, 819000),
              'head: a resume at 819 s needs 879 s of sound')
        check(not AF.jf_head_due(2092000, 2096000, 20.0, 2090000), 'head: none 5 s from the end (audio.m4a then)')
        check(not AF.jf_head_due(100000, 2096000, 100.0), 'head: 1.5x the rest at a slow rate')

        # a whole fetch
        if not shutil.which('ffmpeg'):
            print('skip: the whole fetch (no ffmpeg)')
        else:
            media = os.path.join(tmp, 'media')
            os.makedirs(media)
            make_media(media)
            State.root = media
            out = os.path.join(tmp, 'v')
            os.makedirs(out)
            code, evs, err = run(['fetch', J.short_id(EP1), out], cache)
            names = [e['ev'] for e in evs]
            check(code == 0 and 'audio_ready' in names and names[-1] == 'done', 'fetch: done ' + err[-400:])
            with open(os.path.join(out, 'index.bin'), 'rb') as f:
                hdr = struct.unpack('<4sHHHHHxxI4s8x', f.read(32))
            check(hdr[0] == b'MGYI' and hdr[1:3] == (1, 320) and hdr[6] == SECS * 25, 'index.bin: every frame ' + str(hdr))
            p = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0',
                                os.path.join(out, 'audio.m4a')], capture_output=True, text=True)
            dur = float(p.stdout.strip() or 0)
            check(abs(dur - SECS) < 0.2, f'audio.m4a: {dur} s, as the video')
            with open(os.path.join(out, 'stream-info.json')) as f:
                check(TOKEN not in f.read(), 'stream-info.json: no token')

        # the token lost (the user removed the device on the server)
        State.token_ok = False
        code, evs, _ = run(['catalog', 'explore', 'acasa'], cache)
        check(code != 0 and evs[-1].get('msg', '').startswith('jellyfin: signed out'), 'a lost token: jellyfin: signed out')
        code, evs, _ = run(['jf', 'session'], cache)
        check(evs[-1].get('signed_in') is False and not os.path.exists(os.path.join(jfd, 'server.json')),
              'session: signed out, the token forgotten')
        code, evs, _ = run(['catalog', 'explore', 'acasa'], cache)
        check(code != 0 and evs[-1].get('msg', '').startswith('jellyfin: not signed in'), 'no server: jellyfin: not signed in')
    finally:
        srv.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)
    print('all passed' if not FAILS else f'{len(FAILS)} failed')
    return 1 if FAILS else 0


if __name__ == '__main__':
    sys.exit(main())
