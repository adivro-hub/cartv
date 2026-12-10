'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * remote.js - the phone remote (0.4.1, cap remote): a passenger's phone on the car's own Wi-Fi hotspot opens a page
 * served by the car and sends a YouTube link (played) or a search to the RideTube app. Nothing is hosted outside the
 * car. Node 8. The design follows the MGU Store's phone page (mgu-updater js/web.js, GPL-3.0-or-later), reimplemented.
 *
 * In the daemon (root):  const rc = new Remote(opts, hooks)
 *   rc.set(true, lang)  a new 128-bit token; the phone page in lang (one of LANGS: the app's own language, else en); remote.sock (<web uid>:root 0600); the HTTP child as the web uid; the firewall
 *                  rule. While on, `remote` is said again whenever the URL or the time left changes.
 *   rc.set(false)  the child stopped, remote.sock removed, the rule removed. rc.set(<not a bool>): only says the state.
 *   rc.off(why)    the same, from the daemon: the app went away, the time ran out, the child died
 *   rc.cleanup()   at start: a rule an earlier run left is removed.    rc.close(): at exit, as off, the rule removed
 *   hooks: log(line), emit(ev) (to the app), hasApp(), shared() (ctl.sock open to every app), uid() (the web uid,
 *   throws when there is none), status() ({state, id, title, elapsed, total}), idRe (ytd.js's ID_RE)
 *   The app gets {"ev":"remote","on","url","expires"} (url: http://<hotspot address>:<port>/#<token>, null while the
 *   hotspot has no address; expires: seconds left; "error" when it could not be turned on) and, per phone action,
 *   {"ev":"remote_do","do":"search","q"} or {"ev":"remote_do","do":"play","id"}: the app carries it out itself.
 *
 * remote.sock (the child is its only client): JSON lines, at most 4 KiB each.
 *   child -> root: {"rid":n,"cmd":"search","q"} | {"rid":n,"cmd":"play","id"} | {"rid":n,"cmd":"status"} | {"rid":n,"cmd":"gemini_key","key"}
 *                  | {"rid":n,"cmd":"ap_login","email","password"} (hooks.apLogin: apfetch.py login, the password on its stdin)
 *                  | {"rid":n,"cmd":"jf_login","server","user","password"} (0.10.0, hooks.jfLogin: apfetch.py jf login, the same way)
 *   root -> child: {"rid":n,"ok":true} | {"rid":n,"error"} | {"rid":n,"status":{state,id,title,elapsed,total}}
 *   Those four only: root checks the id (ID_RE) and the query again, and nothing else reaches it (never ctl.sock's
 *   commands: auth, sign_out, feed, positions, send_logs...).
 *
 * The child: `node remote.js serve` as the web uid (no groups, env {}, cwd /), exits when its stdin closes.
 *   stdin:  {"token","port","sock","page","strings","lang"} first, then {"addr":"<ipv4>"|null} when the hotspot's address changes
 *   stdout: {"listening":["127.0.0.1",..],"error"} and {"log":"<line>"}
 *   It listens on 127.0.0.1 and on the hotspot interface's (wlan_bridge) IPv4 address while there is one.
 *   GET / is the page (remote.html, no external assets). With "Authorization: Bearer <token>" (constant-time compare):
 *     GET  /api/status          {state, id, title, elapsed, total}
 *     POST /api/login {"email","password"}   the AntenaPlay account: the car signs in itself and keeps only the session's
 *                               cookies; the password is never logged or stored. 5 wrong ones: refused until the remote is off
 *     POST /api/xt_login {"server","user","password"}   CarTV: an Xtream Codes account (hooks.xtLogin: apfetch.py xt login)
 *     POST /api/jf_login {"server","user","password"}   0.10.0, the user's Jellyfin server: the car keeps only its token;
                               5 wrong ones: refused until the remote is off (one count with /api/login's)
     POST /api/send {"text"}   JSON only, 16 KiB at most: a YouTube video link -> play its id; another link -> 400;
 *                               a Gemini API key (AIza...) -> saved for the video summary; any other text -> a search (at most 200 characters)
 *     0.9.0, a video from the phone (the daemon's hooks uploadBegin / uploadDone / uploadAbort / uploadDir; ytd.js imports it):
 *     POST /api/upload/start {"name","size"}   -> {"file": token}: root checked the size against the free space
 *     PUT  /api/upload/thumb?f=<token>          exactly 230400 bytes, the video's 320x180 RGBA picture (optional)
 *     PUT  /api/upload/data?f=<token>           the file itself, at most the size announced: <uploadDir>/<token>.part,
 *                               then upload_done (root opens it and starts the import); a broken one: upload_abort
 *     /api/status carries `upload` {state: receiving|importing|done|failed, title, pct, error, rotation} or null.
 *   The right token always passes. An address with 10 wrong tokens gets 429 for anything else until the remote is
 *   turned off (the next one has a new token anyway). Root refuses a phone action less than 1 s after the last one.
 *   Every word the phone shows is an English key of remote-strings.json, shown in the page's language.
 *
 * Firewall: the unit's input chain (table ip filter) drops what it does not accept. While on and while the child holds
 * the port on the hotspot address, one rule at its top accepts the port from the hotspot interface, tagged with a
 * comment; every on, off, start and exit removes tagged rules first, and it is checked every 30 s (a ruleset reload
 * removes it). A removal that fails (nft busy, timed out) is tried again every 5 s until it works. Replies leave through the output chain's established
 * accept. `nft`, as the Store's phone page on the same units.
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const url = require('url');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const cp = require('child_process');

const TAG = 'av-cartv-d-remote';
const ID_RE = /^[A-Za-z0-9_-]{11}$/;   // ytd.js's ID_RE (root checks again with that one)
const TOKEN_RE = /^Bearer ([0-9a-f]{32})$/;
const IFACE_RE = /^[A-Za-z0-9_.-]{1,15}$/;
const GEMINI_KEY_RE = /^AIza[0-9A-Za-z_-]{35}$/;   // a Gemini API key pasted on the phone: saved for the video summary, never searched
const UP_TOKEN_RE = /^[0-9a-f]{16}$/, THUMB_BYTES = 230400, UP_NAME_MAX = 300;
// the daemon's answers to upload_begin / upload_done (ytd.js), here so the phone page's words cover them
const UP_ANSWERS = {
    busy: { error: 'Another video is on its way: wait for it' },
    importing: { error: 'The car is still preparing the last video: wait for it' },
    choose: { error: 'Choose a video' },
    big: { error: 'The video is too big for the car' },
    space: { error: 'Not enough space on the car' },
    cannot: { error: 'The car could not take the video' },
    again: { error: 'Send the video again' },
    whole: { error: 'The video did not arrive whole: send it again' }
};
const Q_MAX = 200, TEXT_MAX = 2048, BODY_MAX = 16 * 1024, LINE_MAX = 4096, FAIL_MAX = 10;
// LOGIN_MS: a login waits for the site (apfetch.py login: two pages and a check); ADD_MS: a source the car checks (tvfetch.py probe, 30 s at most)
const ASK_MS = 5000, LOGIN_MS = 45000, ADD_MS = 40000;
const LANGS = ['en', 'ro'];   // AntenaPlay's: Romanian, English for the keys
// the phone's AntenaPlay login: an address-like email, a password; refused after LOGIN_FAILS wrong ones until the remote is off
const EMAIL_RE = /^[^\s@\x00-\x1f]{1,100}@[^\s@\x00-\x1f]{1,100}$/, PW_MAX = 200, LOGIN_FAILS = 5;
// a Jellyfin server's address as typed: [http(s)://]host[:port], nothing after (apjf.py checks it again)
const JF_SERVER_RE = /^(?:https?:\/\/)?[A-Za-z0-9.-]{1,200}(?::\d{1,5})?\/?$/;
const XT_SERVER_RE = JF_SERVER_RE;   // an Xtream Codes server: the same shape (apxt.py checks it again)
// the hosts a pasted link may name, and the paths that carry a video id
const HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtube-nocookie.com', 'youtube-nocookie.com'];
const ID_PATHS = ['shorts', 'live', 'embed', 'v'];

function defaults(o) {
    return {
        remoteSock: '/run/av-cartv-d/remote.sock',
        remotePort: 8474,                 // (the Store's phone page has 8470)
        remoteIface: 'wlan_bridge',       // the car's own hotspot
        remoteMs: 60 * 60000,             // off by itself this long after it was turned on or last used
        remotePollMs: 5000,               // the hotspot's address looked at this often
        remoteRuleMs: 30000,              // the firewall rule checked this often
        remoteRetryMs: 5000,              // a failed rule removal tried again this often
        remoteActMs: 1000,                // phone actions at most this often
        nft: ['nft'],
        remoteCmd: [process.execPath, __filename, 'serve'],
        remotePage: path.join(__dirname, 'remote.html'),
        remoteStrings: path.join(__dirname, 'remote-strings.json'),
        interfaces: () => os.networkInterfaces()
    };
}

// a search as typed: control characters, zero-width and direction marks (it ends up in the HMI's recent-search labels)
// and runs of spaces made one space; null when empty or too long
function cleanQuery(q) {
    if (typeof q !== 'string') return null;
    const s = q.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g, ' ').replace(/\s+/g, ' ').trim();
    return s && s.length <= Q_MAX ? s : null;
}
// what a pasted text is: undefined (no web link: a search), null (a link, but to no YouTube video) or the video id.
// The first http(s) link in the text counts (a phone's share text may put words around it); a YouTube host typed
// without the scheme too
function parseLink(text) {
    const s = String(text || '').trim();
    const m = /https?:\/\/\S+/i.exec(s);
    const bare = /^((www|m|music)\.)?(youtube\.com|youtu\.be|youtube-nocookie\.com)(\/|$)/i.test(s) ? 'https://' + s.split(/\s/)[0] : null;
    if (!m && !bare) return undefined;   // words (another scheme too: only searched for, never opened)
    let u;
    try { u = url.parse(m ? m[0] : bare, true); } catch (e) { return null; }
    const host = String(u.hostname || '').toLowerCase(), p = String(u.pathname || '').split('/').filter(Boolean);
    if (HOSTS.indexOf(host) < 0) return null;
    const id = host === 'youtu.be' ? p[0] : p[0] === 'watch' ? u.query.v : ID_PATHS.indexOf(p[0]) >= 0 ? p[1] : undefined;
    return typeof id === 'string' && ID_RE.test(id) ? id : null;
}
// one line of a less trusted process for root's log: printable, short
const clip = (s) => String(s).replace(/[^\x20-\x7e]/g, '?').slice(0, 200);

/* ---- in the daemon (root) ----------------------------------------------------------------------------------- */

function Remote(o, hooks) {
    this.o = Object.assign(defaults(), o || {});
    this.h = hooks;
    this.run = null;
    this.q = Promise.resolve();   // firewall changes, one at a time, in the order asked
    this.lastError = null;
}
Remote.prototype.nft = function (args) {
    const cmd = this.o.nft;
    return new Promise((resolve, reject) => {
        // 2 s: removal must fit in the daemon's 4 s exit
        cp.execFile(cmd[0], cmd.slice(1).concat(args), { timeout: 2000, maxBuffer: 1 << 20, env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } }, (err, out, errout) => {
            if (err) reject(new Error('nft ' + args.join(' ') + ': ' + String(errout || err.message).trim()));
            else resolve(String(out));
        });
    });
};
// the handles of our tagged rules in ip filter input; null when there is no such chain or no nft (no unit firewall
// here). Any other failure (nft busy, timed out) rejects: a rule may be there
Remote.prototype.handles = function () {
    return this.nft(['-a', 'list', 'chain', 'ip', 'filter', 'input']).then((out) => out.split('\n')
        .filter((l) => l.indexOf('comment "' + TAG + '"') >= 0)
        .map((l) => /# handle (\d+)\s*$/.exec(l)).filter(Boolean).map((m) => m[1]), (e) => {
        if (!/No such file or directory|ENOENT/.test(e.message)) throw e;
        if (e.message !== this.listError) this.h.log('remote: ' + e.message + ' (no rule needed or possible)');
        this.listError = e.message;
        return null;
    });
};
// a failure leaves the port maybe open: tried again until it works (while the remote is off: on, the rule is ensureRule's)
Remote.prototype.removeRules = function () {
    clearTimeout(this.retry);
    return this.handles().then((hs) => (hs || []).reduce((p, h) =>
        p.then(() => this.nft(['delete', 'rule', 'ip', 'filter', 'input', 'handle', h])), Promise.resolve()))
        .then(() => { this.removeError = null; }, (e) => {
            if (e.message !== this.removeError) this.h.log('remote: rule not removed, tried again: ' + e.message);
            this.removeError = e.message;
            this.retry = setTimeout(() => { if (!this.run) this.queued(() => this.removeRules()); }, this.o.remoteRetryMs);
            if (this.retry.unref) this.retry.unref();
        });
};
// F4: the port opened only while our child holds it on the hotspot address; else no rule
Remote.prototype.rule = function (r) {
    if (this.run !== r) return undefined;
    return r.addr && r.listening.indexOf(r.addr) >= 0 ? this.ensureRule(r.iface, r.port) : this.removeRules();
};
Remote.prototype.ensureRule = function (iface, port) {
    return this.handles().then((hs) => {
        if (!hs || hs.length) return undefined;   // no unit firewall here, or the rule is in
        return this.nft(['insert', 'rule', 'ip', 'filter', 'input', 'iifname', '"' + iface + '"',
            'tcp', 'dport', String(port), 'accept', 'comment', '"' + TAG + '"']);
    });
};
Remote.prototype.queued = function (fn) {
    this.q = this.q.then(fn, fn).catch((e) => this.h.log('remote: ' + e.message));
    return this.q;
};
// the interface's IPv4 address (Node 18.0-18.3 says family 4), null without one
Remote.prototype.addr = function (iface) {
    let list = [];
    try { list = this.o.interfaces()[iface] || []; } catch (e) { /* none */ }
    const a = list.filter((x) => (x.family === 'IPv4' || x.family === 4) && !x.internal)[0];
    return a ? a.address : null;
};
// {ev:'remote', on, url, expires}: url only once the child listens on the hotspot address root itself sees
Remote.prototype.state = function () {
    const r = this.run;
    if (!r) return Object.assign({ ev: 'remote', on: false, url: null, expires: 0 }, this.lastError ? { error: this.lastError } : {});
    const served = r.addr && r.listening.indexOf(r.addr) >= 0;
    return { ev: 'remote', on: true, url: served ? 'http://' + r.addr + ':' + r.port + '/#' + r.token : null,
        expires: Math.max(0, Math.round((r.until - Date.now()) / 1000)) };
};
Remote.prototype.say = function () { this.h.emit(this.state()); };

Remote.prototype.set = function (on, lang) {
    if (on !== true && on !== false) { this.say(); return this.q; }
    this.lastError = null;
    this.lang = LANGS.indexOf(lang) >= 0 ? lang : 'en';
    if (!on) {
        if (this.run) this.h.log('remote: off');
        this.stop();
        this.say();
        return this.queued(() => this.removeRules());
    }
    return this.start();
};
Remote.prototype.off = function (why) {
    if (!this.run) return this.q;
    this.h.log('remote: off (' + why + ')');
    this.stop();
    this.say();
    return this.queued(() => this.removeRules());
};
Remote.prototype.cleanup = function () { return this.queued(() => this.removeRules()); };
Remote.prototype.close = function () { this.stop(); clearTimeout(this.retry); return this.queued(() => this.removeRules()); };

Remote.prototype.start = function () {
    this.stop();   // on again: a new token, the old one dead
    const o = this.o, port = Number(o.remotePort), iface = String(o.remoteIface);
    const fail = (msg) => {
        this.h.log('remote: not on: ' + msg);
        this.lastError = msg;
        this.say();
        return this.queued(() => this.removeRules());
    };
    if (this.h.shared()) return fail('the control socket is open to every app');
    if (!IFACE_RE.test(iface) || !(port > 1023 && port < 65536)) return fail('bad interface or port');
    let uid;
    try { uid = this.h.uid(); } catch (e) { return fail(e.message); }
    if (!(uid > 0)) return fail('no web uid');
    const r = { token: crypto.randomBytes(16).toString('hex'), uid, port, iface, addr: null, listening: [], child: null,
        server: null, client: null, timers: [], expiry: null, until: 0, acted: 0 };
    this.run = r;
    try { this.listenSock(r); } catch (e) { this.stop(); return fail('remote.sock: ' + e.message); }
    r.addr = this.addr(iface);
    if (!this.spawn(r)) return this.q;
    r.timers.push(setInterval(() => {
        const a = this.addr(iface);
        if (a === r.addr) return;
        r.addr = a;
        this.send(r, { addr: a });
        this.say();
        this.queued(() => this.rule(r));
    }, o.remotePollMs));
    r.timers.push(setInterval(() => this.queued(() => this.rule(r)), o.remoteRuleMs));
    this.touch(r);
    this.h.log('remote: on, port ' + port + ' on ' + iface + (r.addr ? '' : ' (no address yet)'));
    return this.queued(() => this.removeRules()).then(() => this.queued(() => this.rule(r)));
};
// the time left starts again (turned on, a phone action)
Remote.prototype.touch = function (r) {
    clearTimeout(r.expiry);
    r.until = Date.now() + this.o.remoteMs;
    r.expiry = setTimeout(() => this.off('time is up'), this.o.remoteMs);
    this.say();
};
Remote.prototype.stop = function () {
    const r = this.run;
    this.run = null;
    if (!r) return;
    r.timers.forEach(clearInterval);
    clearTimeout(r.expiry);
    if (r.child) { try { r.child.stdin.end(); r.child.kill('SIGTERM'); } catch (e) { /* gone */ } }
    if (this.h.uploadAbort) { try { this.h.uploadAbort(); } catch (e) { this.h.log('remote: upload: ' + e.message); } }   // a video arriving: cut
    if (r.client) r.client.destroy();
    if (r.server) r.server.close();
    try { fs.unlinkSync(this.o.remoteSock); } catch (e) { /* none */ }
};

// remote.sock: created 0600 (umask: the bind itself is synchronous, so no other uid can connect in between), then
// handed to the web uid, as ctl.sock is to the app's
Remote.prototype.listenSock = function (r) {
    const sock = this.o.remoteSock;
    try { fs.unlinkSync(sock); } catch (e) { /* none */ }
    const server = net.createServer((c) => this.onPhone(r, c));
    server.on('error', (e) => { if (this.run === r) this.off('remote.sock: ' + e.message); });
    const old = process.umask(0o177);
    try { server.listen(sock); } finally { process.umask(old); }
    r.server = server;
    fs.chmodSync(sock, 0o600);
    fs.chownSync(sock, r.uid, 0);
};
Remote.prototype.onPhone = function (r, c) {
    if (this.run !== r) { c.destroy(); return; }
    if (r.client) r.client.destroy();   // one client: the child
    r.client = c;
    c.setEncoding('utf8');
    let buf = '';
    c.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (this.run !== r) return;
            if (line.length > LINE_MAX) { this.h.log('remote: remote.sock line too long'); c.destroy(); return; }
            try { this.onLine(r, c, line); } catch (e) { this.h.log('remote: ' + e.message); }
        }
        if (buf.length > LINE_MAX) { this.h.log('remote: remote.sock line too long'); c.destroy(); }
    });
    c.on('error', () => { /* close follows */ });
    c.on('close', () => { if (r.client === c) r.client = null; });
};
// the allowlist: search, play, status, gemini_key (saved by the daemon, hooks.geminiKey), nothing else
Remote.prototype.onLine = function (r, c, line) {
    let m = null;
    try { m = JSON.parse(line); } catch (e) { /* bad: answered below */ }
    const rid = m && typeof m.rid === 'number' && m.rid >= 0 && m.rid === Math.floor(m.rid) ? m.rid : null;
    const reply = (x) => c.write(JSON.stringify(Object.assign({ rid }, x)) + '\n');
    if (!m || typeof m !== 'object') return reply({ error: 'Not allowed' });
    const idRe = this.h.idRe || ID_RE;
    switch (m.cmd) {
    case 'search': {
        const q = cleanQuery(m.q);
        return q ? this.act(r, reply, { ev: 'remote_do', do: 'search', q }) : reply({ error: 'Type a search (at most 200 characters)' });
    }
    case 'play':
        return typeof m.id === 'string' && idRe.test(m.id) ? this.act(r, reply, { ev: 'remote_do', do: 'play', id: m.id }) : reply({ error: 'That link is not a YouTube video' });
    case 'gemini_key': {
        if (typeof m.key !== 'string' || !GEMINI_KEY_RE.test(m.key) || !this.h.geminiKey) return reply({ error: 'Not allowed' });
        const now = Date.now();
        if (now - r.acted < this.o.remoteActMs) return reply({ error: 'Too fast: wait a moment' });
        r.acted = now;
        this.h.log('remote: phone gemini key');   // (never the key)
        this.touch(r);
        return this.h.geminiKey(m.key) ? reply({ ok: true }) : reply({ error: 'The car could not save the key' });
    }
    // CarTV: "Sursele mele" (hooks.addSource: the daemon checks the address with tvfetch.py probe; clearSources)
    case 'add_source': case 'clear_sources': {
        if (!this.h.addSource || (m.cmd === 'add_source' && (typeof m.url !== 'string' || !/^https?:\/\/[^\s]{4,500}$/.test(m.url)))) return reply({ error: 'Not allowed' });
        const now = Date.now();
        if (r.adding || now - r.acted < this.o.remoteActMs) return reply({ error: 'Too fast: wait a moment' });
        r.acted = now;
        this.h.log('remote: phone ' + m.cmd);   // (never the address)
        this.touch(r);
        if (m.cmd === 'clear_sources') { const x = this.h.clearSources(); return reply(x && x.ok ? { ok: true, n: 0 } : { error: (x && x.error) || 'Not allowed' }); }
        r.adding = true;
        return Promise.resolve(this.h.addSource(m.url, typeof m.name === 'string' ? m.name.slice(0, 80) : '')).then((x) => {
            r.adding = false;
            return reply(x && x.ok ? { ok: true, added: x.added, n: x.n } : { error: String((x && x.error) || 'Not added').slice(0, 200) });
        }, () => { r.adding = false; return reply({ error: 'Not added' }); });
    }
    case 'status': {
        const s = this.h.status(), u = s.upload && typeof s.upload === 'object' ? s.upload : null;
        return reply({ status: { state: s.state, id: s.id || null, title: s.title || null, elapsed: s.elapsed || 0, total: s.total || 0, signed_in: typeof s.signed_in === 'boolean' ? s.signed_in : null,
            upload: u ? { state: String(u.state), title: String(u.title || ''), pct: u.pct >= 0 ? u.pct : null, error: u.error ? String(u.error) : null, rotation: u.rotation > 0 ? u.rotation : 0 } : null } });
    }
    case 'upload_begin': {
        if (!this.h.uploadBegin || typeof m.name !== 'string' || m.name.length > UP_NAME_MAX || typeof m.size !== 'number') return reply({ error: 'Not allowed' });
        const now = Date.now();
        if (now - r.acted < this.o.remoteActMs) return reply({ error: 'Too fast: wait a moment' });
        r.acted = now;
        this.touch(r);
        return reply(this.h.uploadBegin(m.name, m.size));
    }
    case 'upload_done':
        if (!this.h.uploadDone || typeof m.file !== 'string' || !UP_TOKEN_RE.test(m.file)) return reply({ error: 'Not allowed' });
        this.touch(r);
        return reply(this.h.uploadDone(m.file));
    case 'upload_abort':
        if (!this.h.uploadAbort || typeof m.file !== 'string' || !UP_TOKEN_RE.test(m.file)) return reply({ error: 'Not allowed' });
        return reply(this.h.uploadAbort(m.file));
    case 'ap_login': {
        if (!this.h.apLogin || typeof m.email !== 'string' || typeof m.password !== 'string') return reply({ error: 'Not allowed' });
        const email = m.email.trim();
        if (!EMAIL_RE.test(email) || !m.password || m.password.length > PW_MAX) return reply({ error: 'Type the email and the password of the AntenaPlay account' });
        if ((r.loginFails || 0) >= LOGIN_FAILS) return reply({ error: 'Too many wrong passwords: turn the phone remote off and on in the car' });
        const now = Date.now();
        if (r.loggingIn || now - r.acted < this.o.remoteActMs) return reply({ error: 'Too fast: wait a moment' });
        r.acted = now;
        r.loggingIn = true;
        this.h.log('remote: phone login');   // (never the email or the password)
        this.touch(r);
        return Promise.resolve(this.h.apLogin(email, m.password)).then((x) => {
            r.loggingIn = false;
            if (x && x.ok) { r.loginFails = 0; return reply({ ok: true }); }
            if (x && x.error === 'wrong') { r.loginFails = (r.loginFails || 0) + 1; return reply({ error: 'AntenaPlay did not accept the email or the password' }); }
            if (x && x.error === 'offline') return reply({ error: 'The car is not online' });
            return reply({ error: 'The car could not sign in' });
        }, () => { r.loggingIn = false; return reply({ error: 'The car could not sign in' }); });
    }
    case 'jf_login': {
        if (!this.h.jfLogin || typeof m.server !== 'string' || typeof m.user !== 'string' || typeof m.password !== 'string') return reply({ error: 'Not allowed' });
        const server = m.server.trim(), user = m.user.trim();
        if (!JF_SERVER_RE.test(server) || !user || user.length > 100 || m.password.length > PW_MAX) return reply({ error: 'Type the address of the Jellyfin server, the user and the password' });
        if ((r.loginFails || 0) >= LOGIN_FAILS) return reply({ error: 'Too many wrong passwords: turn the phone remote off and on in the car' });
        const now = Date.now();
        if (r.loggingIn || now - r.acted < this.o.remoteActMs) return reply({ error: 'Too fast: wait a moment' });
        r.acted = now;
        r.loggingIn = true;
        this.h.log('remote: phone Jellyfin login');   // (never the server, the user or the password)
        this.touch(r);
        return Promise.resolve(this.h.jfLogin(server, user, m.password)).then((x) => {
            r.loggingIn = false;
            if (x && x.ok) { r.loginFails = 0; return reply({ ok: true }); }
            if (x && x.error === 'wrong') { r.loginFails = (r.loginFails || 0) + 1; return reply({ error: 'Jellyfin did not accept the user or the password' }); }
            if (x && x.error === 'offline') return reply({ error: 'The car cannot reach the Jellyfin server' });
            if (x && x.error === 'bad') return reply({ error: 'Type the address of the Jellyfin server, the user and the password' });
            return reply({ error: 'The car could not sign in' });
        }, () => { r.loggingIn = false; return reply({ error: 'The car could not sign in' }); });
    }
    case 'xt_login': {
        if (!this.h.xtLogin || typeof m.server !== 'string' || typeof m.user !== 'string' || typeof m.password !== 'string') return reply({ error: 'Not allowed' });
        const server = m.server.trim(), user = m.user.trim();
        if (!XT_SERVER_RE.test(server) || !user || user.length > 100 || !m.password || m.password.length > PW_MAX) return reply({ error: 'Type the address of the Xtream server, the user and the password' });
        if ((r.loginFails || 0) >= LOGIN_FAILS) return reply({ error: 'Too many wrong passwords: turn the phone remote off and on in the car' });
        const now = Date.now();
        if (r.loggingIn || now - r.acted < this.o.remoteActMs) return reply({ error: 'Too fast: wait a moment' });
        r.acted = now;
        r.loggingIn = true;
        this.h.log('remote: phone Xtream login');   // (never the server, the user or the password)
        this.touch(r);
        return Promise.resolve(this.h.xtLogin(server, user, m.password)).then((x) => {
            r.loggingIn = false;
            if (x && x.ok) { r.loginFails = 0; return reply({ ok: true }); }
            if (x && x.error === 'wrong') { r.loginFails = (r.loginFails || 0) + 1; return reply({ error: 'The Xtream server did not accept the user or the password' }); }
            if (x && x.error === 'offline') return reply({ error: 'The car cannot reach the Xtream server' });
            if (x && x.error === 'inactive') return reply({ error: 'The Xtream account is not active' });
            if (x && x.error === 'bad') return reply({ error: 'Type the address of the Xtream server, the user and the password' });
            return reply({ error: 'The car could not sign in' });
        }, () => { r.loggingIn = false; return reply({ error: 'The car could not sign in' }); });
    }
    default:
        this.h.log('remote: refused ' + (/^\w{1,20}$/.test(String(m.cmd)) ? m.cmd : '?'));
        return reply({ error: 'Not allowed' });
    }
};
Remote.prototype.act = function (r, reply, ev) {
    if (!this.h.hasApp()) return reply({ error: 'AntenaPlay is not open on the car' });
    const now = Date.now();
    if (now - r.acted < this.o.remoteActMs) return reply({ error: 'Too fast: wait a moment' });   // each search costs a fetch
    r.acted = now;
    this.h.log('remote: phone ' + ev.do);   // (never the query or the id)
    this.h.emit(ev);
    this.touch(r);
    return reply({ ok: true });
};

Remote.prototype.send = function (r, msg) {
    if (r.child && r.child.stdin.writable) r.child.stdin.write(JSON.stringify(msg) + '\n');
};
// the child as the web uid; it dying turns the remote off (the app says so; turning it on again starts a new one)
Remote.prototype.spawn = function (r) {
    const cmd = this.o.remoteCmd, ids = this.o.noSetuid ? {} : { uid: r.uid, gid: r.uid };
    let child;
    try { child = cp.spawn(cmd[0], cmd.slice(1), Object.assign(ids, { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'ignore'] })); } catch (e) {
        this.lastError = 'the server did not start';
        this.off('server: ' + e.message);
        return false;
    }
    r.child = child;
    child.stdin.on('error', () => { /* gone: exit follows */ });
    child.stdout.setEncoding('utf8');
    let buf = '';
    child.stdout.on('data', (d) => {
        buf += d;
        if (buf.length > 65536) { try { child.kill('SIGKILL'); } catch (e) { /* gone */ } return; }
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            let m;
            try { m = JSON.parse(line); } catch (e) { continue; }
            if (!m || typeof m !== 'object') continue;
            if (typeof m.log === 'string') this.h.log('remote: web: ' + clip(m.log));
            else if (Array.isArray(m.listening) && this.run === r) {
                const before = JSON.stringify(this.state());
                r.listening = m.listening.filter((a) => typeof a === 'string');
                if (JSON.stringify(this.state()) !== before) { this.say(); this.queued(() => this.rule(r)); }
            }
        }
    });
    const gone = (why) => {
        if (r.child !== child) return;
        r.child = null;
        if (this.run !== r) return;
        this.lastError = 'the server stopped';
        this.off('the server stopped (' + why + ')');
    };
    child.on('error', (e) => gone(e.message));
    child.on('exit', (code, sig) => gone(sig || 'exit ' + code));
    this.send(r, { token: r.token, port: r.port, sock: this.o.remoteSock, page: this.o.remotePage, strings: this.o.remoteStrings, lang: this.lang || 'en',
        updir: this.h.uploadDir ? this.h.uploadDir() : null });
    this.send(r, { addr: r.addr });
    return true;
};

/* ---- the server (child, the web uid) ------------------------------------------------------------------------ */

// the page in one language: its words (remote-strings.json: language -> English key -> text) in a JSON block the
// page's script reads (not run: no CSP hash needed), html lang set; the CSP carries the hash of the script as served
function buildPage(html, strings, lang) {
    const l = LANGS.indexOf(lang) >= 0 ? lang : 'en';
    const words = strings && typeof strings[l] === 'object' ? strings[l] : {};
    const block = '<script type="application/json" id="words">' + JSON.stringify(words).replace(/</g, '\\u003c') + '</script>';
    const page = String(html).replace('<html lang="en">', '<html lang="' + l + '">').replace('<!--words-->', () => block);   // (a function: a $' in a word stays a $')
    const script = (/<script>([\s\S]*?)<\/script>/.exec(page) || [null, ''])[1];
    const csp = "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-" + crypto.createHash('sha256').update(script).digest('base64') +
        "'; connect-src 'self'; img-src 'none'; media-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    return { page, csp };
}

function serve() {
    const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
    const say = (l) => emit({ log: l });
    const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
    let cfg = null, tokenHash = null, page = '', csp = '';

    /* -- remote.sock: one connection, replies by rid -- */
    let sock = null, rid = 0;
    const pending = new Map();
    const connect = () => {
        const s = net.connect(cfg.sock);
        let buf = '';
        s.setEncoding('utf8');
        s.on('connect', () => { sock = s; });
        s.on('data', (d) => {
            buf += d;
            if (buf.length > 65536) { s.destroy(); return; }
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                let m;
                try { m = JSON.parse(line); } catch (e) { continue; }
                const p = m && pending.get(m.rid);
                if (p) { pending.delete(m.rid); clearTimeout(p.timer); p.resolve(m); }
            }
        });
        s.on('error', () => { /* close follows */ });
        s.on('close', () => {
            if (sock === s) sock = null;
            pending.forEach((p) => { clearTimeout(p.timer); p.reject(new Error('The car did not answer')); });
            pending.clear();
            setTimeout(connect, 1000);
        });
    };
    const ask = (req, ms) => new Promise((resolve, reject) => {
        if (!sock) { reject(new Error('The car did not answer')); return; }
        const id = ++rid;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('The car did not answer')); }, ms || ASK_MS);
        pending.set(id, { resolve, reject, timer });
        sock.write(JSON.stringify(Object.assign({}, req, { rid: id })) + '\n');
    });

    /* -- HTTP -- */
    const fails = new Map();   // address -> wrong tokens (this run: a new token is a new run)
    const lockedOut = (ip) => (fails.get(fails.has(ip) || fails.size < 256 ? ip : '*') || 0) >= FAIL_MAX;
    const failed = (ip) => { const k = fails.has(ip) || fails.size < 256 ? ip : '*'; fails.set(k, (fails.get(k) || 0) + 1); };
    const authorised = (req) => {
        const m = TOKEN_RE.exec(req.headers.authorization || '');
        return !!m && crypto.timingSafeEqual(hash(m[1]), tokenHash);
    };
    const reply = (res, code, type, body, extra) => {
        res.writeHead(code, Object.assign({
            'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer'
        }, extra || {}));
        res.end(body);
    };
    const json = (res, code, obj) => reply(res, code, 'application/json; charset=utf-8', JSON.stringify(obj));
    const readBody = (req, cb) => {
        let size = 0, done = false;
        const parts = [];
        req.on('data', (c) => {
            if (done) return;
            size += c.length;
            if (size > BODY_MAX) { done = true; cb(new Error('too large')); req.pause(); return; }
            parts.push(c);
        });
        req.on('end', () => { if (!done) { done = true; cb(null, Buffer.concat(parts).toString('utf8')); } });
        req.on('error', () => { if (!done) { done = true; cb(new Error('aborted')); } });
    };
    const handle = (req, res) => {
        const p = String(req.url || '').split('?')[0];
        if (p === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
            reply(res, 200, 'text/html; charset=utf-8', page, { 'Content-Security-Policy': csp });
            return;
        }
        if (p !== '/api/status' && p !== '/api/send' && p !== '/api/login' && p !== '/api/jf_login' && p !== '/api/xt_login' && UP_PATHS.indexOf(p) < 0) { json(res, 404, { error: 'Not found' }); return; }
        // the token first: the right one always passes (a flood of wrong ones never locks the passenger out)
        if (!authorised(req)) {
            const ip = String(req.socket.remoteAddress);
            if (lockedOut(ip)) { json(res, 429, { error: 'Too many wrong codes: turn the phone remote off and on in the car' }); return; }
            if (req.headers.authorization) failed(ip);   // a wrong token; a request without one guesses nothing
            json(res, 401, { error: 'Scan the code on the car\'s screen' });
            return;
        }
        const fail = (e) => json(res, 503, { error: e.message });
        if (p === '/api/status' && req.method === 'GET') {
            ask({ cmd: 'status' }).then((m) => (m.status ? json(res, 200, m.status) : json(res, 502, { error: 'The car did not answer' })), fail);
        } else if (p === '/api/login' && req.method === 'POST') {
            if (!/^application\/json\b/.test(req.headers['content-type'] || '')) { json(res, 415, { error: 'Only JSON is accepted' }); return; }
            readBody(req, (err, text) => {
                if (err) { json(res, 413, { error: 'Too long' }); return; }
                let b = null;
                try { b = JSON.parse(text); } catch (e) { /* below */ }
                if (!b || typeof b !== 'object' || typeof b.email !== 'string' || typeof b.password !== 'string') {
                    json(res, 400, { error: 'Type the email and the password of the AntenaPlay account' });
                    return;
                }
                ask({ cmd: 'ap_login', email: b.email, password: b.password }, LOGIN_MS)
                    .then((m) => (m.ok ? json(res, 200, { ok: true, did: 'login' }) : json(res, 422, { error: String(m.error || 'Not allowed') })), fail);
                b = null;
            });
        } else if (p === '/api/jf_login' && req.method === 'POST') {
            if (!/^application\/json\b/.test(req.headers['content-type'] || '')) { json(res, 415, { error: 'Only JSON is accepted' }); return; }
            readBody(req, (err, text) => {
                if (err) { json(res, 413, { error: 'Too long' }); return; }
                let b = null;
                try { b = JSON.parse(text); } catch (e) { /* below */ }
                if (!b || typeof b !== 'object' || typeof b.server !== 'string' || typeof b.user !== 'string' || typeof b.password !== 'string') {
                    json(res, 400, { error: 'Type the address of the Jellyfin server, the user and the password' });
                    return;
                }
                ask({ cmd: 'jf_login', server: b.server, user: b.user, password: b.password }, LOGIN_MS)
                    .then((m) => (m.ok ? json(res, 200, { ok: true, did: 'jf_login' }) : json(res, 422, { error: String(m.error || 'Not allowed') })), fail);
                b = null;
            });
        } else if (p === '/api/xt_login' && req.method === 'POST') {
            if (!/^application\/json\b/.test(req.headers['content-type'] || '')) { json(res, 415, { error: 'Only JSON is accepted' }); return; }
            readBody(req, (err, text) => {
                if (err) { json(res, 413, { error: 'Too long' }); return; }
                let b = null;
                try { b = JSON.parse(text); } catch (e) { /* below */ }
                if (!b || typeof b !== 'object' || typeof b.server !== 'string' || typeof b.user !== 'string' || typeof b.password !== 'string') {
                    json(res, 400, { error: 'Type the address of the Xtream server, the user and the password' });
                    return;
                }
                ask({ cmd: 'xt_login', server: b.server, user: b.user, password: b.password }, LOGIN_MS)
                    .then((m) => (m.ok ? json(res, 200, { ok: true, did: 'xt_login' }) : json(res, 422, { error: String(m.error || 'Not allowed') })), fail);
                b = null;
            });
        } else if (p === '/api/send' && req.method === 'POST') {
            if (!/^application\/json\b/.test(req.headers['content-type'] || '')) { json(res, 415, { error: 'Only JSON is accepted' }); return; }
            readBody(req, (err, text) => {
                if (err) { json(res, 413, { error: 'Too long' }); return; }
                let b = null;
                try { b = JSON.parse(text); } catch (e) { /* below */ }
                const t = b && typeof b === 'object' && typeof b.text === 'string' && b.text.length <= TEXT_MAX ? b.text : null;
                if (t === null) { json(res, 400, { error: 'Paste a YouTube link or type a search' }); return; }
                if (GEMINI_KEY_RE.test(t.trim())) {
                    ask({ cmd: 'gemini_key', key: t.trim() }).then((m) => (m.ok ? json(res, 200, { ok: true, did: 'gemini_key' }) : json(res, 422, { error: String(m.error || 'Not allowed') })), fail);
                    return;
                }
                // a key with words, quotes or a dot around it: refused, so it never goes out as a search
                if (/AIza[0-9A-Za-z_-]{30,}/.test(t)) { json(res, 400, { error: 'That looks like a Gemini key: paste the key alone' }); return; }
                const id = parseLink(t), q = id === undefined ? cleanQuery(t) : null;
                // CarTV: "sterge sursele" clears "Sursele mele"; another link (not YouTube) is added there: a stream
                // or an M3U playlist, the words before it its name ("Nume https://...")
                if (/^\s*((ș|ş|s)terge sursele|delete sources)\s*$/i.test(t)) {
                    ask({ cmd: 'clear_sources' }).then((m) => (m.ok ? json(res, 200, { ok: true, did: 'clear_sources' }) : json(res, 422, { error: String(m.error || 'Not allowed') })), fail);
                    return;
                }
                if (id === null) {
                    const lm = /https?:\/\/\S+/i.exec(t), name = lm ? t.slice(0, lm.index).trim().slice(0, 80) : '';
                    if (!lm || lm[0].length > 500) { json(res, 400, { error: 'That link is too long' }); return; }
                    ask({ cmd: 'add_source', url: lm[0], name: name }, ADD_MS).then((m) => (m.ok ? json(res, 200, { ok: true, did: 'add_source', added: m.added, n: m.n })
                        : json(res, 422, { error: String(m.error || 'Not added') })), fail);
                    return;
                }
                if (id === undefined && !q) { json(res, 400, { error: 'Type a search (at most 200 characters)' }); return; }   // (Q_MAX)
                const req2 = id ? { cmd: 'play', id } : { cmd: 'search', q };
                ask(req2).then((m) => (m.ok ? json(res, 200, { ok: true, did: req2.cmd }) : json(res, 422, { error: String(m.error || 'Not allowed') })), fail);
            });
        } else if (UP_PATHS.indexOf(p) >= 0) upload(p, req, res, fail);
        else json(res, 405, { error: 'Not allowed' });
    };

    /* -- 0.9.0: a video from the phone. One at a time: start (root says yes and the token), its picture, the file -- */
    const UP_PATHS = ['/api/upload/start', '/api/upload/thumb', '/api/upload/data'];
    let cur = null;   // {file, size, got}: the upload root said yes to
    const upFile = (f, ext) => path.join(String(cfg.updir), f + ext);
    const upload = (p, req, res, fail) => {
        const q = url.parse(String(req.url || ''), true).query || {};
        if (p === '/api/upload/start' && req.method === 'POST') {
            if (!cfg.updir) { json(res, 404, { error: 'Not found' }); return; }
            readBody(req, (err, text) => {
                if (err) { json(res, 413, { error: 'Too long' }); return; }
                let b = null;
                try { b = JSON.parse(text); } catch (e) { /* below */ }
                const name = b && typeof b.name === 'string' ? b.name.slice(0, UP_NAME_MAX) : '';
                const size = b && typeof b.size === 'number' ? b.size : -1;
                ask({ cmd: 'upload_begin', name, size }).then((m) => {
                    if (!m.ok || typeof m.file !== 'string' || !UP_TOKEN_RE.test(m.file)) { json(res, 422, { error: String(m.error || 'Not allowed') }); return; }
                    cur = { file: m.file, size, got: 0 };
                    json(res, 200, { ok: true, file: m.file });
                }, fail);
            });
            return;
        }
        if (req.method !== 'PUT') { json(res, 405, { error: 'Not allowed' }); return; }
        const c = cur;
        if (!c || q.f !== c.file) { json(res, 409, { error: 'Send the video again' }); return; }
        const thumb = p === '/api/upload/thumb', max = thumb ? THUMB_BYTES : c.size;
        const len = Number(req.headers['content-length']);
        if (!(len >= 0) || len > max || (thumb && len !== THUMB_BYTES)) { json(res, 413, { error: 'The video is not the size announced' }); req.resume(); return; }
        let out;
        try { out = fs.createWriteStream(upFile(c.file, thumb ? '.rgba' : '.part'), { flags: 'wx', mode: 0o600 }); } catch (e) { json(res, 500, { error: 'The car could not take the video' }); return; }
        let got = 0, broken = false;
        const drop = (code, msg) => {
            if (broken) return;
            broken = true;
            out.destroy();
            try { fs.unlinkSync(upFile(c.file, thumb ? '.rgba' : '.part')); } catch (e) { /* none */ }
            if (!thumb && cur === c) { cur = null; ask({ cmd: 'upload_abort', file: c.file }).catch(() => {}); }
            if (!res.headersSent && !res.finished) json(res, code, { error: msg });
        };
        out.on('error', (e) => { say('upload: ' + (e.code || e.message)); drop(507, e.code === 'ENOSPC' ? 'Not enough space on the car' : 'The car could not take the video'); });
        req.on('data', (d) => {
            got += d.length;
            if (got > max) { drop(413, 'The video is not the size announced'); req.pause(); }
        });
        req.on('aborted', () => drop(400, 'The upload stopped'));
        req.on('close', () => { if (!req.complete) drop(400, 'The upload stopped'); });   // (the phone left the hotspot)
        req.on('error', () => drop(400, 'The upload stopped'));
        req.pipe(out);
        out.on('finish', () => {
            if (broken) return;
            if (got !== len) { drop(400, 'The upload stopped'); return; }
            if (thumb) { json(res, 200, { ok: true }); return; }
            if (got !== c.size) { drop(400, 'The video is not the size announced'); return; }
            cur = null;
            ask({ cmd: 'upload_done', file: c.file }, 15000)
                .then((m) => (m.ok ? json(res, 200, { ok: true }) : json(res, 422, { error: String(m.error || 'Not allowed') })), fail);
        });
    };

    /* -- listening: 127.0.0.1 always, the hotspot address while there is one -- */
    const servers = new Map();   // host -> {server, up}
    let want = ['127.0.0.1'];
    const report = () => emit({ listening: want.filter((h) => servers.has(h) && servers.get(h).up), error: null });
    const sync = () => {
        servers.forEach((s, host) => { if (want.indexOf(host) < 0) { servers.delete(host); s.server.close(); } });
        want.forEach((host) => {
            if (servers.has(host)) return;
            const server = http.createServer(handle), entry = { server, up: false };
            servers.set(host, entry);
            server.maxConnections = 32;
            server.keepAliveTimeout = 5000;
            server.setTimeout(30000);
            server.on('clientError', (e, s) => s.destroy());
            server.on('error', (e) => {
                if (servers.get(host) === entry) servers.delete(host);
                say('cannot listen on ' + host + ':' + cfg.port + ': ' + (e.code || e.message));
                report();
                setTimeout(() => { if (want.indexOf(host) >= 0 && !servers.has(host)) sync(); }, 5000);
            });
            server.listen({ host, port: cfg.port }, () => { entry.up = true; say('listening on ' + host + ':' + cfg.port); report(); });
        });
        report();
    };

    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
        input += d;
        let i;
        while ((i = input.indexOf('\n')) >= 0) {
            const line = input.slice(0, i);
            input = input.slice(i + 1);
            let m;
            try { m = JSON.parse(line); } catch (e) { continue; }
            if (!cfg) {
                cfg = m;
                tokenHash = hash(cfg.token);
                let html = '<!doctype html><title>AntenaPlay</title><p>The page is missing.', strings = null;
                try { html = fs.readFileSync(cfg.page, 'utf8'); } catch (e) { say('page: ' + e.message); }
                try { strings = JSON.parse(fs.readFileSync(cfg.strings, 'utf8')); } catch (e) { say('strings: ' + e.message); }
                const built = buildPage(html, strings, cfg.lang);
                page = built.page; csp = built.csp;
                connect();
                sync();
            } else if (m.addr !== undefined) {
                want = ['127.0.0.1'].concat(typeof m.addr === 'string' && net.isIPv4(m.addr) ? [m.addr] : []);
                sync();
            }
        }
    });
    process.stdin.on('end', () => process.exit(0));
}

module.exports = { Remote, parseLink, cleanQuery, buildPage, TAG, Q_MAX, LANGS, UP_ANSWERS };

if (require.main === module && process.argv[2] === 'serve') serve();
