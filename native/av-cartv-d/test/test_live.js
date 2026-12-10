'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// live.js against a fake daemon, a fake car player and a fake tvfetch.py (events written by the test, commands read
// back): the start, the clock, need, the next piece at STOP, at stalled times, buffering, a gap, pause / resume,
// the catch-up skip, a fetcher error. Runs anywhere (no SOME/IP, no Linux).   node test/test_live.js
const assert = require('assert');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { Live } = require('../live.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
function ok(cond, what) {
    console.log((cond ? 'ok   ' : 'FAIL ') + what);
    if (!cond) fails++;
}

function fakeFetcher() {
    const c = new EventEmitter();
    c.stdout = new PassThrough();
    c.stderr = new PassThrough();
    c.lines = [];
    let buf = '';
    c.stdin = new PassThrough();
    c.stdin.on('data', (b) => { buf += b; let i; while ((i = buf.indexOf('\n')) >= 0) { c.lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    c.exitCode = null; c.signalCode = null;
    c.kill = () => { if (c.exitCode === null) { c.exitCode = 0; setImmediate(() => c.emit('exit', 0, null)); } };
    c.ev = (o) => c.stdout.write(JSON.stringify(o) + '\n');
    return c;
}

function fakeDaemon() {
    const d = {
        gen: 1, live: null, logs: [], emitted: [], ytdec: [], states: [], audioCalls: [], fetcher: null, fetchedMs: 0,
        videoOn: true, opts: { tvfetch: ['python3', 'tvfetch.py'], leaseFile: '/run/lease.json', livePieceMs: 30000 },
        log(m) { this.logs.push(m); },
        guard(fn) { try { fn(); } catch (e) { this.logs.push('GUARD ' + e.stack); } },
        emit(o) { this.emitted.push(o); },
        setState(s) { this.state = s; this.states.push(s); },
        sendState() { this.states.push(this.state + (this.buffering ? '+buf' : '')); },
        checkBuffering() {},
        monoMs() { return 1; },
        certTime() { return null; },
        spawnFetchUid(cmd, args) { this.fetchArgs = args; this.fetcher = fakeFetcher(); return this.fetcher; },
        startAudio(file) { this.audioCalls.push(['play', path.basename(file)]); return Promise.resolve(); },
        spawnYtdec(ms) { this.ytdec.push('spawn ' + ms); },
        toYtdec(l) { this.ytdec.push(l); },
        ytdecSeek(ms) { this.ytdec.push('seek ' + ms); },
        failPlayback(msg) { this.failed = msg; this.live = null; return Promise.resolve(); },
        playLive(id) { this.again = id; return Promise.resolve(); },
        stop(r) { this.stopped = r; return Promise.resolve(); },
        audio: null,
    };
    d.audio = {
        replay(file) { d.audioCalls.push(['replay', path.basename(file)]); return d.replayFail ? Promise.reject(new Error('playFile: NO')) : Promise.resolve(); },
        release() { d.audioCalls.push(['release']); return Promise.resolve(); },
        seek(ms) { d.audioCalls.push(['seek', ms]); return Promise.resolve(); },
        button(b) { d.audioCalls.push(['button', b]); return Promise.resolve(); },
    };
    return d;
}

function setup() {
    const d = fakeDaemon();
    const l = new Live(d, { id: 'tvr-1', name: 'TVR 1', url: 'https://example.invalid/master.m3u8' }, '/c/live', '/r/live', 1);
    d.live = l;
    l.start();
    return { d, l, f: d.fetcher };
}
const lastTime = (d) => d.emitted.filter((e) => e.ev === 'time').pop();

async function main() {
    // ---- start, clock, need, next piece at STOP, played
    {
        const { d, l, f } = setup();
        ok(d.fetchArgs.indexOf('--video-dir') >= 0 && d.fetchArgs.indexOf('/r/live') >= 0 && d.fetchArgs[0] === 'live', 'spawn: tvfetch live with the RAM folder');
        f.ev({ ev: 'start', td: 6, bandwidth: 3000000 });
        f.ev({ ev: 'piece', n: 0, file: 'a00000.aac', start_ms: 0, ms: 18000, after_gap: false });
        await sleep(50);
        ok(!l.started, 'start: waits for a video frame too');
        f.ev({ ev: 'video', ms: 18000, frames: 450 });
        await sleep(50);
        ok(l.started && d.audioCalls[0][0] === 'play' && d.audioCalls[0][1] === 'a00000.aac', 'start: the first piece to the player');
        ok(d.ytdec.indexOf('spawn 0') >= 0 && d.state === 'playing' && d.ticking, 'start: ytdec at 0, playing');
        d.live.state('PLAYER_STATE_PLAY');
        d.live.time({ elapsed: 5000, total: 18000 });
        ok(d.ytdec.indexOf('clock 5000 1') >= 0 && f.lines.indexOf('pos 5000') >= 0, 'time: clock to ytdec, pos to the fetcher');
        ok(lastTime(d) && lastTime(d).total === 0 && lastTime(d).live === true, 'time: the app gets total 0 (live)');
        d.live.time({ elapsed: 11000, total: 18000 });
        ok(f.lines.indexOf('need') >= 0, 'need: asked under 8 s left with no next piece');
        f.ev({ ev: 'piece', n: 1, file: 'a00001.aac', start_ms: 18000, ms: 30000, after_gap: false });
        await sleep(30);
        d.live.time({ elapsed: 17900, total: 18000 });
        d.live.state('PLAYER_STATE_STOP');
        await sleep(30);
        ok(d.audioCalls.some((c) => c[0] === 'replay' && c[1] === 'a00001.aac'), 'STOP: the next piece by replay');
        ok(f.lines.indexOf('played 1') >= 0, 'STOP: played 1 to the fetcher');
        ok(!d.ytdec.some((x) => x === 'seek 18000'), 'contiguous: no ytdec seek');
        d.live.state('PLAYER_STATE_PLAY');
        d.live.time({ elapsed: 1000, total: 30000 });
        ok(d.elapsed === 19000, 'clock: piece start + elapsed (' + d.elapsed + ')');
        // ---- buffering
        d.live.time({ elapsed: 29900, total: 30000 });
        d.live.state('PLAYER_STATE_STOP');
        await sleep(30);
        ok(l.waiting && d.ytdec.indexOf('pause') >= 0 && d.emitted.some((e) => e.ev === 'buffering' && e.on), 'no next piece: buffering, ytdec paused');
        f.ev({ ev: 'piece', n: 2, file: 'a00002.aac', start_ms: 52000, ms: 30000, after_gap: true });
        await sleep(50);
        ok(d.audioCalls.some((c) => c[0] === 'replay' && c[1] === 'a00002.aac') && !l.waiting, 'buffering: the piece when it comes');
        ok(d.ytdec.indexOf('seek 52000') >= 0 && d.ytdec.indexOf('resume') >= 0, 'after a gap: ytdec sought there and resumed');
        // ---- stalled times near the end (no STOP)
        f.ev({ ev: 'piece', n: 3, file: 'a00003.aac', start_ms: 82000, ms: 30000, after_gap: false });
        await sleep(30);
        d.live.state('PLAYER_STATE_PLAY');
        d.live.time({ elapsed: 28500, total: 30000 });
        await sleep(1900);
        ok(d.audioCalls.some((c) => c[0] === 'replay' && c[1] === 'a00003.aac'), 'stalled near the end: the next piece without a STOP');
        // ---- catch-up
        d.live.state('PLAYER_STATE_PLAY');
        d.live.time({ elapsed: 1000, total: 30000 });
        f.ev({ ev: 'edge', ms: 83000 + 3 * 6000 + 30000 + 15000, td: 6, seq: 99 });
        await sleep(30);
        const skip = f.lines.filter((x) => /^skip /.test(x));
        ok(skip.length === 1 && Number(skip[0].split(' ')[1]) === 83000 + 15000, 'behind the edge: skip sent once (' + skip + ')');
        // ---- pause / resume
        d.live.time({ elapsed: 4000, total: 30000 });
        await l.pause();
        ok(d.state === 'paused' && d.audioCalls.some((c) => c[0] === 'button' && c[1] === 'STOP'), 'pause: STOP, paused');
        const n0 = d.audioCalls.length;
        const rp = l.resume();
        await sleep(30);
        d.live.time({ elapsed: 200, total: 30000 });   // the restarted file's first tick
        await rp;
        const after = d.audioCalls.slice(n0).map((c) => c.join(' '));
        ok(after.join('|') === 'release|play a00003.aac|seek 4000', 'resume: the piece again at 4 s (' + after.join('|') + ')');
        ok(d.state === 'playing' && d.ytdec.indexOf('seek 86000') >= 0, 'resume: playing, ytdec at the place');
        // ---- an error from the fetcher
        f.ev({ ev: 'error', msg: 'the channel stopped: no new segment for 61 s' });
        await sleep(20);
        f.exitCode = 1; f.emit('exit', 1, null);
        await sleep(20);
        ok(/no new segment/.test(d.failed || ''), 'fetcher error: the play fails with its message (' + d.failed + ')');
        await l.close();
    }
    // ---- a refused replay: a new connection
    {
        const { d, l, f } = setup();
        f.ev({ ev: 'video', ms: 6000, frames: 150 });
        f.ev({ ev: 'piece', n: 0, file: 'a00000.aac', start_ms: 0, ms: 6000, after_gap: false });
        f.ev({ ev: 'piece', n: 1, file: 'a00001.aac', start_ms: 6000, ms: 30000, after_gap: false });
        await sleep(50);
        d.replayFail = true;
        d.live.state('PLAYER_STATE_PLAY');
        d.live.time({ elapsed: 5900, total: 6000 });
        d.live.state('PLAYER_STATE_STOP');
        await sleep(50);
        const seq = d.audioCalls.map((c) => c.join(' ')).join('|');
        ok(/replay a00001.aac\|release\|play a00001.aac/.test(seq), 'replay refused: release and play on a new connection (' + seq + ')');
        await l.close();
    }
    // ---- no sound in time
    {
        const { d, l } = setup();
        l.startBy = Date.now() + 200;
        await sleep(500);
        ok(/no sound/.test(d.failed || ''), 'no piece in time: the play fails (' + d.failed + ')');
        await l.close();
    }
    // ---- video off (driving): starts on the piece alone
    {
        const { d, l, f } = setup();
        d.videoOn = false;
        f.ev({ ev: 'piece', n: 0, file: 'a00000.aac', start_ms: 0, ms: 15000, after_gap: false });
        await sleep(50);
        ok(l.started, 'video off: starts without waiting for a frame');
        await l.close();
    }
    console.log(fails ? 'TEST_LIVE: FAIL (' + fails + ')' : 'TEST_LIVE: PASS');
    process.exit(fails ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
