'use strict';
/*
 * preview.js - the CarTV app's pages as PNG files, drawn on the PC (the kit's software canvas draws the same
 * words the car's renderer gets), with made-up channels and Jellyfin items. No SDK, no car.
 *
 *   python kit/tools/build.py av_cartv      (stages dist/av_cartv; the SDK step may fail without oap-sdk: fine)
 *   node tools/preview.js [outDir] [--lang=en_GB]   -> outDir/tv.png, acasa.png, iptv.png (default preview/; the car in Romanian)
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const stage = path.join(ROOT, 'dist', 'av_cartv');
const args = process.argv.slice(2), lang = (args.find((a) => /^--lang=/.test(a)) || '--lang=ro_RO').slice(7);   // --lang=en_GB: the car in English
const out = path.resolve(args.filter((a) => !/^--/.test(a))[0] || path.join(ROOT, 'preview'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!fs.existsSync(path.join(stage, 'source', 'javascript', 'app.js'))) { console.error('first: python kit/tools/build.py av_cartv'); process.exit(1); }

function fakeDaemon(sock) {
    const d = { got: [], conn: null };
    d.server = net.createServer((c) => {
        d.conn = c;
        let buf = '';
        c.setEncoding('utf8');
        c.on('data', (x) => { buf += x; let i; while ((i = buf.indexOf('\n')) >= 0) { d.got.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
        c.on('error', () => {});
    });
    d.send = (o) => d.conn && d.conn.write(JSON.stringify(o) + '\n');
    return new Promise((r) => d.server.listen(sock, () => r(d)));
}

// a flat picture with a soft diagonal, so tiles read as pictures (w x h RGBA)
function picture(w, h, rgb) {
    const b = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const k = 0.55 + 0.45 * (1 - (x / w + y / h) / 2), o = (y * w + x) * 4;
        b[o] = rgb[0] * k; b[o + 1] = rgb[1] * k; b[o + 2] = rgb[2] * k; b[o + 3] = 255;
    }
    return b.toString('base64');
}
const HUES = [[120, 60, 160], [40, 120, 90], [170, 90, 40], [40, 80, 160], [150, 40, 70], [60, 130, 140]];

const ch = (id, title, group, meta) => ({ id, kind: 'channel', title, group, meta: meta ? [meta] : [] });
const TV = [
    { title: 'Stiri', items: [ch('tvr-info', 'TVR Info', 'TVR (mncdn)'), ch('digi-24', 'Digi 24', 'Digi (rcs-rds)'), ch('u-1', 'Antena 3 CNN', 'AntenaPlay'),
        ch('u-2', 'Realitatea Plus', 'Realitatea'), ch('u-3', 'B1 TV', ''), ch('u-4', 'Euronews', '')] },
    { title: 'Generaliste', items: [ch('tvr-1', 'TVR 1', 'TVR (mncdn)'), ch('tvr-2', 'TVR 2', 'TVR (mncdn)'), ch('u-5', 'Antena 1', 'AntenaPlay'), ch('u-6', 'Kanal D', 'Kanal D')] },
    { title: 'Sport', items: [ch('u-7', 'AntenaSport', 'AntenaPlay'), ch('u-8', 'TVR Sport', 'TVR (mncdn)')] },
];
// (the daemon's ids: an episode "j" + 10, a show "s" + digits; its meta line is the card's date)
const ep = (id, title, meta, extra) => Object.assign({ id: 'j' + id, kind: 'episode', title, url: '/jf/' + id, date: meta }, extra || {});
const show = (id, title, meta) => ({ id: 's' + id.slice(1), kind: 'show', title, url: '/jf/s' + id, date: meta });
const ACASA = [
    { title: 'Continue watching', items: [ep('9000000001', 'S1 E8 | No No Monsters', 'Matlock', { duration_s: 2580 }), ep('9000000002', 'S1 E3 | The Rest of the World', 'Trinity', { duration_s: 3100 })] },
    { title: 'Next up', items: [ep('9000000003', 'S4 E2 | Episodul 2', 'Sex Education'), ep('9000000004', 'S1 E4 | Our Greatest Act of Violence', 'Trinity')] },
    { title: 'Series', items: [show('9000000011', 'Matlock', '2024'), show('9000000012', 'Trinity', '2026'), show('9000000013', 'Sex Education', '2019')] },
    { title: 'Recently added', items: [ep('9000000021', 'S4 E8 | Episodul 8', 'Sex Education'), ep('9000000022', 'S1 E19 | Tricks of the Trade', 'Matlock'), ep('9000000023', 'S1 E7 | Bigger Than Countries', 'Trinity')] },
];

// IPTV: the account's categories (show tiles /xt/<id>), a category's channels (x-<stream id>)
const XT_CATS = ['RO | Stiri', 'RO | Generaliste', 'RO | Sport', 'RO | Filme', 'RO | Copii', 'RO | Muzica', 'RO | Documentare', 'RO | Regionale',
    'UK | Entertainment', 'UK | News', 'UK | Sport', 'DE | Sport', 'DE | Filme', 'FR | General', 'IT | Sport', 'ES | Futbol'];   // more than fit: the list scrolls
const X0_GUIDE = 120;   // a point over the guide's category list (logical x)
const XT = [{ title: 'Categories', items: XT_CATS.map((t, i) => ({ id: 's' + (900 + i), kind: 'show', title: t, url: '/xt/' + (10 + i) })) }];
const XT_CH = ['Pro TV', 'Antena 1', 'Kanal D', 'Prima TV', 'Digi 24', 'Romania TV', 'TVR 1', 'National TV', 'Euforia'].map((t, i) => ({ id: 'x-' + (5000 + i), kind: 'channel', title: 'RO: ' + t, url: '/xt/11' }));

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cartv-pv-'));
    const sock = process.platform === 'win32' ? '\\\\.\\pipe\\cartv-pv-' + process.pid : path.join(dir, 'ctl.sock');
    const d = await fakeDaemon(sock);
    process.env.MGU_YT_SOCKET = sock;
    process.env.MGU_RENDERD_FILE = path.join(dir, 'stream.bin');
    process.env.MGU_YT_VIDEO = path.join(dir, 'video');
    const { headUnit } = require(path.join(ROOT, 'kit', 'tools', 'hu-stub'));
    const quiet = { info() {}, warn() {}, error() {}, debug() {} };
    const hu = headUnit(stage, { dataDir: dir, fresh: true, image: () => Promise.resolve(), log: quiet });
    const disp = hu.display;
    // pictures (mgu-render/1) are not on the software path: drawn here as pixel images (square corners)
    { const R = require(path.join(hu.kitDir, 'record')).Recorder; R.prototype.picture = function (id, x, y, w, h) { return this.image(id, x, y, w, h); }; }
    disp.own = () => true; disp.active = () => true;   // as on the car: the kit runs the screen (the rail, its targets)
    { const pres = disp.present.bind(disp); disp.present = (n, cv, si) => { hu.lastCv = cv; return pres(n, cv, si); }; }
    hu.ctx.signals = { watch: async (i, n, h) => { if (h && h.statusCarSpeed2) h.statusCarSpeed2({ speedVehicleCentreOfGravity: 0 }); return {}; },
        proxy: async (i) => ({ i }), set: async () => {}, call: async () => Promise.reject(new Error('no')), on: async () => {} };
    hu.ctx.hideButton = (id, hide) => disp.hideButton(id, hide);
    hu.ctx.onPageFocus = (fn) => { disp.onPageFocus = fn; };
    hu.ctx.focus = (k) => disp.focusPage(k);
    hu.ctx.hmiLanguage = () => lang;
    hu.start();
    const until = async (f, what) => { for (let k = 0; k < 100; k++) { if (f()) return; await sleep(30); } throw new Error('waited for ' + what); };
    await until(() => d.conn, 'the app');
    d.send({ ev: 'hello', service: '0.1.1', caps: ['loop', 'jellyfin', 'xtream', 'remote', 'health', 'live'] });
    d.send({ ev: 'auth', signed_in: false });
    d.send({ ev: 'jf_session', signed_in: true });
    // the daemon's side: pages and thumbnails on request
    let hue = 0;
    const answer = () => {
        d.got.splice(0).forEach((m) => {
            if (m.cmd === 'ap_explore') d.send({ ev: 'ap_explore', which: m.which, sections: m.which === 'acasa' ? ACASA : m.which === 'xtream' ? XT : TV });
            if (m.cmd === 'ap_show' && /^\/xt\//.test(m.url)) d.send({ ev: 'ap_show', url: m.url, title: 'RO | Stiri', items: XT_CH });
            if (m.cmd === 'thumb') d.send({ ev: 'thumb', id: m.id, w: 320, h: 180, rgba: picture(320, 180, HUES[hue++ % HUES.length]) });
        });
    };
    const { Canvas } = require(path.join(hu.kitDir, 'canvas')), { play } = require(path.join(hu.kitDir, 'record'));
    const frame = async () => { for (let k = 0; k < 6; k++) { answer(); await hu.loopFn(); await sleep(60); } };
    const snap = (name) => {
        const cv = hu.lastCv, c = new Canvas(cv.w || 1600, cv.h || 520);
        play(cv.words(), c);
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, name + '.png'), c.png());
        console.log('wrote ' + path.join(out, name + '.png') + ' (' + (cv.w || 1600) + 'x' + (cv.h || 520) + ')');
    };
    const tap = async (key) => {
        const t = (hu.lastCv.targets || []).find((x) => x.key === key);
        if (!t) throw new Error('no target ' + key + ' among ' + (hu.lastCv.targets || []).map((x) => x.key).slice(0, 30).join(' '));
        t.run(); await frame();
    };
    await hu.ui.open('VIEW');
    await frame();
    await tap('rail:tv'); snap('tv');
    await tap('rail:acasa'); snap('acasa');
    await tap('rail:xtream'); snap('iptv');
    // a finger dragging the category list up 150 px (logical px, as the kit's _touch takes them): it shows three rows further
    disp._touch(1, X0_GUIDE, 400);
    for (let k = 1; k <= 5; k++) disp._touch(2, X0_GUIDE, 400 - k * 30);
    disp._touch(3, X0_GUIDE, 250); await frame(); snap('iptv-scrolled');
    d.server.close();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
