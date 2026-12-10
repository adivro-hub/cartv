'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// 0.9.0, a video from the phone, end to end: remote.js's server (real HTTP, as the phone's page calls it) <-> Remote's
// allowlist (onLine) <-> the daemon's upload hooks <-> apimport.py, on files test/make_mp4.py writes. Linux and Windows
// (no setuid, no firewall, no SOME/IP: those are test_ytd.js's).   node test/test_upload.js   (python3 on PATH, or PYTHON)
const D = require('path').join(__dirname, '..');
if (!process.getuid) process.getuid = () => 1000;
const PY = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const fs = require('fs'), path = require('path'), net = require('net'), http = require('http'), cp = require('child_process'), os = require('os'), assert = require('assert');
const { Daemon } = require(path.join(D, 'ytd.js'));
const { Remote } = require(path.join(D, 'remote.js'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uph-'));
const cache = path.join(tmp, 'cache'); fs.mkdirSync(cache);
const good = path.join(tmp, 'Vacanta_la_mare.mov'), hevc = path.join(tmp, 'h.mov');
cp.execFileSync(PY, [path.join(__dirname, 'make_mp4.py'), good, hevc]);
const logs = [];
const d = new Daemon({ cacheDir: cache, logDir: tmp, stateDir: path.join(tmp, 'state'), noSetuid: true, spare: false, freeMb: () => 100000,
    importer: [PY, '-I', path.join(D, 'apimport.py')], log: (m) => logs.push(m) });
d.rc.off = () => {};   // (no real remote in this harness)
const rc = new Remote({ remoteActMs: 0 }, { log: (m) => logs.push('rc ' + m), status: () => ({ state: 'idle', upload: d.uploadStatus() }),
    uploadBegin: (n, s) => d.uploadBegin(n, s), uploadDone: (f) => d.uploadDone(f), uploadAbort: (f) => d.uploadAbort(f), uploadDir: () => d.upDir() });
rc.touch = () => {};
const pipe = process.platform === 'win32' ? '\\\\?\\pipe\\uph-' + process.pid : path.join(tmp, 'remote.sock'), r = { acted: 0 };
net.createServer((c) => { c.setEncoding('utf8'); let b = ''; c.on('data', (x) => { b += x; let i; while ((i = b.indexOf('\n')) >= 0) { const l = b.slice(0, i); b = b.slice(i + 1); rc.onLine(r, c, l); } }); }).listen(pipe);
const port = 18000 + (process.pid % 1000), token = 'ab'.repeat(16);
const child = cp.spawn(process.execPath, [path.join(D, 'remote.js'), 'serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
child.stdout.on('data', (x) => logs.push('child ' + String(x).trim()));
child.stdin.write(JSON.stringify({ token, port, sock: pipe, page: path.join(D, 'remote.html'), strings: path.join(D, 'remote-strings.json'), lang: 'ro', updir: d.upDir() }) + '\n');
const req = (method, p, body, headers) => new Promise((res, rej) => {
    const q = http.request({ host: '127.0.0.1', port, method, path: p, headers: Object.assign({ Authorization: 'Bearer ' + token }, headers || {}) }, (s) => {
        let t = ''; s.setEncoding('utf8'); s.on('data', (x) => { t += x; }); s.on('end', () => { let j = null; try { j = JSON.parse(t); } catch (e) { /* page */ } res({ code: s.statusCode, j, t, h: s.headers }); });
    });
    q.on('error', rej);
    if (body) q.end(body); else q.end();
});
const sleep = (ms) => new Promise((r2) => setTimeout(r2, ms));
async function waitStatus(f) { for (let i = 0; i < 300; i++) { const s = await req('GET', '/api/status'); if (s.j && f(s.j.upload)) return s.j.upload; await sleep(100); } throw new Error('timeout'); }
const ok = [];
const T = async (n, fn) => { try { await fn(); ok.push('ok   ' + n); } catch (e) { ok.push('FAIL ' + n + '\n' + e.stack); } };
(async () => {
    for (let i = 0; i < 50 && !logs.some((l) => /listening on 127/.test(l)); i++) await sleep(100);
    await T('page: the upload form in Romanian, CSP allows the blob video', async () => {
        const p = await req('GET', '/');
        assert.ok(/Trimite videoul/.test(p.t) && /type="file"/.test(p.t), 'form');
        assert.ok(/media-src blob:/.test(p.h['content-security-policy']));
    });
    const send = async (file, name) => {
        const size = fs.statSync(file).size;
        const s = await req('POST', '/api/upload/start', JSON.stringify({ name, size }), { 'Content-Type': 'application/json' });
        assert.strictEqual(s.code, 200, JSON.stringify(s.j));
        const th = await req('PUT', '/api/upload/thumb?f=' + s.j.file, Buffer.alloc(230400, 7), { 'Content-Length': 230400 });
        assert.strictEqual(th.code, 200, 'thumb ' + JSON.stringify(th.j));
        const buf = fs.readFileSync(file);
        const up = await req('PUT', '/api/upload/data?f=' + s.j.file, buf, { 'Content-Length': buf.length });
        assert.strictEqual(up.code, 200, 'data ' + JSON.stringify(up.j));
        return s.j.file;
    };
    await T('a video: sent, imported, in the library with its picture', async () => {
        await send(good, 'Vacanta_la_mare.mov');
        const u = await waitStatus((x) => x && (x.state === 'done' || x.state === 'failed'));
        assert.deepStrictEqual(u, { state: 'done', title: 'Vacanta la mare', pct: null, error: null, rotation: 0 });
        const items = d.libraryItems();
        assert.strictEqual(items.length, 1);
        assert.deepStrictEqual(Object.assign({}, items[0], { id: 'x' }), { id: 'x', title: 'Vacanta la mare', channel: 'From the phone', duration_s: 10, ready: true, local: true });
        const dir = path.join(cache, items[0].id);
        assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['audio.m4a', 'index.bin', 'meta.json', 'video.h264']);
        assert.strictEqual(fs.statSync(path.join(cache, 'thumbs', items[0].id + '.rgba')).size, 230400);
        assert.deepStrictEqual(fs.readdirSync(d.upDir()), [], 'the upload folder emptied');
        assert.ok(require(path.join(D, 'ytd.js')).isPlayable(dir));
    });
    await T('HEVC: refused with its code, nothing left', async () => {
        const before = fs.readdirSync(cache).sort();
        await send(hevc, 'h.mov');
        const u = await waitStatus((x) => x && x.state === 'failed');
        assert.strictEqual(u.error, 'hevc');
        assert.strictEqual(d.libraryItems().length, 1);
        assert.deepStrictEqual(fs.readdirSync(cache).sort(), before);
    });
    await T('a broken upload: aborted, the next one may start', async () => {
        const size = fs.statSync(good).size;
        const s = await req('POST', '/api/upload/start', JSON.stringify({ name: 'x.mp4', size }), { 'Content-Type': 'application/json' });
        assert.strictEqual(s.code, 200);
        const busy = await req('POST', '/api/upload/start', JSON.stringify({ name: 'y.mp4', size }), { 'Content-Type': 'application/json' });
        assert.strictEqual(busy.code, 422);
        await new Promise((res) => {
            const q = http.request({ host: '127.0.0.1', port, method: 'PUT', path: '/api/upload/data?f=' + s.j.file, headers: { Authorization: 'Bearer ' + token, 'Content-Length': size } });
            q.on('error', () => res());
            q.write(Buffer.alloc(1000));
            setTimeout(() => { q.destroy(); setTimeout(res, 300); }, 200);
        });
        for (let i = 0; i < 50 && d.up; i++) await sleep(100);
        assert.strictEqual(d.up, null, 'aborted');
        const u = await waitStatus((x) => x && x.state === 'failed');
        assert.strictEqual(u.error, 'stopped');
        assert.deepStrictEqual(fs.readdirSync(d.upDir()), []);
    });
    await T('wrong size, no space, bad token', async () => {
        const s = await req('POST', '/api/upload/start', JSON.stringify({ name: 'x.mp4', size: 10 }), { 'Content-Type': 'application/json' });
        const big = await req('PUT', '/api/upload/data?f=' + s.j.file, Buffer.alloc(20), { 'Content-Length': 20 });
        assert.strictEqual(big.code, 413);
        d.uploadAbort();
        d.opts.freeMb = () => 500;
        const ns = await req('POST', '/api/upload/start', JSON.stringify({ name: 'x.mp4', size: 100 << 20 }), { 'Content-Type': 'application/json' });
        assert.strictEqual(ns.code, 422); assert.strictEqual(ns.j.error, 'Not enough space on the car');
        const bad = await req('PUT', '/api/upload/data?f=0123456789abcdef', Buffer.alloc(5), { 'Content-Length': 5 });
        assert.strictEqual(bad.code, 409);
        const noauth = await req('POST', '/api/upload/start', '{}', { Authorization: 'Bearer ' + 'cd'.repeat(16), 'Content-Type': 'application/json' });
        assert.strictEqual(noauth.code, 401);
    });
    await T('removed from the library: marker and folder go', async () => {
        const id = d.libraryItems()[0].id;
        await d.remove(id);
        assert.strictEqual(d.libraryItems().length, 0);
        assert.ok(!fs.existsSync(path.join(cache, id)));
    });
    console.log(ok.join('\n'));
    if (ok.some((x) => x.indexOf('FAIL') === 0)) console.log(logs.slice(-30).join('\n'));
    child.kill(); process.exit(0);
})();
