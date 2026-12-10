'use strict';
/**
 * Audio probe for live TV (0.7.0): can the car's MediaPlayer play sound that has no end yet? playFile has only been
 * seen with a whole .m4a (RideTube's head file), and a live channel never ends. Three tries, one per run:
 *
 *   adts  cache/.probe/probe.aac: raw AAC (ADTS, no length in a header), its frames appended as time passes
 *   ts    cache/.probe/probe.ts:  MPEG-TS, its 188-byte packets appended as time passes
 *   http  http://127.0.0.1:<port>/probe.aac, served by this process at the sound's own pace, with no length
 *
 * Each run: the first LEAD_MS of a 60 s tone are there when playFile is called, the rest comes in real time (always
 * LEAD_MS ahead), then TAIL_MS more of listening. The tone rises one step every 5 s and beeps once a second, so the
 * ear can tell too: two steps only = the player stopped at what it first saw. Everything the player says (times,
 * states, errors) and every http request (with its headers) is logged; the result goes to the app as ev probe.
 *
 * The tone files (probe.aac, probe.ts) are made by build.sh with ffmpeg; nothing from AntenaPlay is played.
 *
 *   const p = new Probe({ kind, audio, log, emit, dir, src }); await p.run();   // the daemon forwards the player's
 *   p.time(v); p.state(v); p.error(v);                                          // events while it runs; p.cancel()
 */
const fs = require('fs'), path = require('path'), http = require('http');

// round 1 (0.7.0): adts, ts, http. Round 2 (0.7.1, after all three stopped at the first 6 s on the car): adts_big /
// ts_big (the same, the file made BIG_BYTES long first, sparse, the sound written ahead of the player), http_len (a
// Content-Length of BIG_BYTES and Range answered), chain (two whole 20 s files, the second given at the first's end:
// the gap measured)
const KINDS = ['adts', 'ts', 'http', 'adts_big', 'ts_big', 'http_len', 'chain'];
const BIG_BYTES = 200 << 20;
const PIECE_MS = 20000;
const base = (kind) => (/^ts/.test(kind) ? 'ts' : 'adts');
const LEN_MS = 60000;
const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

// a buffer of ADTS frames -> {ends: the byte offset after each whole frame, rate}; stops at the first bad header
function adtsFrames(buf) {
    const ends = [];
    let i = 0, rate = 0;
    while (i + 7 <= buf.length && buf[i] === 0xff && (buf[i + 1] & 0xf6) === 0xf0) {
        const len = ((buf[i + 3] & 3) << 11) | (buf[i + 4] << 3) | (buf[i + 5] >> 5);
        if (len < 7 || i + len > buf.length) break;
        if (!rate) rate = RATES[(buf[i + 2] >> 2) & 15] || 0;
        i += len;
        ends.push(i);
    }
    return { ends: ends, rate: rate };
}
// the source's bytes and how many of them cover the first ms: whole ADTS frames (1024 samples each), or whole TS
// packets in proportion to the length (the tone is lenMs long)
function cutter(kind, buf, lenMs) {
    lenMs = lenMs || LEN_MS;
    if (base(kind) === 'ts') {
        const packets = Math.floor(buf.length / 188);
        if (!packets || buf[0] !== 0x47) throw new Error('probe.ts: not MPEG-TS');
        return (ms) => Math.min(packets, Math.ceil(packets * Math.max(0, ms) / lenMs)) * 188;
    }
    const f = adtsFrames(buf);
    if (!f.ends.length || !f.rate) throw new Error('probe.aac: no ADTS frames');
    return (ms) => {
        const n = Math.min(f.ends.length, Math.ceil(Math.max(0, ms) * f.rate / 1024 / 1000));
        return n ? f.ends[n - 1] : 0;
    };
}

function Probe(o) {
    this.o = Object.assign({ leadMs: 6000, tailMs: 12000, stepMs: 250, logEveryMs: 2000, lenMs: LEN_MS, followMs: 8000 }, o);   // (tests: shorter)
    this.kind = o.kind;
    this.cancelled = false;
    this.ticks = 0;
    this.maxElapsed = 0;
    this.totals = [];      // the distinct totals the player told (a total that grows: it read the file again)
    this.states = [];
    this.errors = [];
    this.requests = [];    // http: what asked, with which headers
    this.sentBytes = 0;    // http: all that went out to the player
    this.lastLog = 0;
    this.firstTickAt = null;
    this.piece = 1;        // chain: the piece playing
    this.lastTickAt = 0;
    this.lastElapsed = 0;
    this.gap = null;       // chain: {fromStop, fromLastTick} ms to the second piece's first time
    this.stopAt = null;
    this.second = 0;       // chain: how far the second piece played
}
Probe.prototype.log = function (m) { this.o.log('probe ' + this.kind + ': ' + m); };
Probe.prototype.say = function (text, extra) { this.o.emit(Object.assign({ ev: 'probe', kind: this.kind, text: text }, extra || {})); };
Probe.prototype.time = function (v) {
    if (!v || typeof v.elapsed !== 'number') return;
    this.ticks++;
    const t = Date.now();
    if (this.piece === 2) {
        if (this.gap === null && v.total > 1 && v.elapsed < 5000) {   // (not a late time of the first piece)
            this.gap = { fromStop: this.stopAt ? t - this.stopAt : null, fromLastTick: t - this.lastTickAt, fromSwitch: t - this.switchAt };
            this.log('second piece: first time ' + JSON.stringify(v) + ', gap ' + JSON.stringify(this.gap));
        }
        if (v.elapsed > this.second) this.second = v.elapsed;
    } else if (v.total > 1 && v.elapsed > this.lastElapsed) { this.lastTickAt = t; this.lastElapsed = v.elapsed; }   // (moving times only)
    if (this.firstTickAt === null) { this.firstTickAt = Date.now(); this.log('first time ' + JSON.stringify(v)); }
    if (v.elapsed > this.maxElapsed) this.maxElapsed = v.elapsed;
    if (typeof v.total === 'number' && this.totals.indexOf(v.total) < 0 && this.totals.length < 40) {
        this.totals.push(v.total);
        if (this.totals.length > 1) this.log('total now ' + v.total);
    }
    const now = Date.now();
    if (now - this.lastLog >= this.o.logEveryMs) {
        this.lastLog = now;
        this.log('time ' + v.elapsed + ' / ' + v.total);
        this.say(Math.round(v.elapsed / 1000) + ' s');
    }
};
Probe.prototype.state = function (v) {
    this.log('state ' + JSON.stringify(v));
    if (this.kind === 'chain' && this.piece === 1 && String(v) === 'PLAYER_STATE_STOP' && this.ticks && this.stopAt === null) { this.stopAt = Date.now(); this.next(); }
    if (this.states.length < 40) this.states.push(String(v));
};
Probe.prototype.error = function (v) {
    this.log('error ' + JSON.stringify(v));
    if (this.errors.length < 20) this.errors.push(JSON.stringify(v));
};
Probe.prototype.cancel = function () { this.cancelled = true; };
// chain: the second piece on the same connection (Audio.replay: playFile again), once
Probe.prototype.next = function () {
    if (this.piece !== 1 || !this.pieceB) return;
    this.piece = 2;
    this.switchAt = Date.now();
    this.log('second piece ' + this.pieceB + (this.stopAt ? '' : ' (no STOP seen: the times stopped)'));
    this.o.audio.replay(this.pieceB).catch((e) => { this.log('second piece refused: ' + e.message); this.errors.push('second: ' + e.message); });
};

// http: one answer per request, the tone from its start at its own pace (LEAD_MS at once), no Content-Length
Probe.prototype.serve = function (buf, cut) {
    return new Promise((resolve, reject) => {
        const srv = http.createServer((req, res) => {
            const r = { method: req.method, url: req.url, headers: req.headers };
            if (this.requests.length < 20) this.requests.push(r);
            this.log('http request ' + JSON.stringify(r));
            if (req.url !== '/probe.aac') { res.writeHead(404); res.end(); return; }
            const len = this.kind === 'http_len';
            // http_len: a long file (BIG_BYTES), a Range from its start byte (206); the bytes there as the tone
            // reaches them (one clock for every request: the probe's start), past the tone the answer waits open
            const m = len && /^bytes=(\d+)-/.exec(String(req.headers.range || ''));
            const from = m ? Math.min(Number(m[1]), BIG_BYTES - 1) : 0;
            const head = { 'Content-Type': 'audio/aac', 'Cache-Control': 'no-cache' };
            if (len) Object.assign(head, { 'Accept-Ranges': 'bytes', 'Content-Length': String(BIG_BYTES - from) }, m ? { 'Content-Range': 'bytes ' + from + '-' + (BIG_BYTES - 1) + '/' + BIG_BYTES } : {});
            res.writeHead(m ? 206 : 200, head);
            if (req.method === 'HEAD') { res.end(); return; }
            const t0 = len ? this.startAt : Date.now();
            let sent = from;
            const pump = () => {
                if (this.cancelled || res.finished) { clearInterval(iv); if (!res.finished) res.end(); return; }
                const upto = cut(Date.now() - t0 + this.o.leadMs);
                if (upto > sent) { res.write(buf.slice(sent, upto)); this.sentBytes += upto - sent; sent = upto; }
                if (sent >= buf.length && !len) { clearInterval(iv); res.end(); this.log('http: all sent'); }
            };
            const iv = setInterval(pump, this.o.stepMs);
            req.on('close', () => { clearInterval(iv); this.log('http: the player closed after ' + sent + ' bytes'); });
            pump();
        });
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
};

// -> {ok, text, ...}: never rejects
Probe.prototype.run = async function () {
    const o = this.o, kind = this.kind;
    const srcFile = path.join(o.src, base(kind) === 'ts' ? 'probe.ts' : 'probe.aac');
    let srv = null, fd = null, target, timer = null;
    const t0 = this.startAt = Date.now();
    const files = [];
    try {
        const buf = fs.readFileSync(srcFile);
        const cut = cutter(kind, buf, o.lenMs);
        const mkdir = () => {
            if (!fs.existsSync(o.dir)) fs.mkdirSync(o.dir, 0o711);
            fs.chmodSync(o.dir, 0o711);   // the player (not root) reads the file in it
        };
        if (/^http/.test(kind)) {
            srv = await this.serve(buf, cut);
            target = 'http://127.0.0.1:' + srv.address().port + '/probe.aac';
        } else if (kind === 'chain') {
            mkdir();
            const p = o.pieceMs || PIECE_MS, a = cut(p), b = cut(2 * p);
            [['probe1.aac', 0, a], ['probe2.aac', a, b]].forEach(([n, x, y]) => {
                const f = path.join(o.dir, n);
                fs.writeFileSync(f, buf.slice(x, y), { mode: 0o644 });
                fs.chmodSync(f, 0o644);
                files.push(f);
            });
            target = files[0];
            this.pieceB = files[1];
        } else {
            mkdir();
            target = path.join(o.dir, base(kind) === 'ts' ? 'probe.ts' : 'probe.aac');
            files.push(target);
            try { fs.unlinkSync(target); } catch (e) { /* none */ }
            fd = fs.openSync(target, 'w', 0o644);
            fs.fchmodSync(fd, 0o644);
            if (/_big$/.test(kind)) fs.ftruncateSync(fd, o.bigBytes || BIG_BYTES);   // long from the start (sparse: no room taken)
            let written = cut(o.leadMs);
            fs.writeSync(fd, buf, 0, written, 0);
            const startAt = Date.now();
            timer = setInterval(() => {
                const upto = cut(Date.now() - startAt + o.leadMs);
                if (upto > written) { fs.writeSync(fd, buf, written, upto - written, written); written = upto; }
                if (written >= buf.length) { clearInterval(timer); timer = null; this.log('file complete (' + written + ' bytes)'); }
            }, o.stepMs);
        }
        this.log('playFile ' + target);
        this.say('start');
        try {
            await o.audio.play(target);
        } catch (e) {
            this.log('refused: ' + e.message);
            return this.end({ ok: false, text: 'playFile refused: ' + e.message });
        }
        const until = t0 + (kind === 'chain' ? 2 * (o.pieceMs || PIECE_MS) + 3000 : o.lenMs) + o.tailMs;
        while (!this.cancelled && Date.now() < until) {
            await new Promise((r) => setTimeout(r, 200));
            // chain: no STOP from the player, but its times stopped near the first piece's end: the second one now
            if (kind === 'chain' && this.piece === 1 && this.lastElapsed > (o.pieceMs || PIECE_MS) - 3000 && Date.now() - this.lastTickAt > (o.stallMs || 1500)) this.next();
        }
        if (this.cancelled) return this.end({ ok: false, text: 'cancelled' });
        const lead = o.leadMs, s = (ms) => Math.round(ms / 1000) + ' s';
        if (kind === 'chain') {
            if (!this.ticks) return this.end({ ok: false, text: 'no time from the player' });
            if (this.piece === 1) return this.end({ ok: false, text: 'the first piece never ended (' + s(this.maxElapsed) + ')' });
            if (this.gap === null) return this.end({ ok: false, text: 'the second piece did not play' + (this.errors.length ? ': ' + this.errors[this.errors.length - 1] : '') });
            const g = this.gap.fromLastTick;
            return this.end({ ok: this.second > 5000, text: 'gap ' + g + ' ms between pieces' + (this.gap.fromStop !== null ? ' (STOP to sound ' + this.gap.fromStop + ' ms)' : '') + ', the second played ' + s(this.second), gap: this.gap });
        }
        if (!this.ticks) return this.end({ ok: false, text: 'no time from the player' + (this.errors.length ? ': ' + this.errors[0] : '') });
        if (this.maxElapsed > lead + o.followMs) return this.end({ ok: true, text: 'kept playing: ' + s(this.maxElapsed) + ' (the first part was ' + s(lead) + ')' });
        return this.end({ ok: false, text: 'stopped at ' + s(this.maxElapsed) + ' (the first part was ' + s(lead) + ')' });
    } catch (e) {
        this.log('failed: ' + (e && e.stack || e));
        return this.end({ ok: false, text: 'failed: ' + (e && e.message || e) });
    } finally {
        if (timer) clearInterval(timer);
        if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* closed */ } }
        await o.audio.release().catch((e) => this.log('release: ' + e));
        if (srv) srv.close();
        files.forEach((f) => { try { fs.unlinkSync(f); } catch (e) { /* gone */ } });
    }
};
Probe.prototype.end = function (r) {
    // http: on the screen too, whether the player asked at all (round 1 on the car: a time of 0 s and no sound)
    if (/^http/.test(this.kind) && r.text !== 'cancelled') {
        r.text += this.requests.length ? ' · http: ' + this.requests.length + (this.requests.length === 1 ? ' request, ' : ' requests, ') + Math.round(this.sentBytes / 1024) + ' KB sent'
            : ' · http: the player never asked';
    }
    const out = Object.assign(r, { ticks: this.ticks, maxElapsed: this.maxElapsed, totals: this.totals, states: this.states.slice(0, 12),
        errors: this.errors.slice(0, 5), requests: this.requests.length, sentBytes: this.sentBytes });
    this.log('result ' + JSON.stringify(out));
    this.say(r.text, { done: true, ok: r.ok });
    return out;
};

module.exports = { Probe: Probe, KINDS: KINDS, adtsFrames: adtsFrames, cutter: cutter, LEN_MS: LEN_MS, BIG_BYTES: BIG_BYTES };
