'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// "Sursele mele" (CarTV 0.1.3): sources the phone adds, against a fake tvfetch.py probe: a playlist's streams, no
// doubles, one stream with its name, a refused address, the TV page's first shelf, played like a channel, emptied.
// No network, no setuid.   node test/test_mine.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Daemon } = require('../ytd.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mine-'));
const fake = path.join(tmp, 'fake_probe.js');
fs.writeFileSync(fake, "const u = process.argv[process.argv.indexOf('--url') + 1];" +
    "console.log(JSON.stringify(/list/.test(u) ? { kind: 'm3u', items: [{ name: 'Canal A', url: 'http://a.invalid/a.m3u8' }, { name: 'Canal B', url: 'https://b.invalid/b.m3u8' }] } : /bad/.test(u) ? { error: 'HTTP 404' } : { kind: 'hls' }));");
// a channel list of its own (the bundled channels.json is empty: CarTV ships no sources)
const chans = path.join(tmp, 'channels.json');
const ch = (id, name) => ({ id: id, name: name, group: 'test', master_url: 'https://' + id + '.invalid/live.m3u8', category: 'stiri' });
fs.writeFileSync(chans, JSON.stringify({ max_height: 720, categories: [{ id: 'stiri', name: 'Stiri' }],
    channels: [ch('tvr-1', 'TVR 1'), ch('tvr-2', 'TVR 2'), ch('tvr-3', 'TVR 3'), ch('tvr-info', 'TVR Info'), ch('digi-24', 'Digi 24')] }));
const d = new Daemon({ channels: chans, cacheDir: tmp, logDir: tmp, stateDir: path.join(tmp, 'state'), noSetuid: true, spare: false, leaseFile: path.join(tmp, 'lease.json'),
    storeConf: path.join(tmp, 'none.conf'), log: () => {}, tvfetch: [process.execPath, fake] });
const evs = [];
d.emit = (o) => evs.push(o);

(async () => {
    let fails = 0;
    const ok = async (what, fn) => { try { await fn(); console.log('ok   ' + what); } catch (e) { fails++; console.log('FAIL ' + what + '\n' + (e.stack || e)); } };
    await ok('a playlist: its streams added; again: nothing new', async () => {
        assert.deepStrictEqual(await d.addSource('https://x.invalid/list.m3u', ''), { ok: true, added: 2, n: 2 });
        assert.deepStrictEqual(await d.addSource('https://x.invalid/list.m3u', ''), { error: 'Already in the list' });
    });
    await ok('one stream, with the name typed before it; a refused one; not http(s)', async () => {
        assert.deepStrictEqual(await d.addSource('https://x.invalid/one.m3u8', 'Canalul meu'), { ok: true, added: 1, n: 3 });
        assert.deepStrictEqual(await d.addSource('https://x.invalid/bad.m3u8', ''), { error: 'Not added: HTTP 404' });
        assert.ok(/http\(s\)/.test((await d.addSource('ftp://x.invalid/a', '')).error));
    });
    await ok('typed on the iDrive (0.3.0): add_source answers typed_done; a refused one says why; one at a time; logins too', async () => {
        const done = () => new Promise((r) => { const k = setInterval(() => { const e = evs.find((x) => x.ev === 'typed_done'); if (e) { clearInterval(k); evs.splice(evs.indexOf(e), 1); r(e); } }, 10); });
        d.onLine(JSON.stringify({ cmd: 'add_source', url: 'https://x.invalid/typed.m3u8', name: 'Tastat' }));
        d.onLine(JSON.stringify({ cmd: 'add_source', url: 'https://x.invalid/other.m3u8' }));   // while the first is checked
        const busy = await done();
        assert.deepStrictEqual(busy, { ev: 'typed_done', what: 'source', ok: false, error: 'busy' });
        assert.deepStrictEqual(await done(), { ev: 'typed_done', what: 'source', ok: true, error: null, added: 1, n: 4 });
        d.onLine(JSON.stringify({ cmd: 'add_source', url: 'https://x.invalid/bad.m3u8' }));
        assert.deepStrictEqual(await done(), { ev: 'typed_done', what: 'source', ok: false, error: 'Not added: HTTP 404' });
        d.jfLogin = async () => ({ ok: false, error: 'wrong' });
        for (let i = 0; i < 5; i++) { d.onLine(JSON.stringify({ cmd: 'jf_login', server: 'http://s.invalid', user: 'u', password: 'p' })); assert.strictEqual((await done()).error, 'wrong'); }
        d.onLine(JSON.stringify({ cmd: 'xt_login', server: 'http://s.invalid', user: 'u', password: 'p' }));
        assert.deepStrictEqual(await done(), { ev: 'typed_done', what: 'xtream', ok: false, error: 'too many' });
        delete d.jfLogin; d.typedFails = [];
        d.removeSource('u-4');
    });
    await ok('kept on the car (stateDir, 0600), the app told', async () => {
        const f = path.join(tmp, 'state', 'my_sources.json');
        assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).sources.length, 3);
        if (process.platform !== 'win32') assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
        assert.ok(evs.some((e) => e.ev === 'my_sources' && e.n === 3));
    });
    await ok('the TV page: Sursele mele first; a source plays like a channel', async () => {
        await d.apExplore('seriale', false);
        const pg = evs.filter((e) => e.ev === 'ap_explore').pop();
        assert.strictEqual(pg.sections[0].title, 'My sources');
        assert.deepStrictEqual(pg.sections[0].items.map((x) => x.id + ' ' + x.title), ['u-1 Canal A', 'u-2 Canal B', 'u-3 Canalul meu']);
        assert.strictEqual(d.channel('u-3').master_url, 'https://x.invalid/one.m3u8');
        await d.apExplore('emisiuni', false);
        assert.ok(!evs.filter((e) => e.ev === 'ap_explore').pop().sections.some((s) => s.title === 'My sources'), 'on the TV page only');
    });
    await ok('one removed (the player); an unknown one refused; the app told through onLine', async () => {
        evs.length = 0;
        await d.onLine(JSON.stringify({ cmd: 'remove_source', id: 'u-2' }));
        assert.deepStrictEqual(evs.find((e) => e.ev === 'sources_done'), { ev: 'sources_done', did: 'remove', ok: true, n: 2 });
        assert.deepStrictEqual(d.mine().map((c) => c.id), ['u-1', 'u-3']);
        await d.onLine(JSON.stringify({ cmd: 'remove_source', id: 'u-2' }));
        assert.deepStrictEqual(evs.filter((e) => e.ev === 'sources_done').pop(), { ev: 'sources_done', did: 'remove', error: 'not in the list' });
        assert.ok(evs.some((e) => e.ev === 'my_sources' && e.n === 2));
    });
    await ok('emptied from the menu (onLine clear_sources)', async () => {
        await d.onLine(JSON.stringify({ cmd: 'clear_sources' }));
        assert.deepStrictEqual(evs.filter((e) => e.ev === 'sources_done').pop(), { ev: 'sources_done', did: 'clear', ok: true, n: 0 });
        assert.strictEqual(d.mine().length, 0);
        assert.ok(/^\{"ok":true/.test(JSON.stringify(await d.addSource('https://x.invalid/again.m3u8', ''))), 'added again after');
    });
    await ok('search by name: no diacritics, any case, every word; the channels first, then my sources', async () => {
        await d.addSource('https://x.invalid/stiri.m3u8', 'Știri Locale');
        assert.deepStrictEqual(d.tvSearch('stiri locale').map((x) => x.title), ['Știri Locale']);
        const r = d.tvSearch('TVR');
        assert.ok(r.length > 3 && r.every((x) => /tvr/i.test(x.title)) && r[0].group !== 'mine', JSON.stringify(r.slice(0, 3)));
        assert.deepStrictEqual(d.tvSearch('zzzz nimic'), []);
        evs.length = 0;
        await d.onLine(JSON.stringify({ cmd: 'search', q: 'digi 24' }));
        const res = evs.find((e) => e.ev === 'results');
        assert.ok(res && res.q === 'digi 24' && res.items.length >= 1 && /digi 24/i.test(res.items[0].title) && res.shows.length === 0, JSON.stringify(res));
    });
    await ok('emptied', async () => {
        assert.deepStrictEqual(d.clearSources(), { ok: true, n: 0 });
        assert.strictEqual(d.mine().length, 0);
        assert.strictEqual(d.channel('u-3'), null);
    });
    await ok('many: shelves of 40 by letter, the groups of a playlist on their own shelves, all shown', async () => {
        const items = [];
        for (let i = 0; i < 90; i++) items.push({ name: String.fromCharCode(65 + (i % 26)) + ' canal ' + i, url: 'https://m.invalid/' + i + '.m3u8' });
        for (let i = 0; i < 5; i++) items.push({ name: 'Stire ' + i, url: 'https://g.invalid/' + i + '.m3u8', group: 'News' });
        fs.writeFileSync(fake, 'console.log(' + JSON.stringify(JSON.stringify({ kind: 'm3u', items })) + ');');
        d.clearSources();
        assert.deepStrictEqual(await d.addSource('https://x.invalid/big.m3u', ''), { ok: true, added: 95, n: 95 });
        const sh = d.mineShelves();
        assert.deepStrictEqual(sh.map((x) => x.title + ' ' + x.items.length), ['My sources: News 5', 'My sources: A–J 40', 'My sources: K–W 40', 'My sources: W–Z 10']);
        assert.strictEqual(sh.reduce((n, x) => n + x.items.length, 0), 95, 'every source on a shelf');
        assert.ok(sh.every((x) => x.items.length <= 40));
        // CarTV 0.2's TV guide: one section a group (its left column), the rest one section
        assert.deepStrictEqual(d.mineShelves(true).map((x) => x.title + ' ' + x.items.length), ['My sources: News 5', 'My sources 90']);
        d.clearSources();
    });
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(fails ? 'TEST_MINE: FAIL (' + fails + ')' : 'TEST_MINE: PASS');
    process.exit(fails ? 1 : 0);
})();
