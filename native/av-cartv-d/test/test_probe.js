'use strict';
// probe.js: the ADTS frame cut, a growing file (adts, ts) and the http answer, against a fake player.
// node test/test_probe.js [probe.aac probe.ts]: also checks the tone files build.sh made (60 s each)
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { Probe, adtsFrames, cutter, LEN_MS } = require('../probe.js');

// n ADTS frames (48 kHz, AAC-LC, stereo), each `len` bytes
function adts(n, len) {
    const out = Buffer.alloc(n * len);
    for (let i = 0; i < n; i++) {
        const o = i * len;
        out[o] = 0xff; out[o + 1] = 0xf1;
        out[o + 2] = (1 << 6) | (3 << 2);           // profile LC, rate index 3 (48000), channel config high bit 0
        out[o + 3] = (2 << 6) | ((len >> 11) & 3);  // 2 channels, length
        out[o + 4] = (len >> 3) & 0xff;
        out[o + 5] = ((len & 7) << 5) | 0x1f;
        out[o + 6] = 0xfc;
    }
    return out;
}
function ts(packets) {
    const out = Buffer.alloc(packets * 188);
    for (let i = 0; i < packets; i++) out[i * 188] = 0x47;
    return out;
}

let fails = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('adtsFrames: every whole frame, the rate from the header; a cut half frame is left out', () => {
    const b = adts(10, 100);
    const f = adtsFrames(b);
    assert.strictEqual(f.rate, 48000);
    assert.deepStrictEqual(f.ends, [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]);
    assert.strictEqual(adtsFrames(b.slice(0, 950)).ends.length, 9);
});
test('cutter: ADTS by frames of 1024 samples, TS by whole packets in proportion', () => {
    const a = cutter('adts', adts(100, 50));
    assert.strictEqual(a(0), 0);
    assert.strictEqual(a(1000 * 1024 / 48000), 50);        // one frame's time: one frame
    assert.strictEqual(a(1000), 47 * 50);                   // 46.9 frames: 47
    assert.strictEqual(a(1e9), 100 * 50);                   // never past the end
    const t = cutter('ts', ts(600), 6000);
    assert.strictEqual(t(1000), 100 * 188);
    assert.strictEqual(t(1e9), 600 * 188);
    assert.throws(() => cutter('ts', Buffer.alloc(376)), /not MPEG-TS/);
    assert.throws(() => cutter('adts', Buffer.alloc(100)), /no ADTS/);
});

// a fake player: play() records the target; times tick from 0 up to what it was told to reach
function player(reach) {
    const a = { played: [], released: 0, probe: null, timer: null };
    a.play = (target) => {
        a.played.push(target);
        let el = 0;
        a.timer = setInterval(() => { el += 100; if (el <= reach) a.probe.time({ elapsed: el, total: reach }); }, 20);
        return Promise.resolve();
    };
    a.release = () => { clearInterval(a.timer); a.released++; return Promise.resolve(); };
    return a;
}
const short = { leadMs: 200, tailMs: 300, stepMs: 20, logEveryMs: 50, lenMs: 1200, followMs: 400 };

function growing(kind, src) {
    return async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
        const buf = kind === 'ts' ? ts(1200) : adts(57, 60);   // 1.2 s: 57 frames at 48 kHz
        fs.writeFileSync(path.join(dir, src), buf);
        const a = player(1000), events = [], logs = [];
        const p = a.probe = new Probe(Object.assign({ kind: kind, audio: a, log: (m) => logs.push(m), emit: (e) => events.push(e), dir: path.join(dir, '.probe'), src: dir }, short));
        const sizes = [];
        const run = p.run();
        const watch = setInterval(() => { try { sizes.push(fs.statSync(path.join(dir, '.probe', src)).size); } catch (e) { /* not yet / gone */ } }, 30);
        const r = await run;
        clearInterval(watch);
        assert.strictEqual(a.played[0], path.join(dir, '.probe', src), 'playFile on the growing file');
        assert.ok(sizes[0] < buf.length && sizes[0] > 0, 'it began with only the lead: ' + sizes[0]);
        assert.ok(sizes.some((s) => s === buf.length), 'it grew to the whole tone: ' + sizes.slice(-3));
        assert.ok(sizes.every((s, i) => !i || s >= sizes[i - 1]), 'never shorter');
        assert.strictEqual(r.ok, true, r.text);
        assert.ok(/kept playing/.test(r.text), r.text);
        assert.strictEqual(a.released, 1, 'the audio released once');
        assert.ok(!fs.existsSync(path.join(dir, '.probe', src)), 'the file goes after the run');
        if (process.platform !== 'win32') assert.strictEqual((fs.statSync(path.join(dir, '.probe')).mode & 0o777).toString(8), '711');   // (Windows: no modes)
        const last = events[events.length - 1];
        assert.deepStrictEqual([last.ev, last.kind, last.done, last.ok], ['probe', kind, true, true]);
        assert.ok(logs.some((l) => /^probe .*: result /.test(l)), 'the result logged');
    };
}
test('adts: the file grows in real time while the player plays it, the result says it kept playing', growing('adts', 'probe.aac'));
test('ts: the same with 188-byte packets', growing('ts', 'probe.ts'));

test('a player that stops at the first part: not ok, with how far it got', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
    fs.writeFileSync(path.join(dir, 'probe.aac'), adts(57, 60));
    const a = player(200), events = [];
    a.probe = new Probe(Object.assign({ kind: 'adts', audio: a, log: () => {}, emit: (e) => events.push(e), dir: path.join(dir, '.probe'), src: dir }, short));
    const r = await a.probe.run();
    assert.strictEqual(r.ok, false);
    assert.ok(/stopped at/.test(r.text), r.text);
});
test('playFile refused, no tick, cancel: each a plain result, the audio always released', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
    fs.writeFileSync(path.join(dir, 'probe.aac'), adts(57, 60));
    const mk = (a) => (a.probe = new Probe(Object.assign({ kind: 'adts', audio: a, log: () => {}, emit: () => {}, dir: path.join(dir, '.probe'), src: dir }, short)));
    const refused = player(0); refused.play = () => Promise.reject(new Error('playFile: E_NOT_FOUND'));
    let r = await mk(refused).run();
    assert.deepStrictEqual([r.ok, r.text, refused.released], [false, 'playFile refused: playFile: E_NOT_FOUND', 1]);
    const silent = player(0);
    r = await mk(silent).run();
    assert.deepStrictEqual([r.ok, r.text, silent.released], [false, 'no time from the player', 1]);
    const cut = player(1000), p = mk(cut);
    setTimeout(() => p.cancel(), 150);
    r = await p.run();
    assert.deepStrictEqual([r.ok, r.text, cut.released], [false, 'cancelled', 1]);
    const none = player(0);
    none.probe = new Probe(Object.assign({ kind: 'adts', audio: none, log: () => {}, emit: () => {}, dir: path.join(dir, '.probe'), src: path.join(dir, 'missing') }, short));
    r = await none.probe.run();
    assert.ok(!r.ok && /^failed: /.test(r.text) && none.released === 1, r.text);
});
test('http: 127.0.0.1 only, the whole tone at its pace with no length, each request logged with its headers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
    const buf = adts(57, 60);
    fs.writeFileSync(path.join(dir, 'probe.aac'), buf);
    const a = player(1000), logs = [];
    let got = null;
    const play = a.play;
    a.play = (url) => {
        assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/probe\.aac$/.test(url), url);
        const t0 = Date.now();
        http.get(url, { headers: { 'User-Agent': 'fake-player' } }, (res) => {
            const parts = [];
            res.on('data', (d) => parts.push(d));
            res.on('end', () => { got = { status: res.statusCode, len: res.headers['content-length'], type: res.headers['content-type'], body: Buffer.concat(parts), ms: Date.now() - t0 }; });
        });
        return play(url);
    };
    a.probe = new Probe(Object.assign({ kind: 'http', audio: a, log: (m) => logs.push(m), emit: () => {}, dir: path.join(dir, '.probe'), src: dir }, short));
    const r = await a.probe.run();
    assert.ok(got, 'the answer ended');
    assert.deepStrictEqual([got.status, got.len, got.type], [200, undefined, 'audio/aac']);
    assert.ok(got.body.equals(buf), 'the whole tone, in order');
    assert.ok(got.ms >= 800, 'at its own pace (lead 200 ms of 1200): ' + got.ms + ' ms');
    assert.strictEqual(r.requests, 1);
    assert.ok(/ · http: 1 request, \d+ KB sent$/.test(r.text), r.text);
    assert.strictEqual(r.sentBytes, buf.length);
    assert.ok(logs.some((l) => /http request .*fake-player/.test(l)), 'the request logged with its headers');
    assert.ok(!fs.existsSync(path.join(dir, '.probe')), 'http: no file');
});

test('adts_big / ts_big: the file is long from the start (sparse), the tone written at its start as before', async () => {
    for (const [kind, src, buf] of [['adts_big', 'probe.aac', adts(57, 60)], ['ts_big', 'probe.ts', ts(1200)]]) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
        fs.writeFileSync(path.join(dir, src), buf);
        const a = player(1000);
        let seen = null;
        const play = a.play;
        a.play = (f) => {
            const b = fs.readFileSync(f);
            seen = { size: b.length, head: b.slice(0, 16).equals(buf.slice(0, 16)), zeros: b[b.length - 1] === 0 };
            return play(f);
        };
        a.probe = new Probe(Object.assign({ kind: kind, audio: a, log: () => {}, emit: () => {}, dir: path.join(dir, '.probe'), src: dir, bigBytes: 1 << 20 }, short));
        const r = await a.probe.run();
        assert.deepStrictEqual(seen, { size: 1 << 20, head: true, zeros: true }, kind + ': at playFile');
        assert.strictEqual(r.ok, true, r.text);
        assert.ok(!fs.existsSync(path.join(dir, '.probe', src)), kind + ': gone after');
    }
});
test('http_len: a long Content-Length, Range answered with 206 from that byte, the answer kept open past the tone', async () => {
    const { BIG_BYTES } = require('../probe.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
    const buf = adts(57, 60);
    fs.writeFileSync(path.join(dir, 'probe.aac'), buf);
    const a = player(1000), got = [];
    const play = a.play;
    const get = (url, range) => new Promise((resolve) => {
        const req = http.get(url, { headers: range ? { Range: range } : {} }, (res) => {
            const parts = [];
            res.on('data', (d) => parts.push(d));
            setTimeout(() => { resolve({ status: res.statusCode, len: res.headers['content-length'], cr: res.headers['content-range'], ar: res.headers['accept-ranges'], body: Buffer.concat(parts), ended: res.complete }); req.destroy(); }, 1500);
        });
    });
    a.play = (url) => { got.push(get(url), get(url, 'bytes=120-')); return play(url); };
    a.probe = new Probe(Object.assign({ kind: 'http_len', audio: a, log: () => {}, emit: () => {}, dir: path.join(dir, '.probe'), src: dir }, short));
    const r = await a.probe.run();
    const [whole, part] = await Promise.all(got);
    assert.deepStrictEqual([whole.status, whole.len, whole.ar, whole.ended], [200, String(BIG_BYTES), 'bytes', false]);
    assert.ok(whole.body.equals(buf), 'the whole tone in 1.5 s (1.2 s long)');
    assert.deepStrictEqual([part.status, part.len, part.cr], [206, String(BIG_BYTES - 120), 'bytes 120-' + (BIG_BYTES - 1) + '/' + BIG_BYTES]);
    assert.ok(part.body.equals(buf.slice(120)), 'from byte 120');
    assert.strictEqual(r.requests, 2);
});
// a player for chain: plays piece 1 to its length, then STOP (or, stopStates false, only its times stop); replay starts piece 2
function chainPlayer(pieceMs, stopStates) {
    const a = { played: [], released: 0, probe: null, timers: [] };
    const run = (len, after) => {
        let el = 0;
        const iv = setInterval(() => {
            el += 50;
            if (el <= len) a.probe.time({ elapsed: el, total: len });
            else { clearInterval(iv); if (after) after(); }
        }, 10);
        a.timers.push(iv);
    };
    a.play = (f) => { a.played.push(f); run(pieceMs, () => { if (stopStates) a.probe.state('PLAYER_STATE_STOP'); }); return Promise.resolve(); };
    a.replay = (f) => { a.played.push(f); setTimeout(() => run(pieceMs), 120); return Promise.resolve(); };
    a.release = () => { a.timers.forEach(clearInterval); a.released++; return Promise.resolve(); };
    return a;
}
test('chain: two whole pieces, the second given at the first one\'s STOP (or when its times stop), the gap measured', async () => {
    for (const stops of [true, false]) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
        fs.writeFileSync(path.join(dir, 'probe.aac'), adts(57, 60));
        const a = chainPlayer(500, stops);
        a.probe = new Probe(Object.assign({ kind: 'chain', audio: a, log: () => {}, emit: () => {}, dir: path.join(dir, '.probe'), src: dir, pieceMs: 500, stallMs: 200 }, short, { followMs: 100, tailMs: 600 }));
        const r = await a.probe.run();
        assert.deepStrictEqual(a.played.map((f) => path.basename(f)), ['probe1.aac', 'probe2.aac'], 'stops ' + stops);
        assert.ok(/^gap \d+ ms between pieces/.test(r.text), r.text);
        assert.ok(r.gap.fromLastTick >= 100 && r.gap.fromLastTick < 1500, JSON.stringify(r.gap));
        assert.strictEqual(r.gap.fromStop === null, !stops, 'STOP timed only when there was one');
        assert.ok(!fs.existsSync(path.join(dir, '.probe', 'probe1.aac')) && !fs.existsSync(path.join(dir, '.probe', 'probe2.aac')), 'both pieces gone');
    }
});

test('http where the player never asks: said on the screen', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
    fs.writeFileSync(path.join(dir, 'probe.aac'), adts(57, 60));
    const a = player(0);
    a.probe = new Probe(Object.assign({ kind: 'http_len', audio: a, log: () => {}, emit: () => {}, dir: path.join(dir, '.probe'), src: dir }, short));
    const r = await a.probe.run();
    assert.strictEqual(r.text, 'no time from the player · http: the player never asked');
});

const files = process.argv.slice(2);
if (files.length) {
    test('the tone files build.sh made: 60 s of ADTS at 48 kHz, and MPEG-TS', () => {
        const a = adtsFrames(fs.readFileSync(files[0]));
        assert.strictEqual(a.rate, 48000);
        const ms = a.ends.length * 1024 / 48;
        assert.ok(Math.abs(ms - LEN_MS) < 500, 'probe.aac: ' + ms + ' ms');
        assert.strictEqual(a.ends[a.ends.length - 1], fs.statSync(files[0]).size, 'probe.aac: whole frames to the end');
        const t = fs.readFileSync(files[1]);
        assert.ok(t.length % 188 === 0 && t[0] === 0x47 && t[188] === 0x47, 'probe.ts: packets');
        assert.doesNotThrow(() => cutter('ts', t));
    });
}

(async () => {
    for (const [name, fn] of tests) {
        try { await fn(); console.log('ok   ' + name); } catch (e) { fails++; console.log('FAIL ' + name + '\n     ' + (e && e.stack || e)); }
    }
    console.log(fails ? fails + ' failed' : 'all ' + tests.length + ' passed');
    process.exit(fails ? 1 : 0);
})();
