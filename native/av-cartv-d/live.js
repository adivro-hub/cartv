// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// live.js - a CarTV channel (channels.json), beside the video play path in ytd.js. Node 8: no ?. / ??.
//
// tvfetch.py live (as the fetch uid) follows the channel's HLS playlist and writes
//   - whole ADTS pieces a00000.aac, a00001.aac, ... in <dir> (flash, as the episodes' audio), told as `piece` events
//     with their place on the session's timeline (start_ms, ms, after_gap);
//   - the video as an episode's (video.h264.part + index.bin) in <vdir> (RAM when it can punch there), punched behind
//     the clock fed to it ("pos <ms>").
// The car's player plays only whole files (a growing one stops at what it held at playFile: probe, 2026-12-07), so
// each piece goes to it whole and the next one by playFile on the same connection at the end of the one before: its
// STOP, or its times stalled near the end (the probe's gap: 274 ms, not heard).
// The clock = the piece's start + the player's elapsed; ytdec and the fetcher's window follow it. The app gets `time`
// with total 0 (a live has no length). Pause stops the sound; a resume within RESUME_MS goes on where it stopped (the
// piece again, setTime inside it), later it starts again at the live edge, as a TV does. Seek: none.
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const FILE_RE = /^a\d{5}\.aac$/;
const START_MS = 60000;      // no first piece by then: the channel is not playing (slow sources: a full minute)
const PICTURE_MS = 10000;    // how long the start waits for the picture before the sound goes alone
const NEED_MS = 8000;        // less than this left in the piece and no next one: ask the fetcher to close its piece
const STALL_MS = 1500;       // no times for this long within NEAR_END_MS of the piece's end: it ended (no STOP seen)
const NEAR_END_MS = 3000;
const BUFFER_MAX_MS = 30000; // no next piece for this long: the channel again from the live edge
const RESUME_MS = 60000;     // paused longer than this: resume starts at the live edge
const LAG_EXTRA_MS = 10000;  // behind the edge more than the target + this: the fetcher skips ahead (skip)
const BACKLOG = 4;           // more pieces than this waiting (a long stall): the oldest go

function Live(d, ch, dir, vdir, gen) {
    this.d = d;
    this.ch = ch;
    this.dir = dir;
    this.vdir = vdir;
    this.gen = gen;
    this.queue = [];          // pieces not given to the player yet, oldest first: {n, file, start, ms, gap}
    this.cur = null;          // the piece the player has
    this.clock = 0;           // the session ms the picture is at
    this.fetcher = null;
    this.edge = 0;            // the session ms the newest fetched segment reaches
    this.td = 6;
    this.frames = 0;          // video frames written so far
    this.started = false;
    this.next = false;        // a playFile of the next piece under way
    this.waiting = false;     // the piece ended, the next one not here yet (buffering)
    this.waitedAt = 0;
    this.paused = false;
    this.pausedAt = 0;
    this.sawPlay = false;
    this.lastTickAt = 0;
    this.lastElapsed = 0;
    this.needSent = false;
    this.closed = false;
    this.failed = null;
    this.timer = null;
}
Live.prototype.log = function (m) { this.d.log('live ' + this.ch.id + ': ' + m); };
Live.prototype.alive = function () { return !this.closed && this.d.gen === this.gen && this.d.live === this; };
Live.prototype.send = function (line) {
    const f = this.fetcher;
    if (!f || !f.stdin) return;
    try { f.stdin.write(line + '\n'); } catch (e) { /* it ended */ }
};

// ---- the fetcher
Live.prototype.spawn = function () {
    const d = this.d, o = d.opts;
    const args = ['live', this.dir, '--url', this.ch.url, '--height', String(o.liveHeight || 720), '--video-dir', this.vdir,
        '--lease', o.leaseFile].concat(d.certTime() ? ['--no-cert-time'] : []);
    const child = d.spawnFetchUid(o.tvfetch, args, true);
    if (child.stdin) child.stdin.on('error', () => { /* it ended: exit says */ });
    this.fetcher = child;
    let err = '';
    child.stderr.on('data', (b) => { err = (err + b.toString('utf8')).slice(-600); });
    readline.createInterface({ input: child.stdout }).on('line', (l) => d.guard(() => {
        if (child !== this.fetcher) return;
        let m;
        try { m = JSON.parse(l); } catch (e) { return; }
        this.onFetch(m);
    }));
    child.on('exit', (code, sig) => d.guard(() => {
        if (child !== this.fetcher) return;
        this.fetcher = null;
        if (!this.alive()) return;
        const why = this.failed || 'exit ' + (sig || code);
        if (this.restartWhy || (code === 0 && !this.ended && !this.failed)) return this.again(this.restartWhy || 'the fetcher stopped');
        if (this.ended) return this.endWhenPlayed();
        this.log('fetcher: ' + why + (err ? ' (' + err.trim().split('\n').pop().slice(0, 200) + ')' : ''));
        return this.fail(this.failed || 'channel: ' + why);
    }));
};
Live.prototype.onFetch = function (m) {
    switch (m.ev) {
    case 'start':
        this.td = Number(m.td) || 6;
        this.log('variant ' + (m.bandwidth ? Math.round(m.bandwidth / 1000) + ' kb/s' : '?') + ', TD ' + this.td + ' s');
        return undefined;
    case 'video':
        this.frames = Number(m.frames) || 0;
        this.d.fetchedMs = Number(m.ms) || 0;
        return this.started ? this.d.checkBuffering() : this.maybeStart();
    case 'edge':
        this.edge = Number(m.ms) || 0;
        return this.catchUp();
    case 'piece': {
        if (!FILE_RE.test(String(m.file))) return undefined;
        const p = { n: Number(m.n), file: path.join(this.dir, m.file), start: Number(m.start_ms) || 0, ms: Number(m.ms) || 0, gap: !!m.after_gap };
        this.queue.push(p);
        this.needSent = false;
        while (this.queue.length > BACKLOG) {
            const x = this.queue.shift();
            this.log('backlog: piece ' + x.n + ' dropped');
            this.queue[0].gap = true;
        }
        if (!this.started) return this.maybeStart();
        if (this.waiting && !this.paused) return this.playNext('buffered');
        return undefined;
    }
    case 'gap': case 'disc':
        this.log(m.ev + ' ' + JSON.stringify(m));
        return undefined;
    case 'net':
        this.log('network ' + (m.ok ? 'back' : 'down: ' + (m.msg || '')));
        return undefined;
    case 'stale':
        this.log('the playlist has not grown for ' + m.secs + ' s');
        return undefined;
    case 'restart':
        this.restartWhy = String(m.why || 'restart');
        return undefined;
    case 'ended':
        this.ended = true;
        return undefined;
    case 'error':
        this.failed = String(m.msg || 'error');
        return undefined;
    default:
        return undefined;
    }
};

// ---- start
Live.prototype.start = function () {
    const d = this.d;
    d.setState('preparing');
    this.spawn();
    this.timer = setInterval(() => d.guard(() => this.tick()), 250);
    this.startBy = Date.now() + START_MS;
};
// the first piece, and a video keyframe unless the picture is off (driving): the player and ytdec start
Live.prototype.maybeStart = function () {
    if (this.started || this.starting || !this.alive() || !this.queue.length) return undefined;
    if (!this.frames && this.d.videoOn && Date.now() < this.startBy - START_MS + PICTURE_MS) return undefined;   // (PICTURE_MS at most for the picture)
    this.starting = true;
    return this.begin().catch((e) => this.fail('audio: ' + e.message)).then(() => { this.starting = false; });
};
Live.prototype.begin = async function () {
    const d = this.d, p = this.queue.shift();
    this.cur = p;
    this.clock = p.start;
    this.sawPlay = false;
    this.lastElapsed = 0;
    this.lastTickAt = Date.now();
    await d.startAudio(p.file, this.gen);
    if (!this.alive()) return;
    this.started = true;
    d.ticking = true;
    d.elapsed = this.clock;
    d.paused = false;
    d.spawnYtdec(this.clock);
    d.setState('playing');
    this.log('playing from ' + p.start + ' ms (piece ' + p.n + ', ' + p.ms + ' ms)');
};

// ---- the player's events
Live.prototype.time = function (v) {
    if (this.tickWait && v && v.total > 1) { const w = this.tickWait; this.tickWait = null; w(); return; }   // reconnect: the file plays
    if (!this.started || this.paused || this.next || !v || typeof v.elapsed !== 'number' || !(v.total > 1)) return;
    if (this.settle && Date.now() < this.settle.until && v.elapsed < this.settle.ms - 2000) return;   // before our setTime
    const d = this.d, p = this.cur;
    const step = v.elapsed - this.lastElapsed;
    if (step > 0 && step < 2000) d.played = (d.played || 0) + step;   // the watchdog's audio time
    if (v.elapsed !== this.lastElapsed) this.lastTickAt = Date.now();
    this.lastElapsed = v.elapsed;
    this.clock = p.start + Math.min(v.elapsed, p.ms);
    d.elapsed = this.clock;
    d.lastTickAt = Date.now();
    d.toYtdec('clock ' + this.clock + ' ' + d.monoMs());
    this.send('pos ' + this.clock);
    if (p.ms - v.elapsed < NEED_MS && !this.queue.length && !this.needSent) { this.needSent = true; this.send('need'); }
    const now = Date.now();
    if (now - (this.timeEvAt || 0) >= 1000) { this.timeEvAt = now; d.emit({ ev: 'time', elapsed: this.clock, total: 0, live: true, behind: this.behind() }); }
};
Live.prototype.state = function (v) {
    if (!this.started || this.next) return;
    if (v === 'PLAYER_STATE_PLAY') { this.sawPlay = true; return; }
    if (v === 'PLAYER_STATE_STOP' && this.sawPlay && !this.paused) {
        this.sawPlay = false;
        if (this.cur && this.cur.ms - this.lastElapsed > NEAR_END_MS + 2000) this.log('STOP at ' + this.lastElapsed + ' of ' + this.cur.ms + ' ms');
        this.playNext('stop');
    }
};
Live.prototype.error = function (v) {
    if (!this.started) return undefined;
    const msg = 'playback error ' + JSON.stringify(v);
    if (/UNDERRUN/.test(msg) || this.next || this.paused || this.waiting) { this.log(msg + ': ignored'); return undefined; }
    if (/ITEM_UNPLAYABLE/.test(msg) && !this.unplayableRetried) {   // once: the piece again on a new connection
        this.unplayableRetried = true;
        this.log(msg + ': the piece again');
        return this.reconnect(this.cur, 0).catch((e) => this.fail('audio: ' + e.message));
    }
    return this.fail(msg);
};
// every 250 ms: the start's timeout, a piece that ended without a STOP, a buffering that lasts
Live.prototype.tick = function () {
    if (!this.alive()) return undefined;
    const now = Date.now();
    if (!this.started) {
        if (now > this.startBy && !this.starting) return this.fail(this.queue.length ? 'audio did not start' : 'the channel sent no sound in ' + START_MS / 1000 + ' s');
        if (this.queue.length) this.maybeStart();
        return undefined;
    }
    if (this.paused || this.next) return undefined;
    if (this.waiting) {
        if (now - this.waitedAt > BUFFER_MAX_MS) return this.again('no sound for ' + BUFFER_MAX_MS / 1000 + ' s');
        return undefined;
    }
    const p = this.cur;
    if (p && this.lastElapsed > p.ms - NEAR_END_MS && now - this.lastTickAt > STALL_MS) {
        this.log('the times stopped at ' + this.lastElapsed + ' of ' + p.ms + ' ms: the next piece');
        return this.playNext('stalled');
    }
    return undefined;
};

// ---- the next piece
Live.prototype.playNext = function (why) {
    const d = this.d;
    if (!this.alive() || this.next) return undefined;
    const prev = this.cur;
    if (!this.queue.length) {
        if (!this.waiting) {
            this.waiting = true;
            this.waitedAt = Date.now();
            this.log('buffering (' + why + ')');
            d.toYtdec('pause');
            d.buffering = true;
            d.sendState();
            d.emit({ ev: 'buffering', on: true });
        }
        return undefined;
    }
    const p = this.queue.shift();
    const wasWaiting = this.waiting;
    this.next = true;
    this.cur = p;
    this.sawPlay = false;
    this.lastElapsed = 0;
    const jump = !prev || p.gap || p.start > prev.start + prev.ms + 500;
    if (prev) this.send('played ' + p.n);
    return d.audio.replay(p.file).then(() => {
        if (!this.alive()) return undefined;
        this.next = false;
        this.lastTickAt = Date.now();
        this.clock = p.start;
        d.elapsed = p.start;
        if (jump) d.ytdecSeek(p.start);
        if (wasWaiting) {
            this.waiting = false;
            d.toYtdec('resume');
            d.buffering = false;
            d.sendState();
            d.emit({ ev: 'buffering', on: false });
        }
        return undefined;
    }, (e) => {
        if (!this.alive()) return undefined;
        this.log('replay: ' + e.message + ': a new connection');
        return this.reconnect(p, 0);
    }).catch((e) => { this.next = false; return this.fail('audio: ' + e.message); });
};
// the piece on a new connection (after a refused replay, a pause), at ms inside it
Live.prototype.reconnect = async function (p, ms) {
    const d = this.d;
    this.next = true;
    this.cur = p;
    try {
        await d.audio.release();
        if (!this.alive()) return;
        await d.startAudio(p.file, this.gen);
        if (!this.alive()) return;
        if (ms > 1000) {
            let w;
            await new Promise((r) => { w = r; this.tickWait = r; setTimeout(r, 3000); });
            if (this.tickWait === w) this.tickWait = null;
            if (!this.alive()) return;
            this.settle = { ms: ms, until: Date.now() + 3000 };
            await d.audio.seek(ms);
        }
    } finally {
        this.next = false;
    }
    this.lastElapsed = ms;
    this.lastTickAt = Date.now();
    this.clock = p.start + ms;
    d.elapsed = this.clock;
    d.ytdecSeek(this.clock);
    if (this.waiting) { this.waiting = false; d.buffering = false; d.sendState(); }
    d.toYtdec('resume');
};

// ---- the live edge
Live.prototype.behind = function () { return Math.max(0, Math.round(this.edge - this.clock)); };
// further behind the edge than the target (3 TD + a piece): the fetcher starts its next piece later (a small jump)
Live.prototype.catchUp = function () {
    if (!this.started || this.paused) return;
    const target = 3 * this.td * 1000 + (this.d.opts.livePieceMs || 30000);
    const lag = this.behind();
    if (lag > target + LAG_EXTRA_MS && Date.now() - (this.skipAt || 0) > 60000) {
        this.skipAt = Date.now();
        const to = Math.round(this.edge - target);
        this.log('behind the edge by ' + lag + ' ms: skip to ' + to);
        this.send('skip ' + to);
    }
};

// ---- pause, resume
Live.prototype.pause = async function () {
    const d = this.d;
    if (!this.started || this.paused) return;
    this.paused = true;
    this.pausedAt = Date.now();
    this.pauseMs = Math.max(0, this.clock - this.cur.start);
    d.paused = true;
    d.toYtdec('pause');
    d.setState('paused');
    await d.audio.button('STOP');
};
Live.prototype.resume = async function () {
    const d = this.d;
    if (!this.paused) return;
    if (Date.now() - this.pausedAt > RESUME_MS) return this.again('resumed after ' + Math.round((Date.now() - this.pausedAt) / 1000) + ' s');
    this.paused = false;
    d.paused = false;
    d.setState('playing');
    // the piece may have been played (deleted) meanwhile: it is still on disk until a `played` past it
    return this.reconnect(this.cur, this.pauseMs).catch((e) => this.fail('resume: ' + e.message));
};

// ---- the end
Live.prototype.again = function (why) {
    this.log('again from the live edge: ' + why);
    return this.d.playLive(this.ch.id, this.d.cur && this.d.cur.rect, this.d.cur && this.d.cur.fill);
};
Live.prototype.endWhenPlayed = function () {
    this.log('the event ended');
    const t = setInterval(() => this.d.guard(() => {
        if (!this.alive()) { clearInterval(t); return; }
        if (this.waiting) { clearInterval(t); this.d.stop('ended').catch((e) => this.log('stop: ' + e)); }
    }), 1000);
};
Live.prototype.fail = function (msg) {
    if (!this.alive()) return undefined;
    return this.d.failPlayback(msg);
};
Live.prototype.close = async function () {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    if (this.tickWait) { const w = this.tickWait; this.tickWait = null; w(); }
    const f = this.fetcher;
    this.fetcher = null;
    if (f) {
        await new Promise((resolve) => {
            const t = setTimeout(() => { try { f.kill('SIGKILL'); } catch (e) { /* gone */ } }, 3000);
            f.on('exit', () => { clearTimeout(t); resolve(); });
            if (f.exitCode !== null || f.signalCode !== null) { clearTimeout(t); resolve(); }
            try { f.stdin.end('stop\n'); } catch (e) { /* gone */ }
            try { f.kill('SIGTERM'); } catch (e) { /* gone */ }
        });
    }
};

module.exports = { Live, FILE_RE };
