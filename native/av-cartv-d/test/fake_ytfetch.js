#!/usr/bin/env node
'use strict';
// stands in for ytfetch.py in test_ytd.js: argv = [ctl, 'fetch', '--cache-dir', c, ('--info', f,) '--', id, dir]. Logs its argv, env,
// cwd, uid to <ctl>.log, writes the files as ytfetch.py does, then waits for <ctl> to say done or error.
// <ctl> at start: "fail" = an error before audio is ready ("err:<msg>": that one; "gone": a refused video; "vp9": "vp9: ..." unless --avc1); "head" = audio_head (60 s) before the video, audio_ready
// after it; "hold" = audio_head, audio_ready only once <ctl> says "full" or "done"; "dead" = an error before audio is ready, and
// one running dies at it too ("error": only one running); else audio_ready, no head.
// serve: says warm, then runs the argv list read as the FIRST LINE of stdin (logged with served: true; stdin may stay open after it). extract: makes <dir>'s folder (as ytfetch.py does), writes <dir> = info.json.
// update: logs its argv to <ctl>.update.log; <ctl>.update says what it finds: "new:<version>" (writes pyz/<version>/ytdlp.pyz
// and pyz/current.json in its --cache-dir, as ytfetch.py does), "same" (nothing newer) or "fail".
// WP8 --stream A,B [--video-dir V]: says {ev:stream, dir, stored, from_ms (--start-ms or 0), behind_ms 45000 (<ctl>.behind: that),
// fragment, fragments...} after meta and writes index.bin / video.h264* in V, or in <dir>/win when there is no V or <ctl> says
// "flashwin" at start; when <ctl> says "spill" at start, {ev:spill, dir} and the whole video in <dir>. The audio and meta.json always
// go in <dir>. Its video events' ms start at from_ms (a spill: 0) (+5000, +12000). --video-only: no audio steps or files. Every stdin line after
// the job (the daemon's "pos <ms>") is appended to <ctl>.stdin (emptied when a job starts). <ctl> "trim" while running: one
// {ev:trim, ms:30000, bytes:1048576}. A done ends the process even with stdin open. <ctl>.slow: SIGTERM exits only after that many ms.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const ctl = process.argv[2];
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
if (process.argv[3] === 'serve') {
    say({ ev: 'warm' });
    let first = true;
    readline.createInterface({ input: process.stdin }).on('line', (l) => {
        if (first) { first = false; if (l.trim()) run(JSON.parse(l), true); } else stdinLine(l);
    });
} else run(process.argv.slice(3), false);
function stdinLine(l) { fs.appendFileSync(ctl + '.stdin', l + '\n'); }

// apfetch.py catalog / session / login: argv appended to <ctl>.ap (never <ctl>.log: no fetch); search "offline" fails
function apJob(args) {
    fs.appendFileSync(ctl + '.ap', JSON.stringify({ argv: args }) + '\n');
    const pos = args.slice(args.indexOf('--') + 1);
    if (args[0] === 'session') return say({ ev: 'session', signed_in: false });
    if (args[0] === 'login') { say({ ev: 'error', msg: 'login: wrong email or password, or the site asks for a check this cannot do' }); return process.exit(1); }
    if (pos[0] === 'search' && pos[1] === 'offline') { say({ ev: 'error', msg: 'catalog offline: [Errno 101] Network is unreachable' }); return process.exit(1); }
    const q = pos[1] || '', img = 'https://assets.antenaplay.ro/t/';
    if (pos[0] === 'search') {
        return say({ ev: 'catalog', kind: 'search', arg: q, data: {
            shows: [{ kind: 'show', id: '42', title: 'Show ' + q, url: '/show-' + q, img: img + 's42.jpg', date: null }],
            episodes: [{ kind: 'episode', id: 'EEEEEEEEEE1', title: 'Ep ' + q, url: '/show-' + q + '/ep-1', img: img + 'e1.png', date: '07.12.2026' }] } });
    }
    if (pos[0] === 'explore') return say({ ev: 'catalog', kind: 'explore', arg: q, data: [] });
    return say({ ev: 'catalog', kind: pos[0], arg: q, data: { id: null, title: '', url: q, pages: 1, episodes: [] } });
}

function run(args, served) {
if (['catalog', 'session', 'login'].indexOf(args[0]) >= 0) return apJob(args);
// the AntenaPlay session's --cookies <file> (spawnJob adds it to fetch/extract): checked in test_apdaemon.js, dropped here
const ck = args.indexOf('--cookies');
if (ck >= 0 && ck < args.indexOf('--')) args = args.slice(0, ck).concat(args.slice(ck + 2));
if (args[0] === 'update') return update(args);
const id = args[args.length - 2];
let dir = args[args.length - 1];
if (args[0] === 'extract') {
    fs.writeFileSync(ctl + '.extract', JSON.stringify({ argv: args, served: served }));
    setTimeout(() => { fs.mkdirSync(path.dirname(dir), { recursive: true }); fs.writeFileSync(dir, JSON.stringify({ id: id })); say({ ev: 'info', id: id }); }, 150);
    return;
}
const mode = () => { try { return fs.readFileSync(ctl, 'utf8').trim(); } catch (e) { return ''; } };
const argOf = (n) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : undefined);
const stream = args.indexOf('--stream') >= 0, videoOnly = args.indexOf('--video-only') >= 0;
const start = mode(), withHead = (start === 'head' || start === 'hold') && !videoOnly, spill = stream && start === 'spill';
const fromMs = spill ? 0 : Number(argOf('--start-ms')) || 0;   // a spill fetches the whole video, from 0
fs.writeFileSync(ctl + '.log', JSON.stringify({ argv: [ctl].concat(args), served: served, env: Object.keys(process.env), cwd: process.cwd(), uid: process.getuid(), pid: process.pid }));
fs.writeFileSync(ctl + '.stdin', '');
const ram = stream && !spill && start !== 'flashwin' ? argOf('--video-dir') : undefined;
const vdir = !stream || spill ? dir : ram || path.join(dir, 'win');
let behind = 45000;
try { behind = Number(fs.readFileSync(ctl + '.behind', 'utf8')) || behind; } catch (e) { /* default */ }
try { const slow = Number(fs.readFileSync(ctl + '.slow', 'utf8')); if (slow > 0) process.on('SIGTERM', () => setTimeout(() => process.exit(143), slow)); } catch (e) { /* plain */ }
if (spill) say({ ev: 'spill', why: 'test', dir: dir });
if (stream && !served) readline.createInterface({ input: process.stdin }).on('line', stdinLine);   // (serve mode reads them already)
let full = videoOnly, trimmed = false;
const audioReady = () => { full = true; fs.renameSync(path.join(dir, 'audio.m4a.part'), path.join(dir, 'audio.m4a')); say({ ev: 'audio_ready', bytes: 1 }); };
const failStart = () => { if (start === 'fail') { say({ ev: 'error', msg: 'boom' }); process.exit(1); } if (start === 'dead') { say({ ev: 'error', msg: 'HTTP 403' }); process.exit(1); } if (start === 'gone') { say({ ev: 'error', msg: 'Video unavailable' }); process.exit(1); } if (start.indexOf('err:') === 0) { say({ ev: 'error', msg: start.slice(4) }); process.exit(1); } if (start === 'vp9' && args.indexOf('--avc1') < 0) { say({ ev: 'error', msg: 'vp9: laced block' }); process.exit(1); } };
const steps = [
    () => { fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id: id, title: 'Fetched ' + id, channel: 'C', duration_s: 600 })); say({ ev: 'meta', title: 'Fetched ' + id, duration_s: 600 }); }
];
if (stream && !spill) steps.push(() => { failStart(); if (!fs.existsSync(vdir)) fs.mkdirSync(vdir); say({ ev: 'stream', ahead_ms: 120000, behind_ms: behind, need: 5000000, video_bytes: 20000000, from_ms: fromMs, fragment: Math.floor(fromMs / 4000) + 1, fragments: 150, dir: vdir, stored: ram ? 'ram' : 'flash', codec: 'h264' }); });
if (!videoOnly) steps.push(
    () => { failStart(); fs.writeFileSync(path.join(dir, 'audio.m4a.part'), 'a'); say({ ev: 'audio', pct: 50 }); },
    () => { if (withHead) { fs.writeFileSync(path.join(dir, 'audio.head.m4a'), 'h'); say({ ev: 'audio_head', ms: 60000, bytes: 1 }); } else audioReady(); });
else steps.push(failStart);
steps.push(
    () => { fs.writeFileSync(path.join(vdir, 'index.bin'), 'i'); fs.writeFileSync(path.join(vdir, 'video.h264.part'), 'v'); say({ ev: 'video', ms: fromMs + 5000, frames: 150, bytes: 1, pct: 8 }); },
    () => say({ ev: 'video', ms: fromMs + 12000, frames: 360, bytes: 2, pct: 20 }));
let i = 0;
const t = setInterval(() => {
    if (i < steps.length) return steps[i++]();
    const m = mode();
    if (!full && (start === 'head' || m === 'full' || m === 'done')) audioReady();
    if (m === 'trim' && !trimmed) { trimmed = true; say({ ev: 'trim', ms: 30000, bytes: 1048576 }); }
    if (m === 'done') { fs.renameSync(path.join(vdir, 'video.h264.part'), path.join(vdir, 'video.h264')); say({ ev: 'done' }); clearInterval(t); process.stdin.destroy(); }
    if (m === 'error' || m === 'dead') { say({ ev: 'error', msg: 'HTTP 403' }); process.exit(1); }
    return undefined;
}, 60);
}

function update(args) {
    fs.writeFileSync(ctl + '.update.log', JSON.stringify({ argv: [ctl].concat(args), env: Object.keys(process.env), uid: process.getuid() }));
    let what = '';
    try { what = fs.readFileSync(ctl + '.update', 'utf8').trim(); } catch (e) { /* none */ }
    const root = path.join(args[args.indexOf('--cache-dir') + 1], 'pyz');
    if (what.indexOf('new:') === 0) {
        const v = what.slice(4), pyz = path.join(root, v, 'ytdlp.pyz');
        fs.mkdirSync(path.dirname(pyz), { recursive: true });
        fs.writeFileSync(pyz, 'zip');
        fs.writeFileSync(path.join(root, 'current.json'), JSON.stringify({ version: v, pyz: pyz, sha256: '00' }));
        return say({ ev: 'ytdlp', state: 'updated', version: v, bundled: '2026.10.26' });
    }
    if (what === 'same') return say({ ev: 'ytdlp', state: 'current', version: '2026.10.26', bundled: '2026.10.26' });
    say({ ev: 'error', msg: 'yt-dlp releases: offline' });
    return process.exit(1);
}
