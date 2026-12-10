'use strict';
// node test/test_apdaemon.js: the daemon's AntenaPlay commands (ap_explore, ap_show, search, ap_session, ap_sign_out,
// the phone login, thumbs by picture URL) against fake_apfetch.js and a fake thumb helper; no network, no setuid.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Daemon } = require('../ytd.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apd-'));
const cache = path.join(tmp, 'cache'), log = path.join(tmp, 'argv.log'), tlog = path.join(tmp, 'thumb.log');
fs.mkdirSync(cache);
const thumbJs = path.join(tmp, 'thumb.js');
fs.writeFileSync(thumbJs, "require('fs').appendFileSync(" + JSON.stringify(tlog) + ", JSON.stringify(process.argv.slice(2)) + '\\n');" +
    'process.stdout.write(Buffer.alloc(230400, 7));');
const d = new Daemon({
    cacheDir: cache, logDir: tmp, stateDir: path.join(tmp, 'state'), noSetuid: true, spare: false, leaseFile: path.join(tmp, 'lease.json'),
    storeConf: path.join(tmp, 'none.conf'), fetcher: [process.execPath, path.join(__dirname, 'fake_apfetch.js'), log],
    thumbCmd: [process.execPath, thumbJs], log: () => {}, tvPages: false
});
const evs = [];
d.emit = (o) => { evs.push(JSON.parse(JSON.stringify(o))); };
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const last = () => evs[evs.length - 1];

const results = [];
async function t(name, fn) {
    try { await fn(); results.push('ok   ' + name); } catch (e) { results.push('FAIL ' + name + '\n' + (e.stack || e)); }
}

(async () => {
    await t('ap_explore: sections of valid tiles; bad urls and ids dropped; empty sections gone', async () => {
        await d.onLine(JSON.stringify({ cmd: 'ap_explore', which: 'emisiuni' }));
        const e = last();
        assert.strictEqual(e.ev, 'ap_explore'); assert.strictEqual(e.which, 'emisiuni');
        assert.deepStrictEqual(e.sections.map((s) => s.title), ['Noi']);
        assert.deepStrictEqual(e.sections[0].items.map((i) => [i.id, i.kind, i.url]),
            [['s2419', 'show', '/insula-iubirii'], ['Veaw6dSWygk', 'episode', '/conclave'], ['s78', 'show', '/fara-poza']]);
        const c = calls().pop();
        assert.strictEqual(c[0], 'catalog');
        assert.deepStrictEqual(c.slice(c.indexOf('--')), ['--', 'explore', 'emisiuni']);
        assert.strictEqual(c[c.indexOf('--cookies') + 1], path.join(cache, 'ap', 'cookies.txt'));
        assert.ok(fs.statSync(path.join(cache, 'ap')).isDirectory());
    });
    await t('ap_explore: an unknown category never reaches the helper', async () => {
        const n = calls().length;
        await d.onLine(JSON.stringify({ cmd: 'ap_explore', which: '../etc' }));
        assert.deepStrictEqual(last(), { ev: 'ap_explore', which: '../etc', error: 'unknown category' });
        assert.strictEqual(calls().length, n);
    });
    await t('ap_show: episodes; the url checked before', async () => {
        await d.onLine(JSON.stringify({ cmd: 'ap_show', url: '/insula-iubirii' }));
        const e = last();
        assert.strictEqual(e.title, 'Insula Iubirii');
        assert.deepStrictEqual(e.items.map((i) => i.id), ['AAAAAAAAAA1', 'AAAAAAAAAA2']);
        assert.strictEqual(e.items[1].url, '/s10-e2-insula-iubirii/AAAAAAAAAA2', 'episode urls on the site end in the id, capitals and all');
        const c = calls().pop();
        assert.deepStrictEqual(c.slice(c.indexOf('--pages'), c.indexOf('--pages') + 2), ['--pages', '20']);
        for (const u of ['https://evil.com/x', '--cookies', '/../x', '/A B', 7]) {
            await d.onLine(JSON.stringify({ cmd: 'ap_show', url: u }));
            assert.strictEqual(last().error, 'bad url', String(u));
        }
    });
    await t('search: the site\'s search, episodes as items, shows apart; offline told', async () => {
        await d.onLine(JSON.stringify({ cmd: 'search', q: '  conclave ' }));
        assert.deepStrictEqual(last(), { ev: 'results', q: 'conclave', items: [{ id: 'Veaw6dSWygk', kind: 'episode', title: 'T Veaw6dSWygk', url: '/conclave', date: null }],
            shows: [{ id: 's5', kind: 'show', title: 'T 5', url: '/conclave', date: null }] });
        await d.onLine(JSON.stringify({ cmd: 'search', q: '-x' }));
        const c = calls().pop();
        assert.deepStrictEqual(c.slice(c.indexOf('--')), ['--', 'search', '-x'], 'a query starting with - stays a positional');
        await d.onLine(JSON.stringify({ cmd: 'search', q: 'offline' }));
        assert.deepStrictEqual(last(), { ev: 'error', msg: 'search offline' });
    });
    await t('thumb: by the picture URL a catalog answer gave; none for an unknown or a refused picture', async () => {
        evs.length = 0;
        await d.onLine(JSON.stringify({ cmd: 'thumb', id: 's2419' }));
        assert.strictEqual(last().ev, 'thumb'); assert.strictEqual(last().id, 's2419'); assert.strictEqual(last().w, 320);
        assert.deepStrictEqual(fs.readFileSync(tlog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), [['--url', 'https://assets.antenaplay.ro/2026/12/06/a.jpg']]);
        await d.onLine(JSON.stringify({ cmd: 'thumb', id: 's2419' }));   // the cache now
        assert.strictEqual(fs.readFileSync(tlog, 'utf8').trim().split('\n').length, 1);
        evs.length = 0;
        await d.onLine(JSON.stringify({ cmd: 'thumb', id: 's78' }));      // evil.com picture: never remembered
        await d.onLine(JSON.stringify({ cmd: 'thumb', id: 'ZZZZZZZZZZZ' }));
        assert.deepStrictEqual(evs, []);
        await d.onLine(JSON.stringify({ cmd: 'thumb', id: 's../x' }));
        assert.deepStrictEqual(last(), { ev: 'error', msg: 'bad id' });
    });
    await t('session: no cookies = signed out without asking; login refused, then accepted; sign out', async () => {
        const n = calls().length;
        await d.onLine(JSON.stringify({ cmd: 'ap_session' }));
        assert.deepStrictEqual(last(), { ev: 'ap_session', signed_in: false });
        assert.strictEqual(calls().length, n);
        let r = await d.apLogin('a@b.ro', 'wrong');
        assert.deepStrictEqual(r, { ok: false, error: 'wrong' });
        const lc = calls().slice(-2);
        assert.ok(lc[0].indexOf('wrong') < 0 && lc[0].indexOf('a@b.ro') < 0, 'nothing of the credentials in argv');
        assert.deepStrictEqual(lc[1], { stdin_email: 'a@b.ro', stdin_has_password: true });
        r = await d.apLogin('a@b.ro', 'right');
        assert.deepStrictEqual(r, { ok: true });
        assert.deepStrictEqual(last(), { ev: 'ap_session', signed_in: true });
        await d.onLine(JSON.stringify({ cmd: 'ap_session' }));
        assert.deepStrictEqual(last(), { ev: 'ap_session', signed_in: true });
        await d.onLine(JSON.stringify({ cmd: 'ap_sign_out' }));
        assert.deepStrictEqual(last(), { ev: 'ap_session', signed_in: false });
        assert.ok(!fs.existsSync(path.join(cache, 'ap', 'cookies.txt')));
    });
    await t('spawnJob: fetch and extract get the session\'s --cookies, other jobs not; one already there kept', async () => {
        const seen = [];
        const keep = d.spawnFetchUid;
        d.spawnFetchUid = (cmd, args) => { seen.push(args); return { stdin: null }; };
        d.spawnJob(['fetch', '--cache-dir', cache, '--', 'AAAAAAAAAA1', path.join(tmp, 'x')]);
        d.spawnJob(['extract', '--cookies', '/other', '--cache-dir', cache, '--', 'AAAAAAAAAA1', path.join(tmp, 'y')]);
        d.spawnJob(['update', '--cache-dir', cache]);
        d.spawnFetchUid = keep;
        assert.deepStrictEqual(seen[0].slice(0, 3), ['fetch', '--cookies', path.join(cache, 'ap', 'cookies.txt')]);
        assert.deepStrictEqual(seen[1].slice(0, 3), ['extract', '--cookies', '/other']);
        assert.strictEqual(seen[1].filter((x) => x === '--cookies').length, 1);
        assert.ok(seen[2].indexOf('--cookies') < 0);
    });
    await t('remote.sock ap_login: checked by root, the hook called, 5 wrong ones then refused; nothing of it logged', async () => {
        const { Remote } = require('../remote.js');
        const logs = [], got = [];
        const rc = new Remote({ remoteActMs: 0 }, {
            log: (m) => logs.push(m), emit: () => {}, hasApp: () => true, shared: () => false, uid: () => 0,
            status: () => ({ state: 'idle', signed_in: true }),
            apLogin: (e, pw) => { got.push([e, pw]); return Promise.resolve(pw === 'right' ? { ok: true } : { ok: false, error: 'wrong' }); }
        });
        const r = { acted: 0, timers: [] };
        rc.touch = () => {};
        const ask = async (m) => {
            let out = null;
            await rc.onLine(r, { write: (l) => { out = JSON.parse(l); } }, JSON.stringify(Object.assign({ rid: 1 }, m)));
            return out;
        };
        assert.deepStrictEqual(await ask({ cmd: 'status' }), { rid: 1, status: { state: 'idle', id: null, title: null, elapsed: 0, total: 0, signed_in: true, upload: null } });
        for (const bad of [{ email: 'nu-e-email', password: 'x' }, { email: 'a@b.ro', password: '' }, { email: 'a@b.ro', password: 'x'.repeat(201) }]) {
            assert.deepStrictEqual(await ask(Object.assign({ cmd: 'ap_login' }, bad)), { rid: 1, error: 'Type the email and the password of the AntenaPlay account' });
        }
        assert.deepStrictEqual(await ask({ cmd: 'ap_login', email: 'a@b.ro' }), { rid: 1, error: 'Not allowed' });
        assert.strictEqual(got.length, 0);
        assert.deepStrictEqual(await ask({ cmd: 'ap_login', email: ' a@b.ro ', password: 'right' }), { rid: 1, ok: true });
        assert.deepStrictEqual(got.pop(), ['a@b.ro', 'right']);
        for (let i = 0; i < 5; i++) {
            assert.deepStrictEqual(await ask({ cmd: 'ap_login', email: 'a@b.ro', password: 'wrong' + i }), { rid: 1, error: 'AntenaPlay did not accept the email or the password' });
        }
        assert.deepStrictEqual(await ask({ cmd: 'ap_login', email: 'a@b.ro', password: 'right' }), { rid: 1, error: 'Too many wrong passwords: turn the phone remote off and on in the car' });
        assert.strictEqual(got.length, 5);
        assert.ok(logs.every((l) => !/a@b\.ro|wrong|right/.test(l)), logs.join('|'));
    });
    await t('remote.sock jf_login (0.10.0): checked by root, the hook called, 5 wrong ones then refused; nothing of it logged', async () => {
        const { Remote } = require('../remote.js');
        const logs = [], got = [];
        const rc = new Remote({ remoteActMs: 0 }, {
            log: (m) => logs.push(m), emit: () => {}, hasApp: () => true, shared: () => false, uid: () => 0,
            status: () => ({ state: 'idle' }),
            jfLogin: (s, u, pw) => { got.push([s, u, pw]); return Promise.resolve(pw === 'right' ? { ok: true } : pw === 'far' ? { ok: false, error: 'offline' } : { ok: false, error: 'wrong' }); }
        });
        const r = { acted: 0, timers: [] };
        rc.touch = () => {};
        const ask = async (m) => {
            let out = null;
            await rc.onLine(r, { write: (l) => { out = JSON.parse(l); } }, JSON.stringify(Object.assign({ rid: 1 }, m)));
            return out;
        };
        const BAD = 'Type the address of the Jellyfin server, the user and the password';
        for (const bad of [{ server: 'https://a b', user: 'u', password: 'x' }, { server: 'https://srv.ts.net/web/', user: 'u', password: 'x' },
            { server: 'srv.ts.net', user: ' ', password: 'x' }, { server: 'srv.ts.net', user: 'u', password: 'x'.repeat(201) }]) {
            assert.deepStrictEqual(await ask(Object.assign({ cmd: 'jf_login' }, bad)), { rid: 1, error: BAD }, JSON.stringify(bad));
        }
        assert.deepStrictEqual(await ask({ cmd: 'jf_login', server: 'srv.ts.net', user: 'u' }), { rid: 1, error: 'Not allowed' });
        assert.strictEqual(got.length, 0);
        assert.deepStrictEqual(await ask({ cmd: 'jf_login', server: ' https://srv.ts.net ', user: ' masina ', password: 'right' }), { rid: 1, ok: true });
        assert.deepStrictEqual(got.pop(), ['https://srv.ts.net', 'masina', 'right']);
        assert.deepStrictEqual(await ask({ cmd: 'jf_login', server: 'srv.ts.net:8920', user: 'masina', password: 'far' }), { rid: 1, error: 'The car cannot reach the Jellyfin server' });
        for (let i = 0; i < 5; i++) {
            assert.deepStrictEqual(await ask({ cmd: 'jf_login', server: 'srv.ts.net', user: 'masina', password: 'wrong' + i }), { rid: 1, error: 'Jellyfin did not accept the user or the password' });
        }
        assert.deepStrictEqual(await ask({ cmd: 'jf_login', server: 'srv.ts.net', user: 'masina', password: 'right' }), { rid: 1, error: 'Too many wrong passwords: turn the phone remote off and on in the car' });
        assert.strictEqual(got.length, 6);
        assert.ok(logs.every((l) => !/srv\.ts|masina|wrong|right/.test(l)), logs.join('|'));
    });
    console.log(results.join('\n'));
    const bad = results.filter((r) => r.indexOf('FAIL') === 0).length;
    console.log(bad ? bad + ' failed' : 'all ok');
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(bad ? 1 : 0);
})();
