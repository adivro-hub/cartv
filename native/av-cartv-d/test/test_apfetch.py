# SPDX-License-Identifier: GPL-3.0-or-later
"""apfetch.py against a local fake AntenaPlay: the episode page and an nginx-vod style HLS made with ffmpeg.

    python3 -I test/test_apfetch.py      (Linux: hole punching; ffmpeg on PATH)

Covers: the lookup (stream address, title, show), signed out, a whole fetch (ytfetch.validate, audio length, tags),
the window (--stream: the lead over "pos", trim events, the RAM folder), a restream (--start-ms --video-only --info:
the same frames at the same ms as the whole fetch) and an expired address (403 -> a new lookup).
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
import ytfetch as Y   # noqa: E402

APF = os.path.join(HERE, 'apfetch.py')
VID = 'AbCdEfGhIjK'
SECS, SEG = 30, 2
FAILS = []


def check(cond, what):
    print(('ok   ' if cond else 'FAIL ') + what, flush=True)
    if not cond:
        FAILS.append(what)


def make_hls(root):
    """ep.mp4/{index-v1-a1,index-v1,index-a1}.m3u8 + seg-N-{v1-a1,v1,a1}.ts, N from 1, the same cuts in all three"""
    d = os.path.join(root, 'vod', 'ep.mp4')
    os.makedirs(d)
    src = os.path.join(root, 'src.mp4')
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', f'testsrc=size=320x240:rate=25:duration={SECS}',
                    '-f', 'lavfi', '-i', f'sine=frequency=440:sample_rate=48000:duration={SECS}',
                    # noise and 2 Mbit/s: ~7.5 MB of video, so the 2 s behind holds well over TRIM_MIN (1 MiB) to punch
                    '-vf', 'noise=alls=40:allf=t+u', '-b:v', '2M', '-maxrate', '2M', '-bufsize', '2M',
                    '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', '25', '-keyint_min', '25',
                    '-sc_threshold', '0', '-bf', '2', '-c:a', 'aac', '-ac', '2', '-b:a', '128k', src], check=True)
    for tag, extra in (('v1-a1', ['-map', '0:v', '-map', '0:a']), ('v1', ['-map', '0:v']), ('a1', ['-map', '0:a'])):
        subprocess.run(['ffmpeg', '-v', 'error', '-i', src] + extra +
                       ['-c', 'copy', '-f', 'hls', '-hls_time', str(SEG), '-hls_list_size', '0', '-start_number', '1',
                        '-hls_playlist_type', 'vod', '-hls_segment_filename', os.path.join(d, f'seg-%d-{tag}.ts'),
                        os.path.join(d, f'index-{tag}.m3u8')], check=True)
    with open(os.path.join(d, 'master.m3u8'), 'w') as f:
        f.write('#EXTM3U\n#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=2200000,RESOLUTION=320x240,'
                'CODECS="avc1.64000d,mp4a.40.2"\nindex-v1-a1.m3u8\n')


class State:
    signed_in = True
    page_hits = 0
    fail_once = set()     # paths answered 403 once
    endtime = 0


def handler(root):
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            path = self.path.split('?', 1)[0]
            if path.startswith('/x/'):
                State.page_hits += 1
                base = f'http://127.0.0.1:{self.server.server_port}'
                body = '<html><title>T - AntenaPLAY</title><h1>S1 E3 | Emisiunea de test</h1>'
                body += '<meta property="og:image" content="https://example.invalid/p.jpg">'
                if State.signed_in:
                    url = f'{base}/vod/ep.mp4/master.m3u8?session=s&endtime={State.endtime}&token=t{State.page_hits}'
                    body += '<a href="/logout">x</a><script>var o={"streamURL":' + json.dumps(url) + '};</script>'
                return self.send(200, body.encode(), 'text/html')
            if path in State.fail_once:
                State.fail_once.discard(path)
                return self.send(403, b'expired', 'text/plain')
            f = os.path.join(root, path.lstrip('/'))
            if os.path.isfile(f):
                with open(f, 'rb') as fh:
                    return self.send(200, fh.read(), 'application/octet-stream')
            self.send(404, b'no', 'text/plain')

        def send(self, code, body, ctype):
            self.send_response(code)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
    return H


def run(args, env, feed=None, timeout=120):
    """apfetch as the daemon runs it (stdin closed at the end); feed(events, stdin) after each event line"""
    p = subprocess.Popen([sys.executable, '-I', APF] + args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, text=True, env=env, bufsize=1)
    evs = []
    t0 = time.time()
    for line in p.stdout:
        evs.append(json.loads(line))
        if feed:
            feed(evs, p.stdin)
        if time.time() - t0 > timeout:
            p.kill()
            break
    try:
        p.stdin.close()
    except OSError:
        pass
    err = p.stderr.read()
    p.wait()
    return p.returncode, evs, err


def recs(d):
    with open(os.path.join(d, 'index.bin'), 'rb') as f:
        b = f.read()
    n = struct.unpack_from('<I', b, 16)[0]
    return [struct.unpack_from('<IQIB', b, 32 + 17 * i) for i in range(n)]


def main():
    if not shutil.which('ffmpeg'):
        print('skip: no ffmpeg')
        return 0
    tmp = tempfile.mkdtemp(prefix='apfetch-')
    root = os.path.join(tmp, 'www')
    make_hls(root)
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler(root))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    env = dict(os.environ, AP_BASE=f'http://127.0.0.1:{srv.server_port}')
    State.endtime = int(time.time()) + 7200
    cache = os.path.join(tmp, 'cache')
    os.makedirs(cache)

    # 1. a whole fetch
    d1 = os.path.join(tmp, 'whole')
    os.makedirs(d1)
    code, evs, err = run(['fetch', '--cache-dir', cache, '--', VID, d1], env)
    names = [e['ev'] for e in evs]
    check(code == 0 and names[-1] == 'done', f'whole: exit 0 and done ({code}, {names[-3:]}, {err[-300:]})')
    meta = next((e for e in evs if e['ev'] == 'meta'), {})
    check(meta.get('title') == 'S1 E3 | Emisiunea de test' and abs(meta.get('duration_s', 0) - SECS) <= 1,
          f'whole: meta title and duration ({meta})')
    with open(os.path.join(d1, 'meta.json')) as f:
        check(json.load(f).get('channel') == 'Emisiunea de test', 'whole: meta.json channel = the show')
    try:
        n = Y.validate(os.path.join(d1, 'index.bin'), os.path.join(d1, 'video.h264'))
        check(n == SECS * 25, f'whole: index valid, {n} frames')
    except AssertionError as e:
        check(False, f'whole: index valid ({e})')
    ready = next((e for e in evs if e['ev'] == 'audio_ready'), None)
    check(ready is not None and os.path.isfile(os.path.join(d1, 'audio.m4a')), 'whole: audio_ready and audio.m4a')
    out = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0',
                          os.path.join(d1, 'audio.m4a')], capture_output=True, text=True).stdout.strip()
    check(out and abs(float(out) - SECS) < 0.2, f'whole: audio.m4a lasts {out} s')
    with open(os.path.join(d1, 'audio.m4a'), 'rb') as f:
        check(b'\xa9nam' in f.read(), 'whole: audio.m4a has the title tag')
    check(not os.path.exists(os.path.join(d1, 'audio.head.m4a')) and not os.path.exists(os.path.join(d1, 'audio.raw')),
          'whole: no head or raw file left')
    with open(os.path.join(d1, 'stream-info.json')) as f:
        info = json.load(f)
    check(info.get('id') == VID and info.get('hls', '').endswith(f'token=t{State.page_hits}'), 'whole: stream-info.json')
    check(oct(os.stat(os.path.join(d1, 'stream-info.json')).st_mode & 0o777) == '0o600', 'whole: stream-info.json is 0600')

    # 2. the window: a player that starts at 6 s of video and plays at 4x
    d2, ram = os.path.join(tmp, 'win'), os.path.join(tmp, 'ram')
    os.makedirs(d2)
    os.makedirs(ram)
    st = {'t0': None, 'pos': 0, 'lead': 0, 'last': 0}

    # pos keeps coming between events too (the fetcher waits for room): a thread writes it
    p = subprocess.Popen([sys.executable, '-I', APF, 'fetch', '--cache-dir', cache, '--stream', '6000,2000',
                          '--video-dir', ram, '--budget', str(256 << 20), '--', VID, d2],
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, bufsize=1)
    stop = threading.Event()

    def feeder():
        while not stop.is_set():
            if st['t0'] is not None:
                st['pos'] = int((time.time() - st['t0']) * 4000)
                try:
                    p.stdin.write(f"pos {st['pos']}\n")
                    p.stdin.flush()
                except OSError:
                    return
            time.sleep(0.2)
    threading.Thread(target=feeder, daemon=True).start()
    evs = []
    for line in p.stdout:
        e = json.loads(line)
        evs.append(e)
        if e['ev'] == 'video':
            if st['t0'] is None and e['ms'] >= 6000:
                st['t0'] = time.time()
            if st['t0'] is not None:
                st['lead'] = max(st['lead'], e['ms'] - st['pos'])
    stop.set()
    err = p.stderr.read()
    p.wait()
    names = [e['ev'] for e in evs]
    sev = next((e for e in evs if e['ev'] == 'stream'), {})
    check(p.returncode == 0 and names[-1] == 'done', f'window: exit 0 and done ({p.returncode}, {err[-300:]})')
    check(sev.get('dir') == ram and sev.get('stored') == 'ram' and sev.get('codec') == 'h264' and sev.get('ahead_ms') == 6000,
          f'window: stream event in RAM ({sev})')
    check(st['lead'] <= 6000 + SEG * 1000 + 600, f"window: at most ahead + a segment fetched past pos ({st['lead']} ms)")
    check(names.count('trim') >= 1, f"window: trim events ({names.count('trim')})")
    vf = os.path.join(ram, 'video.h264')
    check(os.path.isfile(vf) and os.stat(vf).st_blocks * 512 < os.path.getsize(vf), 'window: video.h264 has holes')
    check(os.path.isfile(os.path.join(d2, 'audio.m4a')), 'window: the whole audio in <dir>')

    # 3. a restream from 20 s, video only, from the first fetch's lookup
    d3, ram3 = os.path.join(tmp, 'again'), os.path.join(tmp, 'ram3')
    os.makedirs(d3)
    os.makedirs(ram3)
    shutil.copy(os.path.join(d1, 'stream-info.json'), os.path.join(d3, 'stream-info.json'))
    hits = State.page_hits
    code, evs, err = run(['fetch', '--cache-dir', cache, '--info', os.path.join(d3, 'stream-info.json'),
                          '--stream', '120000,45000', '--video-dir', ram3, '--start-ms', '21000', '--video-only',
                          '--', VID, d3], env)
    check(code == 0 and State.page_hits == hits, f'restream: exit 0, no new lookup ({code}, {err[-300:]})')
    sev = next((e for e in evs if e['ev'] == 'stream'), {})
    check(sev.get('from_ms') == 20000 and sev.get('fragment') == 10, f'restream: from the segment holding 21 s ({sev})')
    a, b = recs(d1), recs(ram3)
    byms = {r[0]: (r[2], r[3]) for r in a}
    check(b and b[0][0] == 20000 and b[0][3] == 1, f'restream: index starts at 20000 ms on a keyframe ({b[:1]})')
    check(all(byms.get(r[0]) == (r[2], r[3]) for r in b), 'restream: every frame at the same ms, size and type as the whole fetch')
    check(not os.path.exists(os.path.join(d3, 'audio.m4a')), 'restream: no audio fetched')

    # 4. an expired address: a segment answers 403 once -> a new lookup, the fetch goes on
    d4 = os.path.join(tmp, 'expired')
    os.makedirs(d4)
    State.fail_once = {'/vod/ep.mp4/seg-5-v1.ts'}
    hits = State.page_hits
    code, evs, err = run(['fetch', '--cache-dir', cache, '--', VID, d4], env)
    check(code == 0 and State.page_hits == hits + 2, f'expired: done after a new lookup ({code}, hits {State.page_hits - hits}, {err[-300:]})')

    # 5. signed out: the page has no address and no logout link
    State.signed_in = False
    d5 = os.path.join(tmp, 'out')
    os.makedirs(d5)
    code, evs, err = run(['fetch', '--cache-dir', cache, '--', VID, d5], env)
    msg = evs[-1].get('msg', '') if evs else ''
    check(code == 1 and evs and evs[-1]['ev'] == 'error' and msg.startswith('signed out'), f'signed out: error ({msg})')
    State.signed_in = True

    # 6. extract: the lookup only
    f6 = os.path.join(cache, 'info', VID + '.json')
    code, evs, err = run(['extract', '--cache-dir', cache, '--', VID, f6], env)
    check(code == 0 and os.path.isfile(f6), f'extract: info file ({code}, {err[-200:]})')

    srv.shutdown()
    shutil.rmtree(tmp, ignore_errors=True)
    print(f'{len(FAILS)} failed' if FAILS else 'all ok')
    return 1 if FAILS else 0


if __name__ == '__main__':
    sys.exit(main())
