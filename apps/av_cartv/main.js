'use strict';
/**
 * CarTV - Romanian TV channels (channels.json, through the service's tvfetch.py and live.js), by category on the
 * rail (Stiri, TV, Divertisment, Sport); a channel plays as a live video: no length, no seek, -10/+10 are the
 * previous / next channel of its row. Forked from AntenaPlay (below: RideTube's notes, mostly still true).
 *
 * RideTube - search and play videos through the car daemon av-cartv-d (ytd.js, a root service), which
 * fetches them on the car itself, plays the sound through BMW's own media player (the car's audio source)
 * and decodes the picture (ytdec) into
 * /dev/shm/mgu-video-cartv, which the renderer (mgu-render) draws in this app's layer (op 19).
 *
 * Screens (a TV-style dark look: YouTube's dark greys, neon pink and cyan, big 16:9 tiles):
 *   VIEW  (first) drawn page. Browsing: an icon rail on the left (Search, Home, Subscriptions,
 *         Watch later, Playlists; the page shown lit, a pink mark) and, right of it, rows of tiles: a 320 x 180
 *         thumb (its length in a pill), the title in up to two lines, "channel · 125K views · 1 day ago".
 *           home     shelves, each titled, turned sideways on their own: Continue watching, the account's
 *                    Home shelves (daemon `feed` shelves; an older daemon: its flat list as a grid), Watch later
 *           subs     the account's Subscriptions shelves (or the flat list as a grid)
 *           wl       a grid, four a row: Watch later
 *           results  the Search page (search.js): Type a search (parked only), Menu (the HMI menu), the recent
 *                    searches, Clear; then the last search's results, a grid
 *           pl       the account's playlists, a grid (the first video's picture, the video count); one opens as
 *           list     its videos, a grid (the controller pushed left at the rail: back to Playlists)
 *           library  (cap download) Continue watching and On this car: the downloads, played with no network
 *           Not signed in, on a feed page: the sign-in card, a QR code for google.com/device and the code to
 *           enter there (the daemon's TV device sign-in: it keeps the account, the app never sees a token).
 *           The page scrolls (a finger, the controller turned on the page); the controller pushed or turned onto
 *           a tile brings it into view (ctx.onPageFocus), the arrows at a shelf's edges turn it for a finger.
 *           Thumbs are asked only for the tiles drawn, and drawn from a pool of 56 picture ids.
 *           player   where the kit runs the screen: the video over the whole screen (no header, no bar), under
 *                    the overlay: back to the list and the title / channel (top), -10 s, play / pause,
 *                    +10 s (held: previous / next video) (middle), the progress bar with the times (bottom). A tap or the controller shows
 *                    it; it hides 4 s later while the picture plays (a tap beside the controls hides it at once);
 *                    preparing, paused, driving or no picture: it stays, with the "Preparing... N %" ring.
 *                    The controller pushed left goes back to the list (the HMI's BACK key closes the screen).
 *                    Where the HMI runs the screen: the video in a box under the header, over the HMI's bar.
 *         bar: none where the kit runs the screen (the rail and the overlay have its jobs; a "Playing" rail entry
 *         while something plays), so the pages reach the screen's bottom. Where the HMI runs the screen: all five
 *         (Play/Pause, -10 s, +10 s, the list / Now playing, Search), and the header has the page tabs (G.frame).
 *   MAIN  HMI menu (the Search page's Menu): the HMI's speller, Now playing, Results, Home, Subscriptions, Watch later, Playlists, recent
 *         searches / suggestions, then Sign in / Sign out (pressed twice), Send logs to the developer.
 *   logs  (a VIEW page) Send logs to the developer: from the menu or the player's error screen. Asks first (Send /
 *         Cancel; where the HMI runs the screen, the menu entry pressed again sends), then "Sending...", then the
 *         code the service's log relay answered (to quote in a GitHub issue) or why it was not sent.
 *   clock (a VIEW page) the wrong-clock warning: the service skips the certificate dates while the head unit's clock is
 *         wrong (hello's clock). Shown once an app session, the first time a page is drawn, until OK (or any page).
 *         The menu's info line keeps a short "Wrong clock" while it lasts.
 *
 * Video only while parked (kit parked.js), unless the "Video while driving" setting is on (for a car coded
 * for video in motion): driving off turns the picture off (daemon `video off`,
 * renderer DROP_VIDEO), the sound plays on; parked again, it comes back. The app stays ACTIVE
 * while hidden as long as sound plays (ctx.background), because closing the socket stops playback.
 * Never exits: every handler logs its errors.
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const QR = require('./kit/qr');
const { t: translate, plural, dict, getLanguage, setLanguage, languages, BAKED } = require('./kit/i18n');

function message(key, values) {
    return translate(key).replace(/\{(\w+)\}/g, (_, name) => String(values[name]));
}
// a sentence the catalog has as a whole, else the English one (never translate()'s word-by-word mix of the two)
function whole(key, values) {
    const s = Object.prototype.hasOwnProperty.call(dict, key) ? translate(key) : key;
    return values ? s.replace(/\{(\w+)\}/g, (_, name) => String(values[name])) : s;
}
// "{count} video" / "{count} videos" for n: the catalog's plural row (one form per plural rule: Russian has three),
// else the English form as before (through tr: translate, or whole for a page that never mixes)
function count(n, one, other, tr) {
    const s = Object.prototype.hasOwnProperty.call(dict, one + '|' + other) ? plural(n, one, other) : (tr || translate)(n === 1 ? one : other);
    return s.replace(/\{count\}/g, String(n));
}
const { setImage } = require('./kit/record');
const { HMI } = require('./kit/display');
const Parked = require('./kit/parked');
const { Touchpad, TouchMode, MODE: PAD_MODE } = require('./kit/touchpad');
const { Ctl, Model, clock, SOCKET, FEEDS, SHELF_MAX, followStoreProxy, driveLock, AP_CATS } = require('./yt');
const { spell } = require('./speller');

const W = 1600, H = 520;
const BOX = { x: 12, y: 38, w: 1576, h: 432 };          // the video, in the page's visible part (y 38..520)
const VID = 1, VPATH = process.env.MGU_YT_VIDEO || '/dev/shm/mgu-video-cartv';     // (env: tests)
const POOL0 = 8, POOL = 56;                               // picture ids POOL0.. for the thumbs drawn (a pool, by video)
let TOP = 38;                                            // the page shows from here down (the kit: y 38..520 + extra; fill: 12, inset())
const RAIL0 = 116, TILE_X = 136;                         // the icon rail, x 12..116, and the first tile's left
let RX = 0, FILL = false, RAIL_W = RAIL0, X0 = TILE_X;                 // inset() moves both right of the HMI's back arrow column
let TW = 320, TH = 180, PITCH = 348;                     // tiles: 16:9 thumbs, four a row, the fifth peeking (inset())
let PER_ROW = 4;
let TILE_H = TH + 98, GUIDE = false;   // GUIDE: the TV guide's channel cards (drawChannelTile)
const HEAD_H = 50, SHELF_GAP = 30, GRID_GAP = 22;   // a tile with its text; a shelf's title row
const VOL_MS = 2000;                                     // the volume pill shows this long after a change
const VOL_VIS_MAX = 100, VOL_RAW_MAX = 60;               // visual scale is 0..100; raw MainSink fallback starts at 60 and grows if higher
const MSP_ENT_VOL = 44, NT_ENT_VOL = 1, NT_ACT_VOL = 91; // CommandControl MainSink visual volume property and notifications
const OVERLAY_MS = 4000;                                 // the player's controls hide this long after a tap (playing)
const SEARCH_MS = 8000;                                  // a search with no answer by then is an error on screen
// CarTV: suggested searches, looked for in the channel names
const SUGGEST = ['TVR', 'Digi', 'Antena', 'Kanal D', 'Realitatea', 'Sport'];
const SLOTS = ['BTN_S1', 'BTN_S2', 'BTN_S3', 'BTN_S4', 'BTN_S5', 'BTN_S6'];
const TABS = ['tv', 'acasa', 'xtream'];   // CarTV 0.2: the pages (the software path's header tabs)
const OLD_TV = ['emisiuni', 'seriale', 'filme', 'sport'];   // the old rail's TV pages (now one: tv)
const NAMES = { home: 'Home', subs: 'Subscriptions', wl: 'Watch later', pl: 'Playlists', list: 'Playlist', results: 'Results', hist: 'History', health: 'Health check', remote: 'Phone remote', library: 'Library',
    emisiuni: 'News', seriale: 'TV', filme: 'Entertainment', sport: 'Sport', tv: 'TV live', acasa: 'Home', xtream: 'IPTV', show: 'Show', signin: 'Sign in' };
const FEED_MS = 15000;                                   // a feed with no answer by then is an error on screen
const SIGNIN_URL = 'https://www.google.com/device';
const APP_VERSION = String(mgu.SPEC.version).split('-')[0];   // (a localized build's "0.3.12-zh.cn.4": the release's)
// hello's lang and region (YouTube's hl and gl) follow the car's iDrive language setting ("de_DE" -> de, DE;
// "en_GB" -> en, GB): the country always, the language on Auto; a language picked by hand is that language.
// No car setting (an emulator, an SDK without it): the display language alone, no region.
const carLocale = (hmi) => { const m = /^([a-z]{2})[_-]([A-Z]{2})/.exec(String(hmi || '')); return m ? { lang: m[1], region: m[2] === 'UK' ? 'GB' : m[2] } : null; };
const helloLang = (lang, hmi, auto) => {
    const car = carLocale(hmi), l = String(lang).split('-')[0];
    return car ? { lang: auto ? car.lang : l, region: car.region } : { lang: l };
};
const CLOCK_MSG = 'The head unit\'s clock is wrong (it says {date}). CarTV is skipping the certificate date check so channels still play. While the clock is wrong, the security of the app and of your car can be compromised. Set the car\'s date and time to fix it.';
const RISK_MSG = 'Video while driving is only for passengers, in a car coded for video in motion. The driver must never watch it. Follow the law where you drive. You use this setting at your own risk: the authors of CarTV are not responsible for any misuse, accident, fine or damage.';
const LOGS_MS = 45000;                                   // a log report with no answer by then failed (the service gives up at 31 s)
const LOGS_ERR = { closed: 'Log reporting is closed for now', busy: 'Too many reports right now - try again later',
    offline: 'No connection - try again later', failed: 'Sending failed - try again later', old: 'Sending logs needs a newer av-cartv-d tool on the car' };

process.on('uncaughtException', (e) => { try { mgu.log.error('uncaught', e); } catch (x) { /* nothing left to log with */ } });

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        // What's new (news.js): read before anything is saved, so a first install is told from an update
        const news = require('./news'), newsAt = news.due(settings.get('seen_series'), fs.existsSync(settings.file), APP_VERSION);
        let newsDue = false, newsFrom = 'tv';   // (CarTV: no What's new page yet)
        if (settings.get('seen_series') !== newsAt.seen) settings.set('seen_series', newsAt.seen);
        // the Language setting: a catalog the package has, else Auto: the car's HMI language when there is a catalog
        // for it (ru_RU, zh_CN, fr_FR, nl_NL...), else the package's own (English; a zh-CN build's Chinese)
        const pickLanguage = () => {
            const want = settings.get('language') || 'auto', have = languages();   // CarTV 0.2.1: the car's language by default
            if (want !== 'auto') return have.indexOf(want) >= 0 ? want : BAKED;
            const hmi = String((ctx.hmiLanguage && ctx.hmiLanguage()) || ''), tag = /^zh_CN/.test(hmi) ? 'zh-CN' : /^[a-z]{2}(?=[_-]|$)/.test(hmi) ? hmi.slice(0, 2) : null;
            return tag && have.indexOf(tag) >= 0 ? tag : 'en';   // a car in a language with no catalog: English
        };
        setLanguage(pickLanguage());
        const hello = () => Object.assign({ app: APP_VERSION }, helloLang(getLanguage(), ctx.hmiLanguage && ctx.hmiLanguage(),
            (settings.get('language') || 'auto') === 'auto'));
        let helloSent = JSON.stringify(hello());
        const parked = Parked.watch(ctx, log, { strict: true });
        const lock = driveLock(settings);   // Video while driving counts only once switched on while parked (yt.js)
        // the disclaimer (risk page): switched on, the setting counts only once I agree is pressed; already on at start = agreed before
        let riskAgreed = settings.get('video_driving') === true, riskAsk = false, riskFrom = 'tv';
        const noVideo = () => lock(settings.get('video_driving') === true && riskAgreed, parked.moving());

        /* ---------- the daemon ---------- */
        const ctl = new Ctl(process.env.MGU_YT_SOCKET || SOCKET, log);
        const ctl2 = ctl;   // (drawFull's own ctl() draws its controls; it reaches the socket by this name)
        const model = new Model((o) => ctl.send(o), JSON.parse(helloSent));
        // yt-dlp updates (the daemon fetches the newest yt-dlp release itself): the setting, told on connect and on a change
        model.ytdlpAuto = settings.get('ytdlp_auto') !== false;
        const proxySwitch = followStoreProxy(settings, model);   // the MGU Store's proxy for RideTube too (the address is the Store's)
        model.autoDl = Number(settings.get('auto_download')) || 0;   // (0.6.0) new Subscriptions videos kept on the car, on Wi-Fi
        settings.onChange((key, value) => { if (key === 'ytdlp_auto') model.setYtdlpAuto(value !== false); proxySwitch(key, value); if (key === 'auto_download') model.setAutoDl(value); });
        let mode = 'tv', browse = 'tv', dirty = true;   // browse: the list the player goes back to
        // the page's loop (ctx.loop, end of run): input that comes through signals, not the kit, kicks it
        let viewLoop = null;
        const kick = () => { if (viewLoop) viewLoop.kick(); };
        const changed = () => { dirty = true; if (ctx.background) ctx.background('playing', model.active()); labels(); };
        const isFeed = (m) => FEEDS.indexOf(m) >= 0;
        // a feed tab (or Playlists): signed in, (re)load it; signed out, ask for a sign-in code (the daemon says the one
        // shown again). A new device flow starts only from here (show), the account button or the page's "tap" - never on its own
        const openFeed = () => {
            if (AP_CATS.indexOf(mode) >= 0) { model.cat(mode); return; }
            if (mode === 'signin' && model.connected) model.apSession();
            if (!isFeed(mode) && mode !== 'pl') return;
            if (model.auth.state !== 'signed_in') { model.authStart(); return; }
            if (mode === 'pl') { model.loadPlaylists(); return; }
            model.feed(mode);
            if (mode === 'home') model.feed('wl');
            if (mode === 'subs') model.loadChannels();                    // Home's last shelf (one request at a time: idempotent)
        };
        const backKey = {};                              // page -> the tile the controller was on when it was left
        let clockSeen = false, clockFrom = 'tv';   // the wrong-clock warning: shown once this app session, left from there
        function show(m) {
            if (m === 'menu') { ui.open('MAIN'); return; }   // CarTV: the rail's Menu (the channel lists, Health check, the settings)
            if (mode === 'clock' && m !== 'clock') clockSeen = true;
            if (mode === 'risk' && m !== 'risk' && riskAsk) { riskAsk = false; settings.set('video_driving', false); }   // left without I agree
            if (m === 'risk') riskAsk = true;
            if (m !== mode) { dirty = true; if (laid.mode === mode && laid.where[focusKey]) backKey[mode] = focusKey; }   // (a tile of this page)
            mode = m;
            if (m !== 'player' && m !== 'logs' && m !== 'clock' && m !== 'risk' && m !== 'news' && m !== 'signin') browse = m; else if (m === 'player') wake();
            openFeed(); sync(); labels();
        }
        function goBack(m) {
            show(m);
            if (backKey[m] && ctx.focus) ctx.focus(backKey[m]);
        }
        let remote = null;   // the phone remote page (cap remote; below, with the other pages)
        ctl.on('up', () => { model.setConnected(true); openFeed(); changed(); });   // (the page shown: its category asked now)
        ctl.on('down', () => { model.setConnected(false); if (remote) remote.down(); changed(); });
        // the service's own words (section titles, a tile's note) are English: in the car's language here
        const TILE_NOTES = /^(added by you|not 24\/7)$/;
        // a phone video's "channel" (the service's words; "De pe telefon" from a service before 0.2.1)
        const chanName = (c) => (c === 'From the phone' || c === 'De pe telefon' ? whole('From the phone') : c);
        const ownWords = (t) => { const x = /^My sources(: .*)?$/.exec(t); return x ? translate('My sources') + (x[1] || '') : whole(t); };
        function localize(m) {
            const fix = (items) => (Array.isArray(items) ? items : []).forEach((it) => { if (it && typeof it.meta === 'string' && TILE_NOTES.test(it.meta)) it.meta = whole(it.meta); });
            if (m.ev === 'ap_explore' && Array.isArray(m.sections)) m.sections.forEach((sc) => { if (sc && typeof sc === 'object') { if (typeof sc.title === 'string') sc.title = ownWords(sc.title); fix(sc.items); } });
            if (m.ev === 'results') fix(m.items);
            if (m.ev === 'ap_show') fix(m.items);
        }
        ctl.on('msg', (m) => {
            localize(m);
            model.onMsg(m);
            if (m.ev === 'typed_done') typedDone(m);
            if (m.ev === 'hello') model.loop(repeatOn());   // Repeat holds per connection on the service: said again on each hello
            if (remote) remote.onMsg(m);
            if (m.ev === 'error') log.warn('av-cartv-d: ' + m.msg);
            if (m.ev === 'state') log.info('av-cartv-d: ' + m.state + (m.id ? ' ' + m.id : ''));
            if (m.ev === 'ap_session') {
                log.info('av-cartv-d: AntenaPlay ' + (m.signed_in === true ? 'signed in' : m.signed_in === false ? 'signed out' : 'session unknown'));
                if (m.signed_in === true && mode === 'signin') { const w = waiting; waiting = null; if (w) play(w.id, w.it, w.list); else goBack(browse); }
            }
            if (m.ev === 'state' && m.state === 'error' && /^signed out/.test(String(model.error || ''))) {   // the site no longer knows the session
                model.apSigned = false; waiting = { id: model.id, it: model.item(model.id), list: null }; show('signin');
            }
            changed();
        });
        ctl.connect();

        /* ---------- hidden channels (a channel page's Hide), members-only videos (a setting) ---------- */
        const HIDDEN = path.join(ctx.dataDir, 'hidden.json');
        let hidden = [];
        try { hidden = JSON.parse(fs.readFileSync(HIDDEN, 'utf8')).filter((s) => typeof s === 'string'); } catch (e) { /* none yet */ }
        function toggleHidden(name) {
            hidden = hidden.indexOf(name) >= 0 ? hidden.filter((x) => x !== name) : hidden.concat(name);
            try { fs.writeFileSync(HIDDEN, JSON.stringify(hidden)); } catch (e) { log.warn('hidden: ' + e.message); }
            dirty = true;
        }
        // what Home, Subscriptions, Watch later and Search show (a channel's own page shows all)
        const shown = (items) => noShorts(items).filter((r) => hidden.indexOf(r.channel) < 0 && !(r.members && !settings.get('members')));
        // Shorts (tiles the service marks short): only with the Show Shorts setting, a channel's own page too
        const noShorts = (items) => (settings.get('shorts') ? items : items.filter((r) => !r.short));

        /* ---------- searches: the Search page (search.js) and the HMI menu: recent first, then suggestions ---------- */
        // a short note over the page's foot for 4 s (a live tile pressed, typing pressed while driving)
        let note = null;
        const flash = (text) => { note = { text, until: Date.now() + 4000 }; dirty = true; };
        let toResults = false;                       // a search just run: its results brought into view when they come
        const page = require('./search')({ settings, legacy: path.join(ctx.dataDir, 'recent.json'), model, t: translate, whole, message,
            moving: () => noVideo(), type: () => typeSearch(true), run: (q) => search(q), menu: () => ui.open('MAIN'), flash,
            changed: () => { showSlots(); dirty = true; }, glyphs: () => ({ KEYS, ALL, X: (cv, x, y, c) => xGlyph(cv, x, y, 22, c) }) });
        let suggestions = SUGGEST.map(translate);
        const slots = () => { const recent = page.list(); return recent.concat(suggestions.filter((s) => recent.indexOf(s) < 0)).slice(0, SLOTS.length); };
        const showSlots = () => slots().forEach((s, i) => ui.text(SLOTS[i], s, 0, 'Text', { literal: true }));
        // quiet: a phone remote's search, shown in the app without bringing it to the front
        function search(q, quiet) {
            q = String(q || '').trim();
            if (!q) return false;
            page.add(q);
            showSlots();
            model.search(q);               // (not sent: the results screen says why)
            toResults = true;
            show('results');
            if (!quiet) ui.open('VIEW');
            return true;
        }
        // the HMI's speller, parked or with Video while driving agreed to (the same lock as the picture): from the menu
        // (an error or why not in its info line), or the Search page (left without a search: back on the page)
        function typeSearch(fromPage) {
            if (noVideo()) {
                if (fromPage) flash(translate('Typing works only while parked, or with Video while driving on'));
                else ui.text('MAIN_INFO', translate('Typing works only while parked, or with Video while driving on'), 0, 'Text', { literal: true });
                return Promise.resolve();
            }
            return spell(ctx.app, translate('Search channels'))
                .then((t) => { if (!search(t) && fromPage) ui.open('VIEW'); })
                .catch((e) => {
                    const why = translate('The keyboard did not open: ') + (e.message || e);
                    log.warn('speller: ' + (e.message || e));
                    if (fromPage) { flash(why); ui.open('VIEW'); } else ui.text('MAIN_INFO', why, 0, 'Text', { literal: true });
                });
        }
        ui.onClick('BTN_SEARCH', () => typeSearch(false));
        SLOTS.forEach((b, i) => ui.onClick(b, () => search(slots()[i])));
        ui.onClick('BTN_NOW', () => { show('player'); ui.open('VIEW'); });
        ui.onClick('BTN_CLOSE', () => { closeVideo(); info(); });
        ui.onClick('BTN_RESULTS', () => { show('results'); ui.open('VIEW'); });
        [['BTN_HOME', 'tv'], ['BTN_SUBS', 'acasa'], ['BTN_WL', 'xtream'], ['BTN_PL', 'results']].forEach(([b, m]) => ui.onClick(b, () => { show(m); ui.open('VIEW'); }));
        // 0.4.0 services (caps; labels() hides the entries otherwise): History; the health check, run on each press
        ui.onClick('BTN_HIST', () => { if (model.can('hist')) { show('hist'); ui.open('VIEW'); } });
        ui.onClick('BTN_LIB', () => { if (model.can('download')) { show('library'); ui.open('VIEW'); } });
        ui.onClick('BTN_HEALTH', () => { if (model.can('health')) { model.runHealth(); show('health'); ui.open('VIEW'); } });
        // 0.4.3 (cap remote): the phone remote page; pressed again there where the HMI runs the screen (no button drawn): on / off
        ui.onClick('BTN_REMOTE', () => {
            if (!model.can('remote') || !remote) return;
            const hmiScreen = !(ctx.display && ctx.display.own && ctx.display.own());
            if (hmiScreen && mode === 'remote') remote.toggle(); else remote.refresh();
            show('remote');
            ui.open('VIEW');
        });
        // CarTV 0.3.0 (cap typed): a source or an account typed with the iDrive's keyboard - for a car with no Wi-Fi hotspot
        // (no phone page). Parked only (as Search). Each field its own keyboard; left without OK: nothing sent. The answer
        // (typed_done) comes as a note on the page it opens
        let typing = false;
        function typeIn(fields, send) {
            const why = noVideo() ? translate('Typing works only while parked, or with Video while driving on') : !model.connected ? OFF : !model.can('typed') ? translate('Update the CarTV service (av-cartv-d) in the MGU Store') : null;
            if (why) { ui.text('MAIN_INFO', why, 0, 'Text', { literal: true }); return; }
            if (typing) return;
            typing = true;
            const got = [];
            const next = (i) => {
                if (i >= fields.length) { typing = false; send(got); return undefined; }
                return spell(ctx.app, fields[i]).then((t) => {
                    t = t === null || t === undefined ? null : String(t).trim();
                    if (!t && i < fields.length) { typing = false; ui.open('MAIN'); return undefined; }   // left: nothing sent
                    got.push(t); return next(i + 1);
                });
            };
            Promise.resolve().then(() => next(0)).catch((e) => {
                typing = false;
                log.warn('speller: ' + (e.message || e));
                ui.text('MAIN_INFO', translate('The keyboard did not open: ') + (e.message || e), 0, 'Text', { literal: true });
            });
        }
        // a server typed with no scheme ("192.168.1.5:8096"): http://
        // the keyboard may capitalize the first letter or put a space after a dot: none of it in a server's address
        const withScheme = (u) => { u = String(u).replace(/\s+/g, ''); const m = /^(https?):\/\//i.exec(u); return m ? m[1].toLowerCase() + '://' + u.slice(m[0].length) : 'http://' + u; };
        ui.onClick('BTN_ADDSRC', () => typeIn([translate('M3U or stream address')], ([url]) => {
            ctl.send({ cmd: 'add_source', url: withScheme(url) }); flash(translate('Checking the address...')); show('tv'); ui.open('VIEW');
        }));
        ui.onClick('BTN_JF', () => typeIn([translate('Jellyfin server'), translate('Jellyfin user'), translate('Jellyfin password')], ([server, user, password]) => {
            ctl.send({ cmd: 'jf_login', server: withScheme(server), user, password }); flash(translate('Connecting to Jellyfin...')); show('acasa'); ui.open('VIEW');
        }));
        ui.onClick('BTN_XT', () => typeIn([translate('IPTV server'), translate('IPTV user'), translate('IPTV password')], ([server, user, password]) => {
            ctl.send({ cmd: 'xt_login', server: withScheme(server), user, password }); flash(translate('Connecting to IPTV...')); show('xtream'); ui.open('VIEW');
        }));
        const TYPED_ERR = { wrong: 'Wrong user or password', offline: 'The server is not reachable', bad: 'That address does not look right', inactive: 'The IPTV account is not active',
            busy: 'Still checking the last one - try again in a moment', 'too many': 'Too many wrong tries - wait 10 minutes', failed: 'It did not work - try again' };
        function typedDone(m) {
            if (m.ok) {
                flash(m.what === 'source' ? message('Added: {count} - {n} in My sources', { count: m.added || 0, n: m.n || 0 }) : m.what === 'jellyfin' ? translate('Connected to Jellyfin') : translate('Connected to IPTV'));
                const pg = m.what === 'source' ? 'tv' : m.what === 'jellyfin' ? 'acasa' : 'xtream';
                model.cat(pg, true);
                return;
            }
            const e = String(m.error || 'failed'), t = (m.what === 'source' ? '' : (m.what === 'jellyfin' ? 'Jellyfin' : 'IPTV') + ': ') + (TYPED_ERR[e] ? translate(TYPED_ERR[e]) : whole(e));
            flash(t); note.until = Date.now() + 10000;
            ui.text('MAIN_INFO', t, 0, 'Text', { literal: true });
            log.warn('typed ' + m.what + ': ' + e);
        }
        // Send logs to the developer: the logs page asks first; pressed again there (the HMI's own screen has no Send button), sends
        let logsFrom = 'tv';
        function openLogs() {
            const hmiScreen = !(ctx.display && ctx.display.own && ctx.display.own());   // (no Send button drawn there)
            if (hmiScreen && mode === 'logs' && model.logs && model.logs.state === 'confirm') { model.sendLogs(APP_VERSION); return; }
            if (mode !== 'logs') logsFrom = mode;
            model.askLogs();
            show('logs');
        }
        ui.onClick('BTN_LOGS', () => { openLogs(); ui.open('VIEW'); });
        // CarTV: Delete my sources (pressed twice within 5 s: all of "Sursele mele" gone from this car)
        let clearArmed = null;
        ui.onClick('BTN_CLEARSRC', () => {
            if (!clearArmed) {
                clearArmed = setTimeout(() => { clearArmed = null; ui.text('BTN_CLEARSRC', translate('Delete my sources')); }, 5000);
                ui.text('BTN_CLEARSRC', translate('Press again to delete them'));
                return;
            }
            clearTimeout(clearArmed); clearArmed = null;
            ui.text('BTN_CLEARSRC', translate('Delete my sources'));
            ctl.send({ cmd: 'clear_sources' });
        });
        model.onSourcesDone = (r) => {
            const t = r.ok ? (r.did === 'clear' ? translate('My sources deleted') : translate('Source deleted')) : translate('Could not delete it');
            flash(t);
            ui.text('MAIN_INFO', t, 0, 'Text', { literal: true });
            changed();
        };
        // Sign in: the Home tab shows how (after a failed try, asks again). Sign out: pressed twice within 5 s
        let signOutArmed = null;
        ui.onClick('BTN_ACCOUNT', () => {
            if (model.apSigned !== true) { show('signin'); ui.open('VIEW'); return; }
            if (!signOutArmed) { signOutArmed = setTimeout(() => { signOutArmed = null; labels(); }, 5000); labels(); return; }
            clearTimeout(signOutArmed); signOutArmed = null;
            model.apSignOut();
            labels();
        });
        showSlots();

        function info() {
            let s;
            if (!model.connected) s = translate('The RideTube service (av-cartv-d) is not running');
            else if (model.searchError) s = translate('Search: ') + whole(model.searchError);
            else if (model.error) s = translate('Error: ') + whole(model.error);
            else if (model.active()) s = (model.state === 'preparing' ? message('Preparing {percent} %: ', { percent: Math.round(model.pct) }) : model.state === 'paused' ? translate('Paused: ') : translate('Playing: ')) + model.title;
            else s = translate('Search, or pick a recent search below');
            if (model.connected && model.clock) s = whole('Wrong clock ({date}): security reduced', { date: model.clock }) + ' · ' + s;
            ui.text('MAIN_INFO', s, 0, 'Text', { literal: true });
        }
        info();
        setInterval(() => { try { model.checkSearch(Date.now(), SEARCH_MS); model.checkFeeds(Date.now(), FEED_MS); model.checkLogs(Date.now(), LOGS_MS); if (ui.isVisible('MAIN')) info(); } catch (e) { log.error('info', e); } }, 1000);

        /* ---------- playing ---------- */
        // the decoder's picture size. Full-screen layout: the whole screen, for the full view (ytdec fits, or
        // fills when that crops at most 15 %; the fill setting, on by default, always crops); the player draws the same frame
        // smaller (op 19 fits it into vbox, below). The daemon has no rect change, so the size is the full view's
        // from the start. Else the box in screen pixels.
        function rect() {
            const pl = ctx.display && ctx.display.place, s = (pl && pl.scale) || 1;
            const even = (v, max) => Math.min(max, Math.max(16, Math.round(v / 2) * 2));
            if (pl && pl.full) return even(pl.w, 2048) + 'x' + even(pl.h, 2048);
            return even(BOX.w * s, 1920) + 'x' + even(BOX.h * s, 720);
        }
        // where op 19 draws: x, y, w, h fitted to the aspect of the rect the video was played with (ytdec keeps it for the
        // whole play, a layout change too). The service (0.5.6, noUpscale) sends the picture alone at the video's size, no
        // bars, which the renderer fits in here: the place the bars put it (an older service's frame fills this exactly)
        let playRect = null;
        let delArmed = null;   // CarTV: the player's Delete source, armed by a first press {id, until}
        function vbox(x, y, w, h) {
            const r = (playRect || rect()).split('x'), a = r[0] / r[1];
            return w / h > a ? [x + (w - h * a) / 2, y, h * a, h] : [x, y + (h - w / a) / 2, w, w / a];
        }
        // it: the tile tapped (its title and channel show while the video is prepared)
        // list: the shelf, or the whole grid, it was picked from; the videos after it play next when one ends (autoplay)
        const QUALITIES = ['auto', '720', '480', '360'];   // app.json's Video quality values, in the button's order
        // queue: the list's videos after the one playing (next first); prevs: those before it (the nearest last)
        let queue = [], prevs = [], nextAt = 0;
        const playable = (r) => r && !r.act && !r.live && (r.kind === 'channel' || /^[\w-]{11}$/.test(r.id));
        // a live stream (live:true): the service can't play it yet, so it is not asked; a short note on the page says so
        // stay: play it without showing the player (a steering-wheel skip while browsing, the sound playing on)
        let waiting = null;   // the play asked while signed out: started once the phone has signed the car in
        function play(id, it, list, stay) {
            if (it && it.live) { flash(whole("Live videos can't be played yet")); return; }
            if (!stay) show('player');
            if (list) {
                const i = list.findIndex((r) => r.id === id);
                queue = list.slice(i + 1).filter(playable);
                prevs = list.slice(0, Math.max(0, i)).filter(playable);
            }
            nextAt = 0;
            if (model.id === id && model.active()) return;
            playRect = rect();
            model.play(id, playRect, settings.get('fill') !== false, it, { quality: settings.get('quality'), skip: sbSkip(), noUpscale: true, next: upcoming() });
        }
        // what plays next, for the cluster's and head-up display's list (the service lists them after the one playing)
        function upcoming() {
            return queue.slice(0, 5).map((r) => ({ id: r.id, title: String(r.title || ''), channel: String(r.channel || '') }));
        }
        // the one playing, as a list item (what Previous and Next step over)
        const current = () => model.item(model.id) || { id: model.id, title: model.title, channel: model.channel };
        // Next / Previous in the list the video came from: the steering wheel (steer, below), the podcast view's Next,
        // autoplay. Previous: back to the start when more than 3 s in or
        // nothing is before it (as music players do), else the video before it
        // watch-next (cap related): the first video YouTube lists after the one playing worth playing (not itself, not
        // one just played, not a Short unless they show); undefined while that list is on its way (asked here once)
        function relatedNext() {
            const r = model.related;
            if (!model.can('related') || !model.id) return null;
            if (!r || r.id !== model.id) return model.loadRelated(model.id) ? undefined : null;
            if (r.loading) return undefined;
            return r.items.find((x) => playable(x) && x.id !== model.id && !prevs.some((p) => p.id === x.id) && (!x.short || settings.get('shorts'))) || null;
        }
        // a next waiting for that list {id, stay, until}: played when it comes (also hidden: the wheel works then),
        // dropped once another video plays, it was closed, or after 20 s
        let relWait = null;
        model.onRelated = () => {
            const w = relWait;
            relWait = null;
            if (w && w.id === model.id && Date.now() < w.until && (model.active() || model.state === 'ended')) { skipNext(w.stay, true); changed(); }
        };
        // related: with the list done, the first related video (a steering-wheel tap, autoplay)
        function skipNext(stay, related) {
            if (!queue.length && related) {
                const r = relatedNext();
                if (r === undefined) { relWait = { id: model.id, stay, until: Date.now() + 20000 }; return true; }
                if (r) queue.push(r);
            }
            if (!queue.length) return false;
            if (model.id) prevs.push(current());
            const r = queue.shift();
            play(r.id, r, null, stay);
            return true;
        }
        function skipPrev(stay) {
            if (!model.id) return false;
            if (model.live && !prevs.length) return false;   // a channel: no start to go back to
            if (!model.live && (model.elapsed > 3000 || !prevs.length)) {
                if (model.state === 'playing' || model.state === 'paused') model.skip(-model.elapsed);
                else play(model.id, current(), null, stay);                  // ended or failed: from the start again
                return true;
            }
            queue.unshift(current());
            const r = prevs.pop();
            play(r.id, r, null, stay);
            return true;
        }
        // Close: the video ends here and now (the daemon stops the sound, gives the speakers back and ends the decoder),
        // nothing plays next, and the list it came from shows again
        function closeVideo() {
            if (!model.active() && model.state !== 'ended' && model.state !== 'error') return;
            queue = []; prevs = []; nextAt = 0;
            model.stop();
            goBack(browse);
        }
        /* ---------- Repeat (a setting, toggled in the player and the menu): the service loops the video ---------- */
        // at the video's end it plays again from 0 with nothing torn down: no `ended`, no Up next, no new lookup or audio
        // fetch, only a stream's video window from 0 (service 0.5.8, cap loop; an older one: no Repeat shown)
        const repeatOn = () => settings.get('repeat') === true;
        const canRepeat = () => model.can('loop');
        function toggleRepeat() { settings.set('repeat', !repeatOn()); model.loop(repeatOn()); dirty = true; labels(); }
        // two arrows chasing round: the Repeat control's glyph (k: its size)
        const repeatGlyph = (cv, x, y, c, k) => {
            k = k || 1;
            cv.strokeRoundRect(x - 20 * k, y - 12 * k, 40 * k, 24 * k, 9 * k, Math.max(2, 3.5 * k), c);
            cv.quad([[x + 2 * k, y - 20 * k], [x + 12 * k, y - 12 * k], [x + 2 * k, y - 4 * k], [x + 2 * k, y - 20 * k]], c);
            cv.quad([[x - 2 * k, y + 4 * k], [x - 12 * k, y + 12 * k], [x - 2 * k, y + 20 * k], [x - 2 * k, y + 4 * k]], c);
        };
        // an X: the Close control's glyph
        const xGlyph = (cv, x, y, r, c) => { cv.line(x - r, y - r, x + r, y + r, 6, c); cv.line(x - r, y + r, x + r, y - r, 6, c); };
        // from render: ended with a next one -> 5 s to see what comes, then it plays (back to the list cancels)
        // the list done: the first related video instead (watch-next)
        function autoNext() {
            const up = model.state === 'ended' && mode === 'player' ? queue[0] || relatedNext() : null;
            if (!up) { nextAt = 0; return null; }
            if (!nextAt) { nextAt = Date.now() + 5000; wake(); }
            if (Date.now() < nextAt) return up;
            skipNext(false, true);
            return null;
        }
        let lastPlay = null, lastList = null, lastAcct = null, lastCaps = null, lastRepeat = null;
        function labels() {
            const caps = [false, model.can('health'), model.can('remote'), model.can('download'), canRepeat(), model.can('typed')];
            if (String(caps) !== lastCaps && ui.visible) { lastCaps = String(caps); ui.visible('BTN_HIST', caps[0]); ui.visible('BTN_HEALTH', caps[1]); ui.visible('BTN_REMOTE', caps[2]); ['BTN_ADDSRC', 'BTN_JF', 'BTN_XT'].forEach((b) => ui.visible(b, caps[5])); ui.visible('BTN_LIB', caps[3]); ui.visible('BTN_REPEAT', caps[4]); }
            const p = model.state === 'playing' ? 'Pause' : 'Play';
            if (p !== lastPlay) { lastPlay = p; ui.text('BTN_PLAY', translate(p)); }
            const rp = repeatOn() ? 'Repeat on' : 'Repeat off';
            if (rp !== lastRepeat) { lastRepeat = rp; ui.text('BTN_REPEAT', translate(rp)); }
            const l = mode === 'player' ? NAMES[browse] : model.active() ? 'Now playing' : 'Player';
            if (l !== lastList) { lastList = l; ui.text('BTN_LIST', translate(l)); }
            const a = model.apSigned !== true ? 'Sign in' : signOutArmed ? 'Press again to sign out' : 'Sign out';
            if (a !== lastAcct) { lastAcct = a; ui.text('BTN_ACCOUNT', translate(a)); }
        }
        ui.onClick('BTN_PLAY', () => model.toggle());
        ui.onClick('BTN_REPEAT', toggleRepeat);
        ui.onClick('BTN_RW', () => { if (model.live) skipPrev(false); else model.skip(-10000); });
        ui.onClick('BTN_FF', () => { if (model.live) skipNext(false); else model.skip(10000); });
        ui.onClick('BTN_LIST', () => show(mode === 'player' ? browse : 'player'));
        if (ctx.onTab) ctx.onTab((i) => { if (TABS[i]) show(TABS[i]); });
        ui.onClick('BTN_FIND', () => ui.open('MAIN'));
        // where the kit runs the screen: no bar at all (the rail and the player's overlay do its jobs), so the
        // pages reach the screen's bottom; the HMI's own screen keeps all five
        if (ctx.hideButton) ['BTN_PLAY', 'BTN_RW', 'BTN_FF', 'BTN_LIST', 'BTN_FIND'].forEach((b) => ctx.hideButton(b, true));
        labels();

        /* ---------- the player's overlay (where the kit runs the screen): shown on a tap or the controller ---------- */
        // the knob turned on the progress bar: 10 s a detent, one seek once it rests 350 ms (the bar moves at once)
        let pend = 0, pendT = null;
        function turnSeek(d) {
            if (model.state !== 'playing' && model.state !== 'paused') return;
            pend += d * 10000; wake();
            clearTimeout(pendT);
            pendT = setTimeout(() => { const ms = pend; pend = 0; model.skip(ms); dirty = true; }, 350);
        }
        // a finger on the progress bar (where the kit runs the screen): pressed or dragged, the bar, the time and a
        // bubble follow it; one seek where it lets go. seekBar: where the last frame drew the bar (overlay px, its
        // touch band, the overlay's scale); scrub: {ms, bar} while a finger holds it
        let seekBar = null, scrub = null;
        const barMs = (b, sx) => Math.round(Math.max(0, Math.min(1, (sx / b.s - b.x0) / b.w)) * model.total);
        // a double tap on the picture's left or right third: -10 s / +10 s, each further quick tap 10 s more (one seek
        // once they stop, as the knob). A single tap still shows or hides the controls, a tap on a control is the
        // control's. picArea: the video player's last frame {SW, s, ctls: the controls shown (overlay px)};
        // taps: the last tap counted {dir, t, x, y, n, ctls: the controls shown at the first}; tapFx: the hint drawn
        let picArea = null, taps = null, tapFx = null, tapHeld = false, downAt = null;
        const TAP_MS = 400;
        const live = () => model.state === 'playing' || model.state === 'paused';
        const third = (a, x) => (x >= a.SW ? 0 : x < a.SW * 0.35 ? -1 : x > a.SW * 0.65 ? 1 : 0);   // (right of SW: the side pane)
        const onCtl = (ctls, x, y) => ctls.some((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
        function tapDown(sx, sy) {
            const a = picArea, now = Date.now();
            downAt = { sx, sy, t: now };
            if (!a || mode !== 'player' || !live() || !taps || now - taps.t > TAP_MS) return false;
            const x = sx / a.s, y = sy / a.s, dir = third(a, x);
            // the first tap's side, near it, and not on a control that was there then (one it showed doesn't count)
            if (dir !== taps.dir || Math.abs(x - taps.x) > 240 || Math.abs(y - taps.y) > 240 || onCtl(taps.ctls, x, y)) return false;
            Object.assign(taps, { t: now, x, y, n: taps.n + 1 });
            turnSeek(dir);
            tapFx = { dir, n: taps.n, until: now + 900 };
            tapHeld = true;
            wake();
            return true;
        }
        // a tap the page got (short, not moved): counted when it was on the picture's left or right third, off the controls
        function tapUp(sx, sy) {
            const a = picArea, d = downAt, now = Date.now();
            downAt = null; taps = null;
            if (!a || !d || mode !== 'player' || !live() || now - d.t > 300 || Math.abs(sx - d.sx) > 30 || Math.abs(sy - d.sy) > 30) return;
            const x = sx / a.s, y = sy / a.s, dir = third(a, x);
            if (dir && !onCtl(a.ctls, x, y)) taps = { dir, t: now, x, y, n: 0, ctls: a.ctls };
        }
        if (ctx.onTouch) ctx.onTouch((phase, sx, sy) => {
            // a finger moved on the side pane's text: it scrolls (a line every PANE_LINE px); not moved, a tap as before
            const pb = paneBody;
            // a finger moved on a guide's category list: the list scrolls (a row every rh px); not moved, a tap as before
            const gc = guideCol;
            if (phase === 1) {
                const lx = gc ? (sx - gc.pl.ox) / gc.pl.scale : 0, ly = gc ? (sy - gc.pl.oy) / gc.pl.scale : 0;
                catDrag = gc && mode === gc.which && gc.maxTop > 0 && lx >= gc.x0 && lx < gc.x1 && ly >= gc.y0 && ly < gc.y1 ? { sy, top: catTop[gc.which], gc, moved: false } : null;
            } else if (catDrag) {
                const g = catDrag;
                if (phase === 3) catDrag = null;
                if (!g.moved && Math.abs(sy - g.sy) > 14) g.moved = true;
                if (g.moved) {
                    const t = Math.max(0, Math.min(g.gc.maxTop, g.top + Math.round((g.sy - sy) / g.gc.pl.scale / g.gc.rh)));
                    if (t !== catTop[g.gc.which]) { catTop[g.gc.which] = t; dirty = true; }
                    return true;
                }
            }
            if (phase === 1) paneDrag = pb && mode === 'player' && sx / pb.s >= pb.x0 && sy / pb.s >= pb.y0 && sy / pb.s < pb.y1 ? { sy, top: paneTop, moved: false } : null;
            else if (paneDrag) {
                const g = paneDrag;
                if (phase === 3) paneDrag = null;
                if (!g.moved && Math.abs(sy - g.sy) > 14) g.moved = true;
                if (g.moved) { paneTop = g.top + Math.round((g.sy - sy) / (pb ? pb.s : 1) / PANE_LINE); wake(); return true; }
            }
            if (phase === 1) {
                scrub = null; tapHeld = false;
                const b = seekBar, x = b ? sx / b.s : 0, y = b ? sy / b.s : 0;
                const onBar = b && mode === 'player' && model.total > 0 && live() && x >= b.x0 - 24 && x <= b.x0 + b.w + 24 && y >= b.y0 && y <= b.y1;
                if (!onBar) return tapDown(sx, sy);
                taps = null;
                clearTimeout(pendT); pend = 0;                     // (a knob seek not sent yet: the finger wins)
                scrub = { ms: barMs(b, sx), bar: b };
                wake();
                return true;
            }
            if (tapHeld) { if (phase === 3) tapHeld = false; return true; }
            if (!scrub) { if (phase === 3) tapUp(sx, sy); return false; }
            scrub.ms = barMs(scrub.bar, sx);
            if (phase === 3) { const ms = scrub.ms; scrub = null; model.skip(ms - model.elapsed); }
            wake();
            return true;
        });
        const shownAt = () => (scrub ? scrub.ms : Math.max(0, Math.min(model.total > 0 ? model.total : Infinity, model.elapsed + pend)));
        // while a finger holds the bar: the time it would go to (and its chapter) in a bubble over the scrubber
        function scrubBubble(cv, fx, y) {
            if (!scrub) return;
            const ex = model.extras && model.extras.id === model.id ? model.extras : null;
            let ch = null;
            if (ex) ex.chapters.forEach((k) => { if (k[0] <= scrub.ms) ch = k[1]; });
            const t = clock(scrub.ms) + (ch ? '  ·  ' + ch : ''), tw = Math.min(520, cv.textWidth(t, 26, LITB) + 36);
            const bx = Math.max(16, Math.min(fx - tw / 2, (cv.place ? cv.place.w / cv.place.scale : W) - tw - 16));
            cv.roundRect(bx, y - 62, tw, 46, 12, '#000000e0');
            cv.text(fit(cv, t, 26, tw - 36, LITB), bx + 18, y - 30, 26, '#ffffff', LITB);
        }
        // preparing: its percentage, or the network lost and the daemon trying again
        const prepText = () => (model.retry ? message('No connection - trying again ({count})...', { count: model.retry }) : message('Preparing... {percent} %', { percent: Math.round(model.pct || 0) }));
        // a failed play: Try again (the same video, the queue kept)
        const again = () => { if (model.id) play(model.id, model.item(model.id)); };
        /* ---------- SponsorBlock: per category Skip, a Skip button (ask) or Off (Settings) ---------- */
        const SB = [['sponsor', 'sponsor'], ['selfpromo', 'self-promotion'], ['interaction', 'subscribe reminder'], ['intro', 'intro'], ['outro', 'end cards'], ['music_offtopic', 'non-music part']];
        const sbMode = (cat) => settings.get('sb_' + cat) || 'off';
        const sbSkip = () => SB.map((c) => c[0]).filter((c) => sbMode(c) === 'skip');
        const sbName = (cat) => (SB.find((c) => c[0] === cat) || [0, 'segment'])[1];
        const sbSegs = (ex) => ex.segments.filter((g) => sbMode(g[2]) !== 'off');
        const sbColor = (g) => (sbMode(g[2]) === 'ask' ? '#ffd400' : '#00d400');
        // the segment the clock is in whose category asks: its Skip button shows (and the overlay stays)
        function askSeg() {
            const ex = model.extras && model.extras.id === model.id ? model.extras : null, t = shownAt();
            if (!ex || (model.state !== 'playing' && model.state !== 'paused')) return null;
            return ex.segments.find((g) => sbMode(g[2]) === 'ask' && t >= g[0] && t < g[1] - 1000) || null;
        }
        const sbJump = (g) => () => model.skip(g[1] - shownAt());
        // two buttons for 10 s after a play the service resumed: "Resumed at 12:34" (keep it, the notice goes) and
        // "Start over" (back to the start). Drawn by the player and podcast mode where the kit runs the screen; true when drawn
        function resumePill(cv, x, y, h, size, tg, run) {
            const r = model.resumedNow(Date.now());
            if (!r) return false;
            const pill = (tt, key, fn) => {
                const w = cv.textWidth(tt, size, LITB) + h, f = focusKey === key;
                cv.roundRect(x, y, w, h, h / 2, f ? '#ffffff' : '#3a3a3ae6');
                cv.text(tt, x + h / 2, y + Math.round(h / 2 + size * 0.36), size, f ? '#0f0f0f' : '#ffffff', LITB);
                tg(x, y, w, h, run(fn), key, h / 2);
                x += w + Math.round(h / 3);
            };
            pill(whole('Resumed at {time}', { time: clock(r.ms) }), 'ov:resume', () => { model.resumed = null; });
            pill(whole('Start over'), 'ov:startover', () => model.startOver());
            return true;
        }

        /* ---------- the steering wheel's next / previous ---------- */
        // The car's media player never sees them while an app plays (no forwarded button reaches it), so the app reads
        // the steering wheel's skip rocker itself: SteeringWheelPushButton.statusSearchSwitch1, 1 = down / skip left
        // (previous), 2 = up / skip right (next), 0 = released, 3 = no signal (ignored); names or numbers. As a music
        // player: a tap (let go within HOLD_MS) skips to the next / previous video when it is let go; held, it seeks,
        // 10 s a step every HOLD_STEP_MS, 30 s a step after HOLD_FAST steps, the bar moving with it and one seek once
        // it is let go (turnSeek, as the knob on the bar). Only while RideTube's sound is on (playing, preparing), or its
        // page shows (paused, finished): a press while the radio plays stays the radio's. A car without the interface
        // installs RideTube without it (app.json _optional).
        const ROCKER = { 1: 'prev', 2: 'next', SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS: 'prev', SUCHLAUF_AUFWAERTS_MENUE_SKIP_RECHTS: 'next' };
        const HOLD_MS = 600, HOLD_STEP_MS = 300, HOLD_FAST = 10;
        let rocker = null, held = null;                           // held: {dir, steps, wait, rep} while pressed (ours)
        const steerable = () => !!model.id && (model.state === 'playing' || model.state === 'preparing'
            || ((model.state === 'paused' || model.state === 'ended') && ui.isVisible('VIEW')));
        function holdStep() {
            if (!held) return;
            held.steps++;
            turnSeek((held.dir === 'next' ? 1 : -1) * (held.steps > HOLD_FAST ? 3 : 1));
        }
        // a tap of next, first match wins: inside an asked SponsorBlock segment, skip it; the next video in the list;
        // the list done, the next chapter; else the first related video (watch-next)
        function wheelNext(stay) {
            const seg = askSeg();
            if (seg) { sbJump(seg)(); return; }
            if (queue.length) { skipNext(stay); return; }
            const ex = live() && model.extras && model.extras.id === model.id ? model.extras : null;
            const ch = ex && !ex.ask ? ex.chapters.find((k) => k[0] > model.elapsed + 1000) : null;   // (Ask's moments are highlights: Next stays the next video)
            if (ch) { model.skip(ch[0] - model.elapsed); return; }
            skipNext(stay, true);
        }
        function steer(v) {
            const raw = v && typeof v === 'object' ? v.operationPushButtonAudioAutomaticTuningSteeringWheel : v;
            if (raw === 3 || raw === 'SIGNAL_UNBEFUELLT') return;   // no signal: nothing changes (a hold goes on)
            const dir = ROCKER[raw] || null;
            if (dir === rocker) return;                           // the same again
            rocker = dir;
            kick();
            const was = held;
            held = null;
            if (was) {                                            // let go (or turned the other way)
                clearTimeout(was.wait); clearInterval(was.rep);
                if (!was.steps) {                                 // a tap: skip
                    log.info('steering wheel: ' + was.dir);
                    const stay = mode !== 'player';
                    if (was.dir === 'next') wheelNext(stay); else skipPrev(stay);
                    changed();
                }
            }
            if (!dir || !steerable()) return;
            const h = held = { dir, steps: 0, wait: null, rep: null };
            h.wait = setTimeout(() => { if (held !== h) return; log.info('steering wheel: seek ' + dir); holdStep(); h.rep = setInterval(holdStep, HOLD_STEP_MS); }, HOLD_MS);
        }
        Promise.resolve(ctx.signals.watch('de.bmw.infotainment.controlelements.SteeringWheelPushButton', '1', { statusSearchSwitch1: steer }, log))
            .catch((e) => log.warn('steering wheel: ' + e));

        /* ---------- the controller's touchpad: two fingers scroll the page, as on an iPhone (kit/touchpad.js) ---------- */
        // the pad sends fingers only in touch mode: on while our page shows where the kit runs the screen, off after
        const padWanted = () => ui.isVisible('VIEW') && (!ui.hasFocus || ui.hasFocus('VIEW')) && !!(last && last.own);   // (last: the frame drawn last)
        // two fingers scroll, one finger moves the pointer, a tap presses what it is on
        let padRest = 0;   // two fingers on the side pane: the px short of its next line
        // what the pad did, one log line every 5 s while in use (car reports: nothing / not in touch mode / moves)
        const padN = { frames: 0, other: 0, moves: 0, scrolls: 0, taps: 0 };
        setInterval(() => {
            if (!padN.frames) return;
            log.info('touchpad: ' + Object.keys(padN).map((k) => k + ' ' + padN[k]).join(', ') + ' (' + mode + (paneBody ? ', pane' : '') + ')');
            Object.keys(padN).forEach((k) => { padN[k] = 0; });
        }, 5000);
        const pad = new Touchpad((dy) => {
            padN.scrolls++;
            if (mode === 'player' && paneBody) {   // the player has no page to scroll: the side pane does, a line every PANE_LINE px
                padRest += dy; const n = Math.trunc(padRest / PANE_LINE);
                if (n) { padRest -= n * PANE_LINE; paneTop += n; wake(); }
                return;
            }
            if (ctx.scroll && ctx.scroll(dy)) dirty = true;
        },
            (dx, dy) => { padN.moves++; if (ctx.pointer) ctx.pointer.move(dx, dy); }, () => { padN.taps++; if (ctx.pointer) ctx.pointer.tap(); });
        const touchMode = ctx.signals.proxy && ctx.signals.set ? new TouchMode(ctx.signals, log) : null;
        Promise.resolve(ctx.signals.watch('de.bmw.infotainment.ControllerElements', '1', {
            ZBETouchFrontSide: (v) => {
                if (!padWanted()) { pad.reset(); return; }
                padN.frames++; if (v && v.statusSystemModeFrontSide !== PAD_MODE) padN.other++;
                if (v && v.statusSystemModeFrontSide !== PAD_MODE && touchMode) touchMode.lost();
                pad.feed(v);
            },
        }, log)).catch((e) => log.warn('touchpad: ' + e));
        if (touchMode) {
            setInterval(() => { try { touchMode.want(padWanted()); } catch (e) { log.error('touch mode', e); } }, 500);
            if (ctx.app && ctx.app.on) ctx.app.on('shutdown', () => touchMode.want(false));
        }

        /* ---------- the volume: the car's audio manager tells each change; a pill over the page shows it 2 s ---------- */
        // MainSink carries cabin volume. AudioManager exposes the car's 0..100 visual volume via MSP 44
        // and sinkNotification 91 / 1; raw volumeChanged stays active until a visual volume event arrives.
        let vol = null, mainSink = 1, volMuted = false, visVol = null, visSeen = false, rawVol = null, rawMax = VOL_RAW_MAX, volLogs = 0;
        const isVis = (v) => typeof v === 'number' && v >= 0 && v <= VOL_VIS_MAX;
        function volShow(v, max, was, muted, visual) {
            if (typeof v !== 'number') return;
            const now = Date.now();
            const m = !!muted;
            const same = vol && now <= vol.until && vol.v === v && vol.muted === m && vol.max === max;
            if (same) { vol.until = now + VOL_MS; return; }
            const dir = m !== volMuted ? 0 : (typeof was === 'number' ? Math.sign(v - was) : 0);
            if (volLogs < 20) { volLogs++; log.info('volume: ' + (visual ? 'visual ' : 'raw ') + v + '/' + max + (m ? ' muted' : '') + ' (was ' + was + ')'); }
            vol = { v, max, dir, muted: m, until: now + VOL_MS };
            dirty = true; kick();
        }
        function onVisualVol(sink, v) {
            if (sink !== mainSink || !isVis(v)) return;
            const was = visVol;
            visVol = v;
            visSeen = true;
            volShow(v, VOL_VIS_MAX, was, volMuted, true);
        }
        function onRawVol(sink, v) {
            if (sink !== mainSink || typeof v !== 'number' || v < 0) return;
            const was = rawVol;
            rawVol = v;
            rawMax = Math.max(rawMax, v);
            if (visSeen) return;
            volShow(v, rawMax, was, volMuted, false);
        }
        Promise.resolve().then(() => ctx.signals.proxy('org.genivi.am.commandinterface.CommandControl', '1')).then((p) => {
            ctx.signals.call(p, 'getListMainSinks', {}).then((r) => {
                const l = (r && r.listMainSinks) || [];
                log.info('volume: sinks ' + l.map((k) => k.sinkID + ' ' + JSON.stringify(k.name) + ' ' + k.volume + ' ' + k.muteState).join(', '));
                const ms = l.find((k) => k && /^mainsink$/i.test(String(k.name || ''))) || l.find((k) => k && k.sinkID === 1);
                if (ms) {
                    if (typeof ms.sinkID === 'number') mainSink = ms.sinkID;
                    if (typeof ms.volume === 'number' && ms.volume >= 0) { rawVol = ms.volume; rawMax = Math.max(rawMax, ms.volume); }
                    volMuted = ms.muteState === 'MS_MUTED' || ms.muteState === 1;
                }
                return ctx.signals.call(p, 'getListMainSinkSoundProperties', { sinkID: mainSink }).then((sp) => {
                    const props = (sp && sp.listSoundProperties) || [];
                    const ent = props.find((k) => k && k.type === MSP_ENT_VOL);
                    if (ent && isVis(ent.value) && visVol === null) visVol = ent.value;
                }, () => {});
            }, (e) => log.warn('volume: sinks ' + e));
            ctx.signals.on(p, 'mainSinkSoundPropertyChanged', (m) => {
                if (m && m.soundProperty && m.soundProperty.type === MSP_ENT_VOL) onVisualVol(m.sinkID, m.soundProperty.value);
            }, log);
            ctx.signals.on(p, 'sinkNotification', (m) => {
                const n = m && m.notification;
                if (n && (n.type === NT_ACT_VOL || n.type === NT_ENT_VOL)) onVisualVol(m.sinkID, n.value);
            }, log);
            ctx.signals.on(p, 'volumeChanged', (m) => { if (m) onRawVol(m.sinkID, m.volume); }, log);
            ctx.signals.on(p, 'sinkMuteStateChanged', (m) => {
                if (!m || m.sinkID !== mainSink) return;
                const next = m.muteState === 'MS_MUTED' || m.muteState === 1;
                const cur = visSeen ? visVol : rawVol;
                const max = visSeen ? VOL_VIS_MAX : rawMax;
                volShow(cur, max, cur, next, visSeen);
                volMuted = next;
            }, log);
        }).catch((e) => log.warn('volume: ' + e));
        // the pill: a speaker, the level as a bar and a number, an arrow up or down; top middle of the screen
        function drawVolume(cv) {
            if (!vol || Date.now() > vol.until) return;
            const full = !!(cv.own && cv.place && cv.place.full && mode === 'player');
            if (full) cv.xf(1, 0, 0); else cv.xf();
            const ww = full ? cv.place.w : W, w = 460, h = 84, x = ww / 2 - w / 2, y = full ? 28 : 14, my = y + h / 2;
            cv.roundRect(x, y, w, h, h / 2, '#1f1f1ff2');
            const sx = x + 50;
            cv.fillRect(sx - 18, my - 9, 11, 18, '#ffffff');
            cv.quad([[sx - 8, my - 9], [sx + 7, my - 22], [sx + 7, my + 22], [sx - 8, my + 9]], '#ffffff');
            if (vol.muted) {
                cv.polyline([[sx + 16, my - 10], [sx + 34, my + 10]], 4, C.red);
                cv.polyline([[sx + 34, my - 10], [sx + 16, my + 10]], 4, C.red);
            } else {
                if (vol.v > 0) cv.arc(sx + 8, my, 14, 18, 40, 140, '#ffffff');
                if (vol.v > vol.max / 2) cv.arc(sx + 8, my, 24, 28, 40, 140, '#ffffff');
            }
            const bx = x + 110, bw = 220, k = vol.muted || !vol.max ? 0 : Math.max(0, Math.min(1, vol.v / vol.max));
            cv.roundRect(bx, my - 6, bw, 12, 6, '#ffffff38');
            if (k > 0) cv.roundRect(bx, my - 6, Math.max(12, bw * k), 12, 6, C.red);
            const nx = x + w - 76;
            cv.text(vol.muted ? '-' : String(vol.v), nx, my + 12, 34, '#ffffff', { literal: true, font: 'bold', align: 'center' });
            if (vol.dir) {
                const ax = x + w - 28, d = vol.dir > 0 ? -1 : 1;   // up: the point at the top
                cv.quad([[ax - 11, my - 7 * d], [ax + 11, my - 7 * d], [ax, my + 10 * d], [ax - 11, my - 7 * d]], vol.dir > 0 ? '#7ddc8a' : '#ffb35c');
            }
            cv.xf();
        }

        /* ---------- the 12 V battery while parked: a warning 5 points above the setting's level, paused below it ---------- */
        let soc = null, socWarned = false;
        Promise.resolve(ctx.signals.watch('de.bmw.infotainment.vehicle.CDS', '1', {
            statusBattery2: (v) => { const k = v && v.conditionBatteryChargingCondition; if (typeof k === 'number' && k > 0 && k <= 100) soc = k; },
        }, log, { pollMs: 10000 })).catch((e) => log.warn('battery: ' + e));
        function batteryGuard() {
            const lim = Number(settings.get('battery'));
            if (!lim || soc === null) return;
            if (soc >= lim + 5) socWarned = false;
            if (parked.moving() || model.state !== 'playing') return;          // driving charges it
            if (soc < lim) {
                model.toggle();
                model.toast = { text: message('12 V battery at {soc} % - paused. Start the car to keep watching', { soc }), until: Date.now() + 15000, warn: true };
            } else if (soc < lim + 5 && !socWarned) {
                socWarned = true;
                model.toast = { text: message('12 V battery at {soc} % - it pauses at {limit} %', { soc, limit: lim }), until: Date.now() + 8000, warn: true };
            } else return;
            wake(); changed();
        }
        setInterval(() => { try { batteryGuard(); } catch (e) { log.error('battery', e); } }, 1000);
        // the side pane right of the video, as YouTube's TV apps: paneMode 'comments' (cap comments: the top comments) or
        // 'ask' (caps ask, summary: Gemini's Ask), each its own button in the player's top bar (pressed again: closed);
        // shown only where the picture is (never in podcast mode). paneTop: the first line shown; paneBody: its text's
        // place in the last frame (overlay px), paneDrag: a finger scrolling it. Nothing paid is asked by itself: a
        // summary on the user's Gemini key only when its question is tapped
        let paneMode = null, paneTop = 0, paneBody = null, paneDrag = null;
        const canPane = (m) => (m === 'ask' ? model.can('ask') || model.can('summary') : model.can('comments'));
        const paneShown = () => !!paneMode && mode === 'player' && !!model.id && canPane(paneMode) && !noVideo();
        function togglePane(m) { paneMode = paneMode === m ? null : m; paneTop = 0; }
        let ovUntil = 0, qrUntil = 0, qrAt = 0;   // qrUntil: the On phone QR card shows until then; qrAt: the time it links to
        function wake() { ovUntil = Date.now() + OVERLAY_MS; dirty = true; kick(); }
        // the overlay's -10 s / +10 s (#18): a tap (finger or controller press) seeks 10 s; held SKIP_HOLD_MS the
        // button turns into previous / next video, and letting go takes it. skipHold: {dir, armed, t} while held
        let skipHold = null;
        const SKIP_HOLD_MS = 600;
        const skipHeld = (dir) => !!skipHold && skipHold.dir === dir && skipHold.armed;
        const skipBtn = (dir) => (down, on) => {
            if (down) {
                clearTimeout(skipHold && skipHold.t);
                const h = skipHold = { dir, armed: false, t: null };
                h.t = setTimeout(() => { if (skipHold === h) { h.armed = true; wake(); } }, SKIP_HOLD_MS);
                wake(); return;
            }
            const h = skipHold;
            skipHold = null;
            if (!h || h.dir !== dir) return;
            clearTimeout(h.t);
            if (on !== false) {
                if (!h.armed) model.skip(dir * 10000);
                else if (dir < 0) skipPrev(false);
                else skipNext(false, true);
            }
            wake();
        };
        // it stays while there is no moving picture to look at
        const pinned = () => model.state !== 'playing' || !videoShown || noVideo() || !!askSeg() || !!scrub || !!model.resumedNow(Date.now()) || !!paneBody;   // (paneBody: the pane drawn in the last frame)
        const overlay = () => pinned() || Date.now() < ovUntil || Date.now() < qrUntil;
        // a tap beside the controls (no target): hides them
        if (ctx.onTap) ctx.onTap(() => { if (mode === 'player' && !pinned() && overlay()) { ovUntil = 0; dirty = true; } });
        // the controller pushed left in the player: back to the list it came from; pushed left at a channel's
        // edge (the rail): back to Subscriptions (a playlist's: to Playlists). Both put the controller back on the tile it left from
        if (ctx.onBack) ctx.onBack((edge) => {
            if (mode === 'player') { goBack(browse); return true; }
            if (mode === 'channel' && edge) { goBack(chanFrom); return true; }
            if (mode === 'list' && edge) { goBack('pl'); return true; }
            // the question pages: as their Cancel (logs, Video while driving: the setting off) or OK (the clock warning)
            if (mode === 'logs') { if (!model.logs || model.logs.state !== 'sending') { model.dropLogs(); goBack(logsFrom); } return true; }   // (sending: stays for the code)
            if (mode === 'risk') { goBack(riskFrom); return true; }
            if (mode === 'clock') { goBack(clockFrom); return true; }
            if (mode === 'news') { goBack(newsFrom); return true; }
            if (mode === 'signin') { waiting = null; goBack(browse); return true; }
            if (mode === 'show' && edge) { goBack(showFrom); return true; }
            return false;
        });

        /* ---------- video gate: on screen and parked; else off (sound plays on) ---------- */
        let ino = null, videoShown = false;
        const gpu = () => (ctx.display && ctx.display.gpu && ctx.display.gpu.native ? ctx.display.gpu : null);
        function sync() {
            const shown = ui.isVisible('VIEW') && (!ui.hasFocus || ui.hasFocus('VIEW'));
            const want = mode === 'player' && shown && !noVideo();
            model.setWantVideo(want);
            // the file ytdec writes; a new one (ytdec restarted) is named to the renderer again
            let cur = null;
            if (want && (model.state === 'playing' || model.state === 'paused')) {
                try { const st = fs.statSync(VPATH); cur = st.isFile() ? st.ino : null; } catch (e) { cur = null; }
            }
            const g = gpu();
            if (g) {
                if (!cur || cur !== ino) g.dropVideo(VID);
                if (cur) g.video(VID, VPATH);
            }
            ino = cur;
            const on = !!(cur && g);
            if (on !== videoShown) { videoShown = on; dirty = true; }
        }
        setInterval(() => { try { sync(); } catch (e) { log.error('sync', e); } }, 250);
        ui.onVisible((name, v) => { if (name === 'VIEW') { sync(); dirty = true; } });
        if (ui.onFocus) ui.onFocus(() => sync());
        if (ctx.onLayout) ctx.onLayout(() => { dirty = true; });

        /* ---------- drawing ---------- */
        const fit = (cv, s, size, w, opts) => {
            s = String(s || '');
            if (cv.textWidth(s, size, opts) <= w) return s;
            let lo = 0, hi = s.length;
            while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cv.textWidth(s.slice(0, m) + '…', size, opts) <= w) lo = m; else hi = m - 1; }
            return s.slice(0, lo).replace(/\s+$/, '') + '…';     // (no trimEnd on the unit's Node 8)
        };
        const LIT = { literal: true }, LITB = { literal: true, font: 'bold' };
        // CarTV 0.2: a blue-black ground, blue the accent (red: its name from RideTube, now the blue), cards a step lighter
        const C = { bg: '#0d0f12', card: '#171b22', hi: '#1f2633', ph: '#1b2029', text: '#e8eaed', dim: '#8a909a', red: '#3b8bff', cyan: '#3ad6ff', amber: '#ffd36b', live: '#e5383b' };
        const browsing = () => mode !== 'player';

        // thumbs: a pool of picture ids by video, least recently drawn reused (the renderer holds 64 pictures an app)
        const pool = new Map(), free = Array.from({ length: POOL }, (_, i) => POOL0 + i);
        let frameNo = 0;
        function slot(id, th) {
            let e = pool.get(id);
            if (!e) {
                let pid = free.pop();
                if (pid === undefined) {
                    let old = null;
                    pool.forEach((x, k) => { if (x.t < frameNo && (!old || x.t < pool.get(old).t)) old = k; });
                    if (!old) return null;                 // all drawn in this frame already
                    pid = pool.get(old).pid; pool.delete(old);
                }
                pool.set(id, e = { pid, th: null, t: 0 });
            }
            if (e.th !== th) { e.th = th; setImage(e.pid, th.w, th.h, th.buf); }
            e.t = frameNo;
            return e.pid;
        }

        // a title in at most two lines of TW px (the second one ellipsised), cached by title and width
        const wraps = new Map();
        function wrap(cv, s) {
            const wk = TW + '|' + s;
            let v = wraps.get(wk);
            if (v) return v;
            const words = s.split(/\s+/).filter(Boolean);
            let l1 = '', i = 0;
            for (; i < words.length; i++) { const t = l1 ? l1 + ' ' + words[i] : words[i]; if (cv.textWidth(t, 24, LITB) > TW) break; l1 = t; }
            let rest = words.slice(i).join(' ');
            if (!l1 && rest) {                           // one word wider than the tile: cut it
                let n = rest.length;
                while (n > 1 && cv.textWidth(rest.slice(0, n), 24, LITB) > TW) n--;
                l1 = rest.slice(0, n); rest = rest.slice(n);
            }
            v = rest ? [l1, fit(cv, rest, 24, TW, LITB)] : [l1];
            if (wraps.size > 400) wraps.clear();
            wraps.set(wk, v);
            return v;
        }
        if (ctx.onLayout) ctx.onLayout(() => wraps.clear());          // (text widths follow the scale)

        // a play triangle pointing right, centred on cx, cy, s px tall
        const tri = (cv, cx, cy, s, c) => cv.quad([[cx - s * 0.38, cy - s / 2], [cx + s * 0.5, cy], [cx - s * 0.38, cy + s / 2], [cx - s * 0.38, cy - s / 2]], c);
        // Try again: a circle arrow (cv.arc's ring, its head at the top)
        const retryGlyph = (cv, cx, cy, r, c) => { cv.arc(cx, cy, r - 5, r, 40, 340, c); cv.quad([[cx - 4, cy - r - 9], [cx + 10, cy - r + 2], [cx - 4, cy - r + 12], [cx - 4, cy - r - 9]], c); };
        // RideTube's mark: a cyan screen outline with the pink play mark in it
        const logo = (cv, cx, cy, w) => { cv.strokeRoundRect(cx - w / 2, cy - w * 0.33, w, w * 0.66, w * 0.16, Math.max(3, Math.round(w * 0.06)), C.cyan); tri(cv, cx + w * 0.04, cy, w * 0.32, C.red); };

        // a playlist: three lines and a play mark (the rail's icon, a playlist tile's count)
        const listGlyph = (cv, x, y, s, c) => {
            const k = s / 36;
            [0, 1, 2].forEach((i) => cv.roundRect(x - 18 * k, y + (i * 10 - 15) * k, (i === 2 ? 15 : 27) * k, 4 * k, 2 * k, c));
            tri(cv, x + 9 * k, y + 8 * k, 16 * k, c);
        };
        /* the left rail: Search, then AntenaPlay's categories: Shows, Series, Movies, Sport */
        const RAIL = [
            ['search', 'Search', (cv, x, y, c) => { cv.arc(x - 4, y - 4, 9, 12.5, 0, 360, c); cv.line(x + 4.5, y + 4.5, x + 14, y + 14, 4.5, c); }],   // CarTV: channels by name
            ['emisiuni', NAMES.emisiuni, (cv, x, y, c, bg) => {   // a newspaper: news
                cv.roundRect(x - 19, y - 16, 38, 32, 4, c); cv.fillRect(x - 13, y - 10, 26, 6, bg);
                [0, 7, 14].forEach((d) => { cv.fillRect(x - 13, y + d - 1, 11, 3, bg); cv.fillRect(x + 2, y + d - 1, 11, 3, bg); });
            }],
            ['seriale', NAMES.seriale, (cv, x, y, c, bg) => {     // a TV set on its foot: the general channels
                cv.roundRect(x - 20, y - 15, 40, 27, 5, c); cv.roundRect(x - 15, y - 10, 30, 17, 2, bg);
                cv.fillRect(x - 2, y + 12, 4, 5, c); cv.roundRect(x - 11, y + 16, 22, 4, 2, c);
            }],
            ['filme', NAMES.filme, (cv, x, y, c, bg) => {         // a clapperboard
                cv.roundRect(x - 18, y - 6, 36, 23, 4, c);
                cv.quad([[x - 19, y - 9], [x + 16, y - 19], [x + 18, y - 13], [x - 17, y - 3], [x - 19, y - 9]], c);
                [-8, 2, 12].forEach((d) => cv.line(x + d - 5, y - 6 - (d + 8) * 0.29, x + d, y - 12 - (d + 8) * 0.29, 3, bg));
            }],
            ['sport', 'Sport', (cv, x, y, c, bg) => {             // a ball
                cv.circle(x, y, 18, c); cv.circle(x, y, 6, bg);
                [0, 72, 144, 216, 288].forEach((a) => { const r = a * Math.PI / 180; cv.line(x + Math.sin(r) * 7, y - Math.cos(r) * 7, x + Math.sin(r) * 17, y - Math.cos(r) * 17, 3, bg); });
            }],
        ];
        const RAIL_YT = [     // RideTube's (YouTube) entries, not on the rail any more
            ['home', 'Home', (cv, x, y, c, bg) => {
                cv.quad([[x, y - 18], [x + 19, y - 1], [x - 19, y - 1], [x, y - 18]], c);
                cv.fillRect(x - 13, y - 3, 26, 19, c); cv.fillRect(x - 4, y + 6, 8, 10, bg);
            }],
            ['subs', 'Subscriptions', (cv, x, y, c, bg) => {
                cv.roundRect(x - 11, y - 18, 22, 3, 1.5, c); cv.roundRect(x - 15, y - 12, 30, 3, 1.5, c);
                cv.roundRect(x - 18, y - 6, 36, 24, 5, c); tri(cv, x + 1, y + 6, 12, bg);
            }],
            ['wl', 'Watch later', (cv, x, y, c) => { cv.arc(x, y, 14, 17.5, 0, 360, c); cv.line(x, y + 1, x, y - 9, 3.5, c); cv.line(x, y, x + 7, y + 5, 3.5, c); }],
            ['pl', 'Playlists', (cv, x, y, c) => listGlyph(cv, x, y, 36, c)],
        ];
        void RAIL_YT;
        // rail entries of later packages: [mode, name, glyph, cap], shown when the service has the cap (none yet)
        const RAIL_MORE = [
            ['acasa', 'Home', (cv, x, y, c, bg) => {              // a house with a play mark on it: the films from home (Jellyfin)
                cv.quad([[x, y - 19], [x + 20, y - 2], [x - 20, y - 2], [x, y - 19]], c);
                cv.fillRect(x - 15, y - 4, 30, 22, c); tri(cv, x + 1, y + 7, 12, bg);
            }, 'jellyfin'],
            ['xtream', 'IPTV', (cv, x, y, c, bg) => {             // a screen with "IP" waves above: an IPTV account
                cv.roundRect(x - 20, y - 6, 40, 26, 4, c); cv.roundRect(x - 15, y - 1, 30, 16, 2, bg);
                [[5, 8], [12, 15]].forEach((r) => { cv.arc(x, y - 4, r[0], r[1], 315, 360, c); cv.arc(x, y - 4, r[0], r[1], 0, 45, c); });
            }, 'xtream'],
        ].concat([] /* CarTV: no Library */, [
            ['library', 'Library', (cv, x, y, c) => {             // an arrow down onto a tray: on this car
                cv.line(x, y - 17, x, y + 3, 5, c); cv.polyline([[x - 10, y - 6], [x, y + 5], [x + 10, y - 6]], 5, c);
                cv.roundRect(x - 17, y + 11, 34, 5, 2.5, c);
            }, 'download'],
        ].filter(() => false));
        // pages of later packages: mode -> draw(cv), dispatched by render
        const PAGES = {};
        // while something plays: back to the player (the bar's Now playing, where the kit runs the screen)
        const PLAYING = ['player', 'Playing', (cv, x, y, c) => { [10, 20, 14].forEach((h, k) => cv.roundRect(x - 15 + k * 11, y + 8 - h, 8, h + 8, 2, c)); }];
        // CarTV: the menu (the HMI's MAIN list, the settings at its end), last on the rail: a gear
        const MENU = ['menu', 'Settings', (cv, x, y, c, bg) => {
            for (let a = 0; a < 360; a += 45) { const r = a * Math.PI / 180; cv.line(x + Math.sin(r) * 10, y - Math.cos(r) * 10, x + Math.sin(r) * 19, y - Math.cos(r) * 19, 7, c); }
            cv.circle(x, y, 13, c); cv.circle(x, y, 6, bg);
        }];
        const railSel = () => { const m = mode === 'results' ? 'search' : mode === 'channel' ? 'subs' : mode === 'list' ? 'pl' : mode === 'show' ? showFrom : mode === 'signin' ? browse : mode; return OLD_TV.indexOf(m) >= 0 ? 'tv' : m; };   // the entry lit (the old TV pages: TV live)
        // CarTV 0.2: the pages as tabs along the top (TV live, Home, IPTV), Search, Now playing and the menu at its right
        // end; the page starts under them (TOP). The targets keep the rail's keys (rail:<page>)
        const TABS_H = 64;
        function drawRail(cv) {
            const sel = railSel(), y0 = TOP, mid = y0 + 34;
            const tabs = [['tv', NAMES.tv]].concat(RAIL_MORE.filter((r) => model.can(r[3])).map((r) => [r[0], r[1]]));
            let x = X0;
            tabs.forEach(([m, name]) => {
                const on = m === sel, t = translate(name), f = on ? LITB : LIT, tw = cv.textWidth(t, 28, f);
                cv.text(t, x, mid + 10, 28, on ? '#ffffff' : C.dim, f);
                if (on) cv.roundRect(x, y0 + TABS_H - 10, tw, 4, 2, C.red);
                if (cv.own) cv.target(x - 16, y0, tw + 32, TABS_H, () => show(m), 'rail:' + m, 12);
                x += tw + 56;
            });
            const icons = [['search', RAIL[0][2]]].concat(cv.own && model.active() ? [[PLAYING[0], PLAYING[2]]] : []).concat(cv.own ? [[MENU[0], MENU[2]]] : []);
            let ix = W - 24 - 56 * icons.length - (FILL ? 0 : 0);
            icons.forEach(([m, glyph]) => {
                const on = m === sel, bg = on ? C.hi : C.bg;
                if (on) cv.roundRect(ix, y0 + 6, 52, 52, 14, bg);
                glyph(cv, ix + 26, mid + (m === 'search' ? 2 : 0), on ? '#ffffff' : C.dim, bg);
                if (cv.own) cv.target(ix, y0 + 2, 52, 60, () => show(m === 'search' ? 'results' : m), 'rail:' + m, 14);
                ix += 56;
            });
            TOP = y0 + TABS_H + 6;
        }

        // the tile the controller or the touchpad's pointer is on: a lighter card in a white frame, seen at a glance
        const focusCard = (cv, x, y) => { cv.roundRect(x - 10, y - 10, TW + 20, TILE_H + 16, 18, '#333333'); cv.strokeRoundRect(x - 10, y - 10, TW + 20, TILE_H + 16, 18, 4, '#ffffff'); };
        /* a tile: the 16:9 thumb, its length, two lines of title, the channel and the tile's meta (views, age) */
        function drawTile(cv, r, x, y, key) {
            if (r.kind === 'channel') return drawChannelTile(cv, r, x, y, key);
            const cur = r.id === model.id && model.active();
            if (key === focusKey) focusCard(cv, x, y);
            const th = model.thumbs[r.id];
            if (!th) model.wantThumb(r.id);
            const pid = th && cv.place ? slot(r.id, th) : null;
            if (pid) cv.picture(pid, x, y, TW, TH, 12);
            else { cv.roundRect(x, y, TW, TH, 12, C.ph); cv.circle(x + TW / 2, y + TH / 2, 30, '#ffffff10'); tri(cv, x + TW / 2 + 2, y + TH / 2, 24, '#ffffff38'); }
            const p = model.pos[r.id];   // watched (here, else on the account): a bar along the thumbnail's foot
            const frac = p ? (p.done ? 1 : Math.min(1, p.ms / p.total)) : r.watched_pct > 0 ? r.watched_pct / 100 : 0;
            if (frac > 0) {
                const pw = Math.max(8, Math.round(TW * frac));
                cv.fillRect(x, y + TH - 5, TW, 5, '#ffffff55');
                cv.fillRect(x, y + TH - 5, pw, 5, C.red);
            }
            if (r.live) {
                const lt = translate('LIVE'), lw = cv.textWidth(lt, 20, LITB) + 16;
                cv.roundRect(x + TW - 8 - lw, y + TH - 36, lw, 28, 6, '#cc0000');     // YouTube's live red
                cv.text(lt, x + TW - 16, y + TH - 15, 20, '#ffffff', { literal: true, font: 'bold', align: 'right' });
            }
            if (r.kind === 'show') {
                const st = translate('All episodes'), sw = cv.textWidth(st, 20, LITB) + 52;
                cv.roundRect(x + TW - 8 - sw, y + TH - 36, sw, 28, 6, '#000000cc');
                listGlyph(cv, x + TW - sw + 12, y + TH - 22, 18, '#ffffff');
                cv.text(st, x + TW - 16, y + TH - 15, 20, '#ffffff', { literal: true, font: 'bold', align: 'right' });
            }
            if (r.duration_s > 0) {
                const d = clock(r.duration_s * 1000), dw = cv.textWidth(d, 20, LITB) + 16;
                cv.roundRect(x + TW - 8 - dw, y + TH - 36, dw, 28, 6, '#000000cc');
                cv.text(d, x + TW - 16, y + TH - 15, 20, '#ffffff', { literal: true, font: 'bold', align: 'right' });
            }
            if (cur) {
                cv.strokeRoundRect(x - 2, y - 2, TW + 4, TH + 4, 14, 3, C.red);
                const pw = cv.textWidth(translate('NOW PLAYING'), 16, { literal: true, font: 'bold', spacing: 1 }) + 20;
                cv.roundRect(x + 10, y + 10, pw, 28, 6, C.red);
                cv.text(translate('NOW PLAYING'), x + 20, y + 30, 16, '#ffffff', { literal: true, font: 'bold', spacing: 1 });
            }
            const lines = wrap(cv, String(r.title || r.id));
            lines.forEach((l, k) => cv.text(l, x, y + TH + 32 + k * 30, 24, C.text, LITB));
            const my = y + TH + 32 + lines.length * 30 - 2;
            const meta = [chanName(r.channel)].concat(Array.isArray(r.meta) ? r.meta : []).filter((m) => typeof m === 'string' && m).join(' · ');
            if (r.ready === false) cv.text(fit(cv, dlText(r), 20, TW, LITB), x, my, 20, r.error ? '#ff8a80' : '#ffd27a', LITB);   // a download not on the car yet
            else if (meta) cv.text(fit(cv, meta, 20, TW, LIT), x, my, 20, C.dim, LIT);
        }
        /* CarTV: a channel - its name on a card coloured by its broadcaster, LIVE, the row's meta under it */
        const GROUP_HUES = { 'TVR (mncdn)': ['#0d47a1', '#1565c0'], 'Digi (rcs-rds)': ['#004d40', '#00796b'], 'Kanal D': ['#b71c1c', '#d32f2f'],
            Realitatea: ['#4a148c', '#6a1b9a'], AntenaPlay: ['#bf360c', '#e64a19'] };
        function drawChannelTile(cv, r, x, y, key) {
            if (GUIDE) return drawGuideCard(cv, r, x, y, key);
            const cur = r.id === model.id && model.active();
            if (key === focusKey) focusCard(cv, x, y);
            const hue = GROUP_HUES[r.group] || ['#263238', '#37474f'];
            cv.gradientRect(x, y, TW, TH, [[0, hue[1]], [1, hue[0]]], 12);
            const name = String(r.title || r.id), size = name.length > 14 ? 34 : 44;
            cv.text(fit(cv, name, size, TW - 40, LITB), x + TW / 2, y + TH / 2 + size * 0.36, size, '#ffffff', Object.assign({}, LITB, { align: 'center' }));
            const lt = translate('LIVE'), lw = cv.textWidth(lt, 20, LITB) + 16;
            cv.roundRect(x + TW - 8 - lw, y + TH - 36, lw, 28, 6, '#cc0000');
            cv.text(lt, x + TW - 16, y + TH - 15, 20, '#ffffff', { literal: true, font: 'bold', align: 'right' });
            if (cur) {
                cv.strokeRoundRect(x - 2, y - 2, TW + 4, TH + 4, 14, 3, '#ffffff');
                const pw = cv.textWidth(translate('NOW PLAYING'), 16, { literal: true, font: 'bold', spacing: 1 }) + 20;
                cv.roundRect(x + 10, y + 10, pw, 28, 6, C.red);
                cv.text(translate('NOW PLAYING'), x + 20, y + 30, 16, '#ffffff', { literal: true, font: 'bold', spacing: 1 });
            }
            cv.text(fit(cv, name, 24, TW, LITB), x, y + TH + 32, 24, C.text, LITB);
            const meta = (Array.isArray(r.meta) ? r.meta : []).filter((m) => typeof m === 'string' && m).join(' · ');
            if (meta) cv.text(fit(cv, meta, 20, TW, LIT), x, y + TH + 60, 20, C.dim, LIT);
        }
        // a channel with no broadcaster colour (IPTV, your own sources): one of these, by its name
        const HASH_HUES = [['#1e3a5f', '#2f6db5'], ['#123d33', '#1f8a6c'], ['#4a1f3d', '#a03a7d'], ['#4a2e12', '#b8691f'], ['#2d2350', '#6a50c0'], ['#3d1a1a', '#b03a3a'], ['#173a45', '#2a90a8'], ['#33361a', '#8a9330']];
        /* CarTV 0.2: a channel in the TV guide - a card: its initials on its broadcaster's colour, the name, the group, LIVE */
        function drawGuideCard(cv, r, x, y, key) {
            const cur = r.id === model.id && model.active(), focus = key === focusKey;
            cv.roundRect(x, y, TW, TH, 14, focus ? C.hi : C.card);
            if (focus) cv.strokeRoundRect(x - 4, y - 4, TW + 8, TH + 8, 17, 4, '#ffffff');
            else if (cur) cv.strokeRoundRect(x - 2, y - 2, TW + 4, TH + 4, 15, 3, C.red);
            const name = String(r.title || r.id), hue = GROUP_HUES[r.group] || HASH_HUES[Array.from(name).reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % HASH_HUES.length], b = TH - 24;
            cv.gradientRect(x + 12, y + 12, b, b, [[0, hue[1]], [1, hue[0]]], 10);
            // (IPTV names start with a country, "RO: ", "|UK| ", "DE - ": the initials are the channel's)
            const ini = name.replace(/^\s*(\|[A-Za-z]{2,3}\|\s*|[A-Za-z]{2,3}\s*[:|\-]\s*)(?=\S)/, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => Array.from(w)[0]).join('').toUpperCase() || '?';
            cv.text(ini, x + 12 + b / 2, y + 12 + b / 2 + 12, 32, '#ffffff', Object.assign({}, LITB, { align: 'center' }));
            const tx = x + b + 32, tw = TW - b - 44;
            cv.text(fit(cv, name, 26, tw, LITB), tx, y + 44, 26, '#ffffff', LITB);
            const sub = cur ? translate('Playing') : (Array.isArray(r.meta) ? r.meta : []).filter((m) => typeof m === 'string' && m)[0] || r.group || '';
            const lt = translate('LIVE'), lw = cv.textWidth(lt, 16, LITB) + 14;
            cv.roundRect(tx, y + TH - 40, lw, 24, 6, cur ? C.red : C.live);
            cv.text(lt, tx + 7, y + TH - 22, 16, '#ffffff', LITB);
            if (sub) cv.text(fit(cv, sub, 20, tw - lw - 12, LIT), tx + lw + 12, y + TH - 21, 20, C.dim, LIT);
        }
        // a download's state, as its tile and the player's button say it
        const dlText = (r) => (r.error === 'not enough space' ? translate('Not enough space') : r.error ? translate('Download failed')
            : r.pct > 0 ? message('Downloading {percent} %', { percent: r.pct }) : translate('Downloading...'));
        // Continue watching and On this car: what plays signed out, offline (cap download for the second)
        const offlineSecs = () => (model.resume.length ? [{ title: translate('Continue watching'), items: model.resume }] : [])
            .concat(model.library.length ? [{ title: translate('On this car'), items: model.library.slice(0, SHELF_MAX) }] : []);
        PAGES.library = (cv) => {
            if (!model.connected) return say(cv, OFF, OFF2);
            const n = model.downloaded().length, secs = (model.library.length ? [{ title: translate('On this car'), sub: count(n, '{count} video', '{count} videos'), items: model.library, grid: true }] : [])
                .concat(model.resume.length ? [{ title: translate('Continue watching'), items: model.resume }] : []);
            if (!secs.length) return say(cv, translate('Nothing on this car yet'), translate('Download a video in the player to watch it with no internet'));
            drawPage(cv, secs);
        };
        PAGES.signin = (cv) => (model.connected ? drawApSignIn(cv) : say(cv, OFF, OFF2));
        /* AntenaPlay: a category (its sections as shelves), a show (its episodes, a grid) */
        let showFrom = 'tv';
        function openShow(t) { if (mode !== 'show') showFrom = mode === 'results' ? 'results' : browse; model.openShow(t); show('show'); vs('show').sy = 0; vs('show').off = {}; }
        const apError = (e) => (e === 'xtream signed out' ? translate('Connect the car to your IPTV account from the phone remote')
            : e === 'xtream' ? translate('The IPTV server is not reachable') : e === 'jellyfin signed out' ? translate('Connect the car to Jellyfin from the phone remote')
            : e === 'jellyfin' ? translate('The Jellyfin server is not reachable - is the computer at home on?') : e === 'offline' ? translate('AntenaPlay is not reachable - check the car\'s internet connection') : e === 'signed out' ? translate('Sign in to AntenaPlay from your phone')
            : e === 'failed' ? translate('AntenaPlay\'s page could not be read') : whole(e));
        AP_CATS.forEach((which) => {
            PAGES[which] = (cv) => {
                if (!model.connected) return say(cv, OFF, OFF2);
                const c = model.cats[which];
                if (!c || !c.sections.length) {
                    const failed = !!(c && c.error && !c.loading);
                    say(cv, !c || c.loading ? message('Loading {name}...', { name: translate(NAMES[which]) }) : c.error ? translate(NAMES[which]) + ': ' + apError(c.error) : translate('Nothing here yet'),
                        failed && cv.own ? translate('Tap to try again') : null);
                    if (failed && cv.own) cv.target(MID - 520, 160, 1040, 200, () => model.cat(which, true), 'cat:retry', 16);
                    return;
                }
                drawPage(cv, c.sections);
            };
        });
        PAGES.show = (cv) => {
            const s = model.show;
            if (!model.connected) return say(cv, OFF, OFF2);
            if (!s) return say(cv, translate('Pick a show'));
            if (!s.items.length) return say(cv, s.loading ? message('Loading {name}...', { name: s.title || translate('the show') }) : s.error ? apError(s.error) : translate('No episodes yet'), s.title || null);
            drawPage(cv, [{ title: s.title || translate('Show'), sub: count(s.items.length, '{count} episode', '{count} episodes') + (s.loading ? ' · ' + translate('Loading...') : ''), items: s.items, grid: true }]);
        };

        // ---- CarTV 0.2: TV live as a guide (A), Home as a cinema (B) ----
        // drawPage in a part of the page: the tiles' size, row and left edge for one call, then as they were
        function inPart(o, fn) {
            const was = { X0, RAIL_W, TW, TH, PITCH, TILE_H, PER_ROW, GUIDE };
            ({ X0, RAIL_W, TW, TH, PITCH, TILE_H, PER_ROW } = Object.assign({}, was, o)); GUIDE = !!o.GUIDE;
            try { fn(); } finally { ({ X0, RAIL_W, TW, TH, PITCH, TILE_H, PER_ROW, GUIDE } = was); }
        }
        const plainTv = PAGES.tv, plainAcasa = PAGES.acasa, plainXt = PAGES.xtream;
        const pick = { tv: 0, xtream: 0 };   // the category picked on each guide page
        const catTop = { tv: 0, xtream: 0 };   // the first category shown (the list scrolls)
        let guideCol = null, catDrag = null;   // the category list's place (drawGuide), a finger dragging it
        const catName = (t) => String(t || '').replace(/^(My sources|Sursele mele): /, '').replace(new RegExp('^' + translate('My sources').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ': '), '') || translate('My sources');
        // a guide: cats [{title, n}] a column at the left (as many as fit; the one picked kept in view), the channels
        // of the one picked as cards at its right (items; null: msg in their place). which: the page (tv | xtream)
        function drawGuide(cv, which, cats, items, msg) {
            const bottom = H + (cv.own ? cv.extra : 0), sel = pick[which] = Math.max(0, Math.min(cats.length - 1, pick[which]));
            const LX = X0 - 16, LW = 270, rh = 56, fitN = Math.max(1, Math.floor((bottom - TOP - 8) / rh));
            // the list scrolls on its own (a finger on it, onTouch; the knob, onPageFocus): catTop = its first row shown
            const maxTop = Math.max(0, cats.length - fitN), first = catTop[which] = Math.max(0, Math.min(maxTop, catTop[which]));
            guideCol = cv.own && cv.place ? { which, x0: LX, x1: LX + LW + 24, y0: TOP, y1: bottom, rh, fitN, maxTop, pl: cv.place } : null;
            // every category a target, in order (the knob walks them all); the ones out of view far off the page (no tap)
            if (cv.own) cats.forEach((ct, i) => { if (i < first || i >= first + fitN) cv.target(-10000, -10000 - i * rh, LW, rh - 4, () => { if (pick[which] !== i) { pick[which] = i; vs(which).sy = 0; dirty = true; } }, which + 'c:' + i, 12); });
            if (maxTop > 0) {   // where the list is: a thin bar at its right
                const th = bottom - TOP - 16, bh = Math.max(40, Math.round(th * fitN / cats.length)), by = TOP + 8 + Math.round((th - bh) * first / maxTop);
                cv.roundRect(LX + LW + 8, TOP + 8, 4, th, 2, '#ffffff14');
                cv.roundRect(LX + LW + 8, by, 4, bh, 2, '#ffffff66');
            }
            cats.slice(first, first + fitN).forEach((ct, k) => {
                const i = first + k, y = TOP + k * rh, on = i === sel, key = which + 'c:' + i, focus = key === focusKey;
                if (on || focus) cv.roundRect(LX, y + 4, LW, rh - 8, 12, focus ? '#2a3445' : C.hi);
                if (on) cv.roundRect(LX, y + 16, 5, rh - 32, 2.5, C.red);
                if (focus) cv.strokeRoundRect(LX - 2, y + 2, LW + 4, rh - 4, 13, 3, '#ffffff');
                const n = ct.n === undefined ? '' : String(ct.n), nw = n ? cv.textWidth(n, 20, LIT) : 0;
                cv.text(fit(cv, ct.title, 24, LW - nw - 48, on ? LITB : LIT), LX + 22, y + rh / 2 + 9, 24, on ? '#ffffff' : C.text, on ? LITB : LIT);
                if (n) cv.text(n, LX + LW - 16, y + rh / 2 + 8, 20, C.dim, { literal: true, align: 'right' });
                if (cv.own) cv.target(LX, y + 2, LW, rh - 4, () => { if (pick[which] !== i) { pick[which] = i; vs(which).sy = 0; dirty = true; } }, key, 12);
            });
            const gx = LX + LW + 28, gw = W - 24 - gx, per = 3, pitch = Math.floor(gw / per);
            if (!items) {
                cv.text(fit(cv, msg || '', 26, gw - 40, LIT), gx + gw / 2, TOP + 150, 26, C.dim, { literal: true, align: 'center' });
                return;
            }
            inPart({ X0: gx, RAIL_W: gx - 14, PER_ROW: per, PITCH: pitch, TW: pitch - 20, TH: 112, TILE_H: 112, GUIDE: true },
                () => drawPage(cv, [{ title: null, items, grid: true }]));
        }
        PAGES.tv = (cv) => {
            const c = model.cats.tv;
            if (!model.connected || !c || !c.sections.length) {
                if (model.connected && c && !c.loading && !c.error) return say(cv, translate('No channels yet'), translate('Add M3U lists or streams from the phone remote (menu, Phone remote)'));
                return plainTv(cv);
            }
            const secs = c.sections;
            drawGuide(cv, 'tv', secs.map((sc) => ({ title: catName(sc.title), n: sc.items.length })), (secs[Math.min(pick.tv, secs.length - 1)] || secs[0]).items);
        };
        // IPTV: the account's categories at the left; the one picked asked of the server (ap_show) as it is picked
        PAGES.xtream = (cv) => {
            const c = model.cats.xtream;
            if (!model.connected || !c || !c.sections.length) return plainXt(cv);
            const cats = [].concat(...c.sections.map((sc) => sc.items)).filter((r) => r.kind === 'show');
            if (!cats.length) return plainXt(cv);
            const t = cats[Math.max(0, Math.min(cats.length - 1, pick.xtream))];
            const sh = model.show && model.show.url === t.url ? model.show : null;
            if (!sh || (sh.error && Date.now() - sh.t > 30000)) model.openShow(t);
            const items = sh && sh.items.length ? sh.items : null;
            drawGuide(cv, 'xtream', cats.map((r) => ({ title: r.title })), items,
                !sh || sh.loading ? message('Loading {name}...', { name: t.title }) : sh.error ? apError(sh.error) : translate('No channels yet'));
        };
        PAGES.acasa = (cv) => {
            const c = model.cats.acasa;
            if (!model.connected || !c || !c.sections.length) return plainAcasa(cv);
            const secs = c.sections, bottom = H + (cv.own ? cv.extra : 0);
            // the hero: what to go on with (Continue watching, else Next up, else the first thing)
            const heroSec = secs.find((sc) => sc.items.some((r) => r.kind !== 'show')) || secs[0];
            const hero = heroSec.items.find((r) => r.kind !== 'show') || heroSec.items[0];
            const hx = X0 - 16, hy = TOP + 4, hw = 620, hh = Math.min(bottom - hy - 16, Math.round(hw * 9 / 16));
            const th = model.thumbs[hero.id];
            if (!th) model.wantThumb(hero.id);
            const pid = th && cv.place ? slot(hero.id, th) : null;
            if (pid) cv.picture(pid, hx, hy, hw, hh, 18); else cv.roundRect(hx, hy, hw, hh, 18, C.ph);
            cv.gradientRect(hx, hy + hh * 0.35, hw, hh * 0.65, [[0, '#0d0f1200'], [1, '#0d0f12f2']], 18);
            const series = (Array.isArray(hero.meta) ? hero.meta : [])[0] || '', title = String(hero.title || '');
            cv.text(fit(cv, heroSec.title, 20, hw - 60, LIT), hx + 30, hy + hh - 150, 20, '#c9ced6', LIT);
            cv.text(fit(cv, series || title, 44, hw - 60, LITB), hx + 30, hy + hh - 100, 44, '#ffffff', LITB);
            if (series) cv.text(fit(cv, title, 24, hw - 60, LIT), hx + 30, hy + hh - 64, 24, '#d6dae0', LIT);
            const p = model.pos[hero.id], frac = p ? (p.done ? 1 : Math.min(1, p.ms / p.total)) : 0;
            const bt = translate('Play'), bw = cv.textWidth(bt, 24, LITB) + 76, by = hy + hh - 48, focus = focusKey === 'hero:play';
            cv.roundRect(hx + 30, by - 4, bw, 44, 12, '#ffffff');
            if (focus) cv.strokeRoundRect(hx + 25, by - 9, bw + 10, 54, 15, 3, C.red);
            tri(cv, hx + 56, by + 18, 20, '#0d0f12');
            cv.text(bt, hx + 76, by + 26, 24, '#0d0f12', LITB);
            if (frac > 0) { cv.roundRect(hx + 50 + bw, by + 16, 220, 6, 3, '#ffffff40'); cv.roundRect(hx + 50 + bw, by + 16, Math.max(6, 220 * frac), 6, 3, '#ffffff'); }
            if (cv.own) {
                const run = () => (hero.kind === 'show' ? openShow(hero) : play(hero.id, hero, heroSec.items));
                cv.target(hx + 26, by - 8, bw + 8, 52, run, 'hero:play', 12);
            }
            // the shelves at its right, smaller tiles, three a row
            const gx = hx + hw + 36, per = 3, pitch = Math.floor((W - 24 - gx) / per) + 0, tw = pitch - 18;
            inPart({ X0: gx, RAIL_W: gx - 14, PER_ROW: per, PITCH: pitch, TW: tw, TH: Math.round(tw * 9 / 16), TILE_H: Math.round(tw * 9 / 16) + 86 },
                () => drawPage(cv, secs));
        };

        /* a playlist: its first video's picture (two edges behind it: a stack), the video count, its name, its meta */
        function drawPlTile(cv, r, x, y, key) {
            if (key === focusKey) focusCard(cv, x, y);
            cv.roundRect(x + 28, y - 8, TW - 56, 12, 6, '#ffffff26');
            cv.roundRect(x + 14, y - 4, TW - 28, 12, 6, '#ffffff4d');
            const th = r.thumb ? model.thumbs[r.thumb] : null;
            if (r.thumb && !th) model.wantThumb(r.thumb);
            const pid = th && cv.place ? slot(r.thumb, th) : null;
            if (pid) cv.picture(pid, x, y, TW, TH, 12);
            else { cv.roundRect(x, y, TW, TH, 12, C.ph); listGlyph(cv, x + TW / 2, y + TH / 2, 60, '#ffffff38'); }
            const n = r.count === null || r.count === undefined ? translate('Playlist') : r.count === 0 ? translate('No videos') : count(r.count, '{count} video', '{count} videos');
            const nw = cv.textWidth(n, 20, LITB) + 52;
            cv.roundRect(x + TW - 8 - nw, y + TH - 36, nw, 28, 6, '#000000cc');
            listGlyph(cv, x + TW - nw + 12, y + TH - 22, 18, '#ffffff');
            cv.text(n, x + TW - 16, y + TH - 15, 20, '#ffffff', { literal: true, font: 'bold', align: 'right' });
            const lines = wrap(cv, String(r.title || r.id));
            lines.forEach((l, k) => cv.text(l, x, y + TH + 32 + k * 30, 24, C.text, LITB));
            const meta = (Array.isArray(r.meta) ? r.meta : []).join(' · ');
            if (meta) cv.text(fit(cv, meta, 20, TW, LIT), x, y + TH + 32 + lines.length * 30 - 2, 20, C.dim, LIT);
        }

        /* a channel: a round mark with its initial, its name, its @handle; or an action (r.act: Search channels, All) */
        const HUES = ['#c62828', '#ad1457', '#6a1b9a', '#283593', '#1565c0', '#00838f', '#2e7d32', '#9e9d24', '#ef6c00', '#4e342e'];
        function drawChan(cv, r, x, y, key) {
            if (key === focusKey) focusCard(cv, x, y);
            const cx = x + TW / 2, cy = y + TH / 2, name = String(r.title || r.id);
            let h = 0;
            for (const ch of r.id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
            if (r.act) {
                cv.roundRect(x, y, TW, TH, 12, C.ph);
                r.glyph(cv, cx, cy, '#ffffff');
            } else {
                cv.circle(cx, cy, 78, HUES[h % HUES.length]);
                const ini = (Array.from(name).find((ch) => /[0-9]/.test(ch) || ch.toLowerCase() !== ch.toUpperCase()) || name.charAt(0) || '?').toUpperCase();   // (Node 8: no \p{L})
                cv.text(ini, cx, cy + 26, 72, '#ffffff', { literal: true, font: 'bold', align: 'center' });
            }
            cv.text(fit(cv, name, 24, TW, LITB), cx, y + TH + 36, 24, C.text, { literal: true, font: 'bold', align: 'center' });
            if (r.sub || r.handle) cv.text(fit(cv, r.sub || r.handle, 20, TW, LIT), cx, y + TH + 66, 20, C.dim, { literal: true, align: 'center' });
        }
        const KEYS = (cv, cx, cy, c) => {                 // a keyboard
            cv.strokeRoundRect(cx - 46, cy - 30, 92, 60, 10, 4, c);
            for (let k = 0; k < 5; k++) { cv.roundRect(cx - 34 + k * 15, cy - 18, 9, 9, 2, c); cv.roundRect(cx - 34 + k * 15, cy - 3, 9, 9, 2, c); }
            cv.roundRect(cx - 24, cy + 12, 48, 8, 3, c);
        };
        const BLOCK = (cv, cx, cy, c) => { cv.arc(cx, cy, 30, 36, 0, 360, c); cv.line(cx - 22, cy + 22, cx + 22, cy - 22, 6, c); };   // hide
        const SHOW = (cv, cx, cy, c) => { cv.arc(cx, cy, 30, 36, 0, 360, c); cv.polyline([[cx - 15, cy], [cx - 4, cy + 12], [cx + 16, cy - 12]], 6, c); };
        const ALL = (cv, cx, cy, c) => { [-20, 0, 20].forEach((d) => cv.roundRect(cx - 34, cy + d - 4, 68, 8, 4, c)); };
        // the channels, filtered by chanQ (the keyboard: one letter = names starting with it, else names holding it)
        let chanQ = '';
        function findChannel() {
            spell(ctx.app, translate('Find a channel')).then((t) => {
                if (t === null || t === undefined) { ui.open('VIEW'); return; }
                chanQ = String(t).trim(); vs('subs').sy = 0; vs('subs').off = {}; dirty = true;
                show('subs'); ui.open('VIEW');
            }).catch((e) => log.error('speller', e));
        }
        let chanFrom = 'subs';
        function openChannel(c) { if (mode !== 'channel') chanFrom = mode; model.openChannel(c.id, c.title); show('channel'); vs('channel').sy = 0; vs('channel').off = {}; }
        function chanSections() {
            const ch = model.chans;
            if (!ch || (!ch.items.length && ch.loading)) return [{ title: translate('Channels'), sub: translate('Loading...'), items: [], chan: true }];
            if (!ch.items.length) return ch.error ? [{ title: translate('Channels'), sub: whole(ch.error), items: [], chan: true }] : [];
            const find = { id: '::find', title: chanQ ? translate('Search again') : translate('Search channels'), sub: translate('A letter, or a word'), act: findChannel, glyph: KEYS };
            if (!chanQ) return [{ title: translate('Channels'), sub: count(ch.items.length, '{count} subscriptions, A-Z', '{count} subscriptions, A-Z'), items: [find].concat(ch.items), chan: true }];
            const hits = model.findChannels(chanQ);
            const all = { id: '::all', title: translate('All channels'), sub: count(ch.items.length, '{count} subscriptions', '{count} subscriptions'), act: () => { chanQ = ''; vs('subs').off = {}; dirty = true; }, glyph: ALL };
            return [{ title: message(chanQ.length === 1 ? 'Channels starting with “{query}”' : 'Channels matching “{query}”', { query: chanQ }),
                sub: hits.length ? count(hits.length, '{count} channel', '{count} channels') : translate('none'), items: [find, all].concat(hits), chan: true, grid: true }];
        }
        function drawChannel(cv) {
            const c = model.chan;
            if (!model.connected) return say(cv, OFF, OFF2);
            if (!c) return say(cv, translate('Pick a channel in Subscriptions'));
            if (!c.items.length) return say(cv, c.loading ? message('Loading {name}...', { name: c.title || translate('the channel') }) : c.error === 'feed offline' ? translate('The video service is not reachable - check the car\'s internet connection') : whole(c.error) || translate('No videos on this channel'), c.title || null);
            const hid = hidden.indexOf(c.title) >= 0;
            const tog = { id: '::hide', title: hid ? translate('Show this channel') : translate('Hide this channel'), sub: hid ? translate('Hidden from Home, Subscriptions, Search') : translate('From Home, Subscriptions and Search'),
                act: () => toggleHidden(c.title), glyph: hid ? SHOW : BLOCK };
            drawPage(cv, (c.shelves && c.shelves.length ? c.shelves : [{ title: translate('Videos'), items: c.items, grid: true }])
                .map((s, i) => (i === 0 ? Object.assign({}, s, { title: c.title + (s.title ? ' · ' + s.title : ''), items: [tog].concat(noShorts(s.items)) }) : Object.assign({}, s, { items: noShorts(s.items) })))
                .filter((s, i) => i === 0 || s.items.length));   // (a Shorts shelf, Shorts not shown: gone)
        }

        // a shelf's arrow for touch: shifts it by four tiles. Its target goes before the tiles' (a tap on it is not
        // the tile under it), the drawing after them (returned: drawn by the caller once the tiles are)
        function chevron(cv, cx, cy, dir, run, key) {
            cv.target(cx - 32, cy - 32, 64, 64, run, key, 32);
            return () => {
                cv.circle(cx, cy, 32, '#00000099'); cv.circle(cx, cy, 29, key === focusKey ? '#ffffff' : '#303030');
                cv.polyline([[cx - 5 * dir, cy - 11], [cx + 6 * dir, cy], [cx - 5 * dir, cy + 11]], 4.5, key === focusKey ? '#0f0f0f' : '#ffffff');
            };
        }

        /*
         * A browsing page: rows of tiles, each a shelf (its own sideways offset, a title) or a grid's row of four.
         * sections [{ title, items, grid }]. Scrolls up and down (a finger, the controller); targets for the tiles
         * shown and one more past each edge of a shelf, on every row, drawn or not (the knob turns through all of
         * them, whatever the page's scroll; onPageFocus brings the one it is on into view). Keys: <mode letter>:<row>:<video id>.
         */
        const view = {};                                  // mode -> { sy, off: { row: first tile shown } }
        const vs = (m) => view[m] || (view[m] = { sy: 0, max: 0, off: {} });
        let laid = { mode: null, rows: [], viewH: 0, where: {} }, focusKey = null, dwell = null;
        function layout(sections) {
            const rows = [];
            let y = 10;
            sections.forEach((sc) => {
                const chunks = sc.grid ? [] : [sc.items];
                if (sc.grid) for (let i = 0; i < sc.items.length; i += PER_ROW) chunks.push(sc.items.slice(i, i + PER_ROW));
                chunks.forEach((items, k) => {
                    const title = k === 0 ? sc.title : null, h = (title ? HEAD_H : 0) + TILE_H + (sc.grid && k < chunks.length - 1 ? GRID_GAP : SHELF_GAP);
                    // all: what a tile played goes on with (autoplay): a grid's whole list, not its row of four
                    rows.push({ title, sub: k === 0 ? sc.sub : null, items, all: sc.items, y, h, hs: !sc.grid && items.length > PER_ROW, chan: !!sc.chan, pl: !!sc.pl });
                    y += h;
                });
            });
            return { rows, h: y };
        }
        function drawPage(cv, sections) {
            const st = vs(mode), bottom = H + (cv.own ? cv.extra : 0), viewH = bottom - TOP, L = layout(sections);
            st.max = Math.max(0, L.h - viewH);
            st.sy = Math.max(0, Math.min(st.max, st.sy));
            const where = {}, letter = mode[0];
            const ys = L.rows.map((r) => TOP + r.y - st.sy);
            const vis = L.rows.map((r, i) => ys[i] + r.h > TOP && ys[i] < bottom);
            const after = [];
            cv.clip(RAIL_W, TOP, W - RAIL_W, bottom - TOP);
            L.rows.forEach((row, ri) => {
                const y = ys[ri], shown = vis[ri], n = row.items.length, ty = y + (row.title ? HEAD_H : 0);
                if (row.title && shown) {
                    const tw = cv.text(fit(cv, row.title, 30, 1100, LITB), X0, y + 34, 30, '#ffffff', LITB);
                    if (row.sub) cv.text(row.sub, X0 + tw + 18, y + 34, 22, C.dim, LIT);
                }
                const max = row.hs ? n - PER_ROW : 0, off = Math.max(0, Math.min(max, st.off[ri] || 0));
                st.off[ri] = off;
                // touch: arrows where tiles are hidden (recorded first: a tap on one is not the tile under it)
                if (cv.own && shown && row.hs) {
                    if (off > 0) after.push(chevron(cv, X0 + 4, ty + TH / 2, -1, () => { st.off[ri] = Math.max(0, off - PER_ROW); dirty = true; }, letter + ':' + ri + ':<'));
                    if (off < max) {
                        if (!FILL) after.push(() => { for (let k = 0; k < 6; k++) cv.fillRect(W - 108 + k * 16, ty - 10, 16, TILE_H + 16, [15, 15, 15, Math.round(255 * (0.3 + k * 0.14))]); });
                        after.push(chevron(cv, W - 48, ty + TH / 2, 1, () => { st.off[ri] = Math.min(max, off + PER_ROW); dirty = true; }, letter + ':' + ri + ':>'));
                    }
                }
                // every tile a target (the knob enters a row at its first tile, whatever its offset), the ones in view drawn
                for (let i = 0; i < n; i++) {
                    const r = row.items[i], x = X0 + (i - off) * PITCH, key = letter + ':' + ri + ':' + r.id;
                    if (shown && i >= off - 1 && i <= off + PER_ROW && x + TW > RAIL_W && x < W) (row.chan || r.act ? drawChan : row.pl ? drawPlTile : drawTile)(cv, r, x, ty, key);
                    const run = r.act ? () => r.act() : row.chan ? () => openChannel(r) : row.pl ? () => openPlaylist(r) : r.kind === 'show' ? () => openShow(r) : () => play(r.id, r, row.all);
                    if (cv.own) { cv.target(x - 10, ty - 10, TW + 20, TILE_H + 16, run, key, 18); where[key] = { ri, i }; }
                }
            });
            after.forEach((fn) => fn());
            cv.noclip();
            laid = { mode, rows: L.rows, viewH, where };
            // a finger drags the page; the knob goes tile to tile (onPageFocus scrolls), no page-wide scroll place
            if (cv.own && st.max > 0) cv.scroll = { tiles: true };
        }
        // the controller on a tile: its shelf turned and the page scrolled so that it shows whole
        if (ctx.onPageFocus) ctx.onPageFocus((key, how) => {
            if (key !== focusKey) dirty = true;
            focusKey = key;
            // resting ~1 s on a video: the daemon looks its streams up now, so a press plays ~2.5 s sooner
            clearTimeout(dwell);
            const vid = /^[a-z]+:\d+:([A-Za-z0-9_-]{11})$/.exec(key || '');
            const lw = laid.mode === mode && laid.where[key], lr = lw && laid.rows[lw.ri].items[lw.i];
            if (vid && !(lr && lr.live)) dwell = setTimeout(() => { if (focusKey === key) model.prefetch(vid[1]); }, 1000);
            if (key && key.indexOf('ov:') === 0) { if (how !== 'pointer' && paneBody) paneReveal(key); wake(); return; }      // the controller in the player: its overlay (and the pane's place it is on, in view)
            if (how === 'pointer') return;                                 // the pointer picks what shows: the page stays put
            const gk = /^(tv|xtream)c:(\d+)$/.exec(key || '');   // the knob on a guide's category: the list brings it into view
            if (gk) {
                const g = guideCol, i = +gk[2], n = g && g.which === gk[1] ? g.fitN : 1;
                if (i < catTop[gk[1]]) catTop[gk[1]] = i; else if (i >= catTop[gk[1]] + n) catTop[gk[1]] = i - n + 1;
                dirty = true;
                return;
            }
            const w = key && laid.mode === mode && laid.where[key];
            if (!w) return;
            const st = vs(mode), row = laid.rows[w.ri];
            if (row.hs) {
                const off = st.off[w.ri] || 0;
                if (w.i < off) st.off[w.ri] = w.i; else if (w.i > off + PER_ROW - 1) st.off[w.ri] = w.i - PER_ROW + 1;
            }
            const top = row.y - 8, bot = row.y + row.h;
            if (top < st.sy) st.sy = Math.max(0, top); else if (bot > st.sy + laid.viewH) st.sy = Math.min(st.max, bot - laid.viewH);
            dirty = true;
        });
        if (ctx.onScroll) ctx.onScroll((dy) => {
            if (!browsing()) return false;
            const st = vs(mode), y = Math.max(0, Math.min(st.max, st.sy + dy)), moved = y !== st.sy;
            st.sy = y;
            if (moved) dirty = true;
            return moved;
        });

        // a message in the middle of the page (RideTube's mark over it), a grey line under it
        let MID = (RAIL_W + W) / 2;
        // "fill" draws the page from the screen's left edge, under the HMI's back arrow column (x 0..84), whose
        // taps stay the HMI's (they close the app): the rail, the tiles and the pages start right of it
        function inset(cv) {
            const pl = cv.place;
            // taps start at touchX (the kit: 0 where the renderers give fill apps the back column, else HMI.left)
            const fill = !!(pl && pl.scale && pl.ox === 0 && pl.oy === 0), tx = pl && pl.touchX !== undefined ? pl.touchX : HMI.left;
            RX = pl && pl.scale ? Math.max(0, Math.ceil((tx - pl.ox) / pl.scale) + 4 - 16) : 0;   // (16: the rail's targets' left)
            FILL = fill || RX > 0; RAIL_W = RX + 12; X0 = 40 + RX; MID = (RAIL_W + W) / 2;   // CarTV 0.2: no rail column (the tabs are on top)
            // fill: the whole screen is the app's, so the page starts near the top and four tiles reach the right edge
            // (W - 16; a shelf's next arrow sits over the fourth tile); otherwise four tiles and the fifth peeking
            if (fill && !RX) { TOP = 6; TW = 352; TH = 198; PITCH = 380; } else if (RX) { TOP = 6; TW = 340; TH = 191; PITCH = 366; } else { TOP = 38; TW = 336; TH = 189; PITCH = 362; }
            TILE_H = TH + 98;
        }
        function say(cv, msg, sub) {
            if (browsing()) logo(cv, MID, 200, 76);
            cv.text(fit(cv, msg, 34, 1360, LIT), browsing() ? MID : W / 2, 290, 34, '#ffffff', { literal: true, align: 'center' });
            if (sub) cv.text(fit(cv, sub, 24, 1360, LIT), browsing() ? MID : W / 2, 336, 24, C.dim, { literal: true, align: 'center' });
        }
        let OFF = whole('The CarTV service (av-cartv-d) is not running');
        let OFF2 = whole('Install the CarTV service (av-cartv-d) from the MGU Store');
        PAGES.health = require('./health')({ model, say, fit, t: whole, message: whole, count, C, focus: () => focusKey, edge: () => (FILL ? RX === 0 : null), get X0() { return X0; }, get TOP() { return TOP; }, H, W, get OFF() { return OFF; }, get OFF2() { return OFF2; } });
        remote = require('./remote')({ model, send: (o) => ctl.send(o), changed, lang: getLanguage, say, fit, t: whole, message: whole, C, QR, focus: () => focusKey, get X0() { return X0; }, get TOP() { return TOP; }, H, W, get OFF() { return OFF; }, get OFF2() { return OFF2; } });
        PAGES.remote = remote.draw;
        // a phone action, as a tap: a search shows its results, a video plays (the picture only as the parked rule allows)
        remote.onDo = (a) => { if (a.do === 'search') search(a.q, true); else play(a.id); changed(); };
        // the Search page (search.js): its row of tiles, then the results. A search just run, answered: the results
        // scrolled up under the row's foot, and the controller (when in use) onto the first one
        function drawResults(cv) {
            if (!model.connected) return say(cv, OFF, OFF2);
            const jump = toResults && !model.searching && model.results.length > 0;
            if (!model.searching) toResults = false;
            if (jump) vs('results').sy = HEAD_H + TILE_H + SHELF_GAP + 2;    // (row 1's top: layout's y 10 + row 0 - 8)
            drawPage(cv, page.sections(shown));
            const first = jump && focusKey && Object.keys(laid.where).find((k) => /^r:1:/.test(k));
            if (first && ctx.focus) setImmediate(() => ctx.focus(first));
        }
        function drawFeed(cv, which) {
            const f = model.feeds[which], a = model.auth.state;
            if (!model.connected) return say(cv, OFF, OFF2);
            if (a === 'unsupported') return say(cv, translate('Signing in needs a newer av-cartv-d tool on the car'));
            const off = which === 'home' ? offlineSecs() : [];
            if (a !== 'signed_in' && off.length) {   // signed out: what plays without the account, then how to sign in
                const signin = { id: '::signin', title: translate('Sign in'), sub: translate('Your Home, Subscriptions, Watch later and playlists, on the car'),
                    glyph: (c2, x, y) => logo(c2, x, y, 96), act: () => { show('signin'); model.authStart(true); } };
                return drawPage(cv, [Object.assign({}, off[0], { items: [signin].concat(off[0].items) })].concat(off.slice(1)));   // first, as Search's own tiles
            }
            if (a !== 'signed_in') return drawSignIn(cv);
            if (off.length && f && !f.items.length && f.error) return drawPage(cv, off);   // no internet: what is on the car
            const chans = which === 'subs' && model.chans && model.chans.items.length;   // the channels show without the videos
            if ((!f || !f.items.length) && !chans) {
                return say(cv, !f || f.loading ? message('Loading {name}...', { name: translate(NAMES[which]) }) : f.error === 'feed offline' ? translate('The video service is not reachable - check the car\'s internet connection')
                    : f.error ? translate(NAMES[which]) + ': ' + whole(f.error) : which === 'wl' ? translate('Nothing in Watch later') : translate('No videos here yet'), which === 'wl' && f && !f.loading && !f.error ? translate('Videos you save for later show here') : null);
            }
            let secs;
            if (which === 'home') {
                const wl = model.feeds.wl;
                secs = offlineSecs()
                    .concat(f.shelves || [{ title: translate('Recommended'), items: f.items, grid: true }])
                    .concat(wl && wl.items.length ? [{ title: translate('Watch later'), items: wl.items.slice(0, SHELF_MAX) }] : []);
            } else secs = !f ? [] : f.shelves && which !== 'wl' ? f.shelves : [{ title: translate(NAMES[which]), sub: count(f.items.length, '{count} videos', '{count} videos') + (f.loading ? ' · ' + translate('Loading...') : ''), items: f.items, grid: true }];
            if (which === 'subs') secs = chanSections().concat(chanQ || !f || !f.items.length ? [] : secs);
            drawPage(cv, secs.map((sc) => (sc.chan ? sc : Object.assign({}, sc, { items: shown(sc.items) }))).filter((sc) => sc.chan || sc.items.length));
        }
        // the account's playlists, a grid; one opens as its videos (the Playlists page stays lit on the rail)
        function openPlaylist(p) { model.openPlaylist(p.id, p.title); show('list'); vs('list').sy = 0; vs('list').off = {}; }
        let OFFLINE = translate('The video service is not reachable - check the car\'s internet connection');
        function drawPlaylists(cv) {
            const p = model.pls, a = model.auth.state;
            if (!model.connected) return say(cv, OFF, OFF2);
            if (a === 'unsupported') return say(cv, translate('Signing in needs a newer av-cartv-d tool on the car'));
            if (a !== 'signed_in') return drawSignIn(cv);
            if (!p || !p.items.length) {
                if (p && p.error === 'unknown cmd playlists') return say(cv, translate('Playlists need a newer av-cartv-d tool on the car'), translate('Update the RideTube service in the MGU Store'));
                return say(cv, !p || p.loading ? message('Loading {name}...', { name: translate('Playlists') }) : p.error === 'feed offline' ? OFFLINE : p.error ? translate('Playlists') + ': ' + whole(p.error) : translate('No playlists yet'),
                    p && !p.loading && !p.error ? translate('Playlists you make or save on YouTube show here') : null);
            }
            drawPage(cv, [{ title: translate('Playlists'), sub: count(p.items.length, '{count} playlist', '{count} playlists'), items: p.items, grid: true, pl: true }]);
        }
        function drawPlaylist(cv) {
            const p = model.plist;
            if (!model.connected) return say(cv, OFF, OFF2);
            if (!p) return say(cv, translate('Pick a playlist in Playlists'));
            if (!p.items.length) return say(cv, p.loading ? message('Loading {name}...', { name: p.title || translate('the playlist') }) : p.error === 'feed offline' ? OFFLINE
                : p.error === 'unknown cmd playlists' ? translate('Playlists need a newer av-cartv-d tool on the car') : whole(p.error) || translate('This playlist is empty'), p.title || null);
            // as Watch later: members-only videos (the setting off) and hidden channels left out, and said so
            const vids = shown(p.items), off = p.items.length - vids.length;
            if (!vids.length) return say(cv, message('Nothing to show in {name}', { name: p.title || translate('this playlist') }), count(off, '{count} video hidden: members-only (Settings) or a hidden channel', '{count} videos hidden: members-only (Settings) or a hidden channel'));
            drawPage(cv, [{ title: p.title || translate('Playlist'), sub: count(vids.length, '{count} video', '{count} videos') + (off ? ' · ' + count(off, '{count} hidden', '{count} hidden') : '') + (p.loading ? ' · ' + translate('Loading...') : ''), items: vids, grid: true }]);
        }
        // AntenaPlay, not signed in: the phone remote turned on, its QR code on a card; the passenger types the account
        // on the phone page (served by the car, on its Wi-Fi), the service signs in and keeps only the session
        let remoteAsked = 0;
        function drawApSignIn(cv) {
            if (model.apSigned === true) return say(cv, translate('The car is signed in to AntenaPlay'), waiting ? translate('Starting the episode...') : null);
            if (!model.can('remote') || !remote) return say(cv, OFF2);
            const st = remote.state;
            if (!st.on || !st.url) {
                if (!st.on && Date.now() - remoteAsked > 10000) { remoteAsked = Date.now(); ctl.send({ cmd: 'remote', on: true, lang: getLanguage() }); }
                return say(cv, st.error ? translate('The phone page could not start: ') + whole(st.error) : st.on ? translate('Turn on the car\'s Wi-Fi hotspot, then connect the phone to it')
                    : translate('Starting the phone page...'), translate('Sign in to AntenaPlay from your phone'));
            }
            const q = QR.encode(st.url), side = (q.length + 8) * 8;
            const lines = [translate('1. Connect the phone to the car\'s Wi-Fi'), translate('2. Scan the code with the phone\'s camera'), translate('3. Type your AntenaPlay email and password there')];
            const textW = Math.max(620, ...lines.map((l) => cv.textWidth(l, 28, LIT)));
            const cw = Math.min(1400, 44 + side + 70 + textW + 60), ch = 420, cx = Math.round(MID - cw / 2), cy = TOP + Math.max(14, Math.round((H + (cv.own ? cv.extra : 0) - TOP - ch) / 2));
            cv.roundRect(cx, cy, cw, ch, 24, C.card);
            const qx = cx + 44, qy = cy + Math.round((ch - side) / 2);
            cv.roundRect(qx - 6, qy - 6, side + 12, side + 12, 18, '#ffffff');
            QR.draw(cv, st.url, qx, qy, 8);
            const tx = qx + side + 70;
            cv.text(translate('Sign in to AntenaPlay'), tx, cy + 80, 40, '#ffffff', LITB);
            lines.forEach((l, i) => cv.text(l, tx, cy + 150 + i * 52, 28, C.text, LIT));
            cv.text(st.url.replace(/#.*/, ''), tx, cy + 330, 22, C.dim, LIT);
            cv.text(translate('The car keeps only the session, never the password'), tx, cy + 372, 20, '#717171', LIT);
        }
        // not signed in: a QR code for the sign-in page, the code to enter there in big letters, on a card
        function drawSignIn(cv) {
            const a = model.auth;
            // a code expired or refused, or signed out: a new one only when asked (a tap, or Sign in in the menu)
            if (a.state === 'error' || a.state === 'signed_out') {
                say(cv, a.state === 'error' ? message('Sign-in is not available ({error}) - tap to try again', { error: a.msg || translate('error') })
                    : cv.own ? translate('Tap here to get a sign-in code') : translate('Sign in (menu) to get a sign-in code'),
                translate('Your Home, Subscriptions, Watch later and playlists, on the car'));
                if (cv.own) cv.target(MID - 520, 160, 1040, 200, () => model.authStart(true), 'signin', 16);
                return;
            }
            if (a.state !== 'code' || !a.code) return say(cv, translate('Getting a sign-in code...'));
            let url = /^https:\/\//.test(a.url || '') ? a.url : SIGNIN_URL, q;
            try { q = QR.encode(url); } catch (e) { url = SIGNIN_URL; q = QR.encode(url); }   // longer than a version 4 code holds
            const code = { literal: true, font: 'bold', spacing: 6 }, cwid = cv.textWidth(a.code, 54, code), hint = translate('Scan the code, or go to ') + url.replace(/^https:\/\/(www\.)?/, '');
            const side = (q.length + 8) * 8, textW = Math.max(cwid + 56, cv.textWidth(hint, 26, LIT), 88 + cv.textWidth(translate('Sign in'), 44, LITB), 560);
            const cw = Math.min(1400, 44 + side + 80 + textW + 64), ch = 444, cx = Math.round(MID - cw / 2), cy = TOP + Math.max(14, Math.round((H + (cv.own ? cv.extra : 0) - TOP - ch) / 2)), dy = cy - 58;
            cv.roundRect(cx, cy, cw, ch, 24, C.card);
            const qx = cx + 44, qy = cy + Math.round((ch - side) / 2);
            cv.roundRect(qx - 6, qy - 6, side + 12, side + 12, 18, '#ffffff');
            QR.draw(cv, url, qx, qy, 8);
            const tx = qx + side + 80;
            logo(cv, tx + 34, 128 + dy, 68);
            cv.text(translate('Sign in'), tx + 88, 144 + dy, 44, '#ffffff', LITB);
            cv.text(translate('Enter this code on your phone'), tx, 214 + dy, 30, C.dim, LIT);
            cv.roundRect(tx, 238 + dy, cwid + 56, 96, 16, C.bg);
            cv.text(a.code, tx + 28, 308 + dy, 54, '#ffffff', code);
            cv.text(hint, tx, 392 + dy, 26, C.dim, LIT);
            cv.text(translate('The account stays on the car; this app never sees a password'), tx, 440 + dy, 20, '#717171', LIT);
        }
        // Send logs to the developer: the question (Send / Cancel), Sending..., the code, or why not
        function drawLogs(cv) {
            if (!model.connected) return say(cv, OFF, OFF2);
            const l = model.logs || { state: 'confirm' };
            const btn = (x, label, key, fn, accent) => {
                const w = 300, h = 76, y = 400;
                cv.roundRect(x - w / 2, y, w, h, 38, key === focusKey ? '#ffffff' : accent ? C.red : C.card);
                cv.text(whole(label), x, y + 49, 30, key === focusKey ? '#0f0f0f' : '#ffffff', { literal: true, font: 'bold', align: 'center' });
                if (cv.own) cv.target(x - w / 2, y, w, h, () => { fn(); dirty = true; }, key, 38);
            };
            const send = () => model.sendLogs(APP_VERSION), back = () => { model.dropLogs(); goBack(logsFrom); };
            if (l.state === 'sending') return say(cv, whole('Sending...'));
            if (l.state === 'sent') {
                say(cv, whole('Sent. Add this code to your GitHub issue:'));
                cv.text(l.code, MID, 360, 54, '#ffffff', { literal: true, font: 'bold', spacing: 6, align: 'center' });
                if (cv.own) btn(MID, 'Close', 'logs:close', back);
                return undefined;
            }
            if (l.state === 'error') say(cv, whole(LOGS_ERR[l.msg] || LOGS_ERR.failed));
            else say(cv, whole('Send RideTube\'s recent logs to the developer?'), whole('Account details and the videos you watched are removed first.'));
            if (!cv.own) return cv.text(whole('To send them, press Send logs to the developer in the menu again'), MID, 390, 24, C.dim, { literal: true, align: 'center' });
            btn(MID - 180, l.state === 'error' ? 'Try again' : 'Send', 'logs:send', send, true);
            btn(MID + 180, 'Cancel', 'logs:cancel', back);
            return undefined;
        }
        // lines of at most maxW: breaks at spaces, and between Chinese characters (Chinese has no spaces)
        function paragraph(cv, text, size, maxW) {
            const ls = [];
            for (const tok of String(text).match(/[\u3000-\u9fff\uff00-\uffef]|[^\s\u3000-\u9fff\uff00-\uffef]+|\s+/g) || []) {
                const t = ls.length ? ls[ls.length - 1] + tok : tok;
                if (ls.length && cv.textWidth(t.replace(/\s+$/, ''), size, LIT) <= maxW) ls[ls.length - 1] = t;
                else if (!/^\s+$/.test(tok)) ls.push(tok);
            }
            return ls.map((l) => l.trim());
        }
        // the wrong-clock warning: drawn as the logs page; OK (or any other page) goes back to where it showed over
        function drawClock(cv) {
            const lines = paragraph(cv, whole(CLOCK_MSG, { date: model.clock || '?' }), 28, 1240);
            cv.text(whole('Security warning'), MID, 104, 34, C.amber, { literal: true, font: 'bold', align: 'center' });
            lines.slice(0, 6).forEach((l, i) => cv.text(l, MID, 160 + i * 40, 28, '#ffffff', { literal: true, align: 'center' }));
            if (!cv.own) return cv.text(whole('Pick any page to go on'), MID, 440, 24, C.dim, { literal: true, align: 'center' });
            const w = 300, h = 76, y = 410, f = focusKey === 'clock:ok';
            cv.roundRect(MID - w / 2, y, w, h, 38, f ? '#ffffff' : C.red);
            cv.text(whole('OK'), MID, y + 49, 30, f ? '#0f0f0f' : '#ffffff', { literal: true, font: 'bold', align: 'center' });
            cv.target(MID - w / 2, y, w, h, () => { goBack(clockFrom); dirty = true; }, 'clock:ok', 38);
            return undefined;
        }
        // What's new after an update (news.js): the series' notes, one a line, and OK back to where it was
        function drawNews(cv) {
            newsDue = null;                              // (shown: once)
            const v = news.series(APP_VERSION), notes = news.NOTES[v] || [];
            cv.text(whole(news.TITLE, { version: v }), MID, 96, 36, C.amber, { literal: true, font: 'bold', align: 'center' });
            const L = MID - 600;
            notes.slice(0, 7).forEach((k, i) => {
                const y = 150 + i * 40;
                cv.circle(L, y - 9, 6, C.red);
                cv.text(fit(cv, whole(k), 26, 1180, LIT), L + 22, y, 26, '#ffffff', LIT);
            });
            if (!cv.own) return cv.text(whole('Pick any page to go on'), MID, 460, 24, C.dim, { literal: true, align: 'center' });
            const w = 300, h = 76, y = 430, f = focusKey === 'news:ok';
            cv.roundRect(MID - w / 2, y, w, h, 38, f ? '#ffffff' : C.red);
            cv.text(whole('OK'), MID, y + 49, 30, f ? '#0f0f0f' : '#ffffff', { literal: true, font: 'bold', align: 'center' });
            cv.target(MID - w / 2, y, w, h, () => { goBack(newsFrom); dirty = true; }, 'news:ok', 38);
            return undefined;
        }
        // the Video while driving disclaimer: I agree turns the setting on for real, Cancel (or any other page) turns it off
        function drawRisk(cv) {
            const lines = paragraph(cv, whole(RISK_MSG), 28, 1240);
            cv.text(whole('Video while driving'), MID, 104, 34, C.amber, { literal: true, font: 'bold', align: 'center' });
            lines.slice(0, 6).forEach((l, i) => cv.text(l, MID, 160 + i * 40, 28, '#ffffff', { literal: true, align: 'center' }));
            if (!cv.own) return cv.text(whole('Agreeing needs the touchscreen. Pick any page to leave it off'), MID, 440, 24, C.dim, { literal: true, align: 'center' });
            const btn = (x, label, key, fn, accent) => {
                const w = 300, h = 76, y = 410;
                cv.roundRect(x - w / 2, y, w, h, 38, key === focusKey ? '#ffffff' : accent ? C.red : C.card);
                cv.text(whole(label), x, y + 49, 30, key === focusKey ? '#0f0f0f' : '#ffffff', { literal: true, font: 'bold', align: 'center' });
                cv.target(x - w / 2, y, w, h, () => { fn(); dirty = true; }, key, 38);
            };
            btn(MID - 180, 'I agree', 'risk:ok', () => { riskAgreed = true; riskAsk = false; log.info('video while driving: agreed'); goBack(riskFrom); }, true);
            btn(MID + 180, 'Cancel', 'risk:cancel', () => goBack(riskFrom));
            return undefined;
        }
        function drawPlayer(cv) {
            cv.fillRect(0, TOP, W, H - TOP, videoShown ? '#000000' : C.bg);
            if (videoShown) cv.fillRect(BOX.x, BOX.y, BOX.w, BOX.h, '#000000');
            if (videoShown) cv.video(VID, ...vbox(BOX.x, BOX.y, BOX.w, BOX.h), 0);
            const cx = BOX.x + BOX.w / 2, cy = BOX.y + BOX.h / 2 - 10, bot = BOX.y + BOX.h;
            // the title and channel over a scrim at the top
            if (model.title) {
                cv.gradientRect(BOX.x, BOX.y, BOX.w, 130, [[0, '#000000d0'], [1, '#00000000']]);
                const it = model.item(model.id);
                cv.text(fit(cv, model.title, 30, BOX.w - 60, LITB), BOX.x + 30, BOX.y + 48, 30, '#ffffff', LITB);
                if (it && it.channel) cv.text(fit(cv, chanName(it.channel), 22, BOX.w - 60, LIT), BOX.x + 30, BOX.y + 82, 22, '#cccccc', LIT);
            }
            let mid = null;
            if (!model.connected) mid = translate('The RideTube service (av-cartv-d) is not running');
            else if (model.state === 'preparing') {
                const p = Math.max(0, Math.min(100, model.pct || 0));
                cv.circle(cx, cy - 20, 54, '#00000099');
                cv.arc(cx, cy - 20, 44, 52, 0, 360, '#ffffff26');
                if (p > 0) cv.arc(cx, cy - 20, 44, 52, 0, p * 3.6, C.red, { round: true });
                cv.text(Math.round(p) + '%', cx, cy - 10, 30, '#ffffff', { literal: true, font: 'bold', align: 'center' });
                cv.text(prepText(), cx, cy + 82, 26, '#dddddd', { literal: true, align: 'center' });
            } else if (model.state === 'error') mid = translate('Error: ') + (model.error ? whole(model.error) : translate('playback stopped'));
            else if (!model.active()) mid = model.state === 'ended' ? translate('Finished') : whole('Pick a channel');
            else if (noVideo()) mid = translate('Video stops while driving - the sound plays on');
            else if (!cv.place || !gpu()) mid = translate('The picture needs the GPU renderer (mgu-render) - the sound plays');
            else if (!videoShown) mid = translate('Starting the picture...');
            if (model.state === 'paused' && !mid) { cv.circle(cx, cy, 60, '#000000a0'); cv.arc(cx, cy, 57, 60, 0, 360, '#ffffff50'); tri(cv, cx + 5, cy, 46, '#ffffff'); }
            if (mid) {
                if (model.state === 'paused') { cv.circle(cx, cy - 40, 46, '#000000a0'); tri(cv, cx + 4, cy - 40, 36, '#ffffff'); }
                cv.text(fit(cv, mid, 34, 1500, LIT), W / 2, BOX.y + BOX.h / 2 + (model.state === 'paused' ? 50 : 12), 34, '#ffffff', { literal: true, align: 'center' });
                if (offlineHint()) cv.text(fit(cv, offlineHint(), 26, 1500, LIT), W / 2, BOX.y + BOX.h / 2 + 56, 26, '#ffd27a', { literal: true, align: 'center' });
            }
            // the progress bar at the bottom: the track, the part played, the scrubber; the times under it
            if (model.total > 0 && model.active() && model.state !== 'preparing') {
                cv.gradientRect(BOX.x, bot - 120, BOX.w, 120, [[0, '#00000000'], [1, '#000000d8']]);
                const tx = BOX.x + 30, tw = BOX.w - 60, ty = bot - 62, k = Math.min(1, model.elapsed / model.total), fx = tx + Math.round(tw * k);
                cv.roundRect(tx, ty, tw, 6, 3, '#ffffff55');
                cv.roundRect(tx, ty, fx - tx, 6, 3, C.red);
                cv.circle(fx, ty + 3, 9, C.red);
                cv.text(clock(model.elapsed), tx, bot - 20, 24, '#ffffff', LITB);
                cv.text(clock(model.total), tx + tw, bot - 20, 24, '#dddddd', { literal: true, font: 'bold', align: 'right' });
            }
        }
        /*
         * The player where the kit runs the screen: the video over the whole surface (no header, no bar), the
         * overlay over it, drawn in screen px / scale (sharp text) at the screen's origin. Its targets go back into
         * the page's px (dx, dy). Hidden, the same keys cover the whole screen and only show it again (the
         * controller stays on its key, so a turn or a press wakes it; a tap anywhere too).
         */
        const OVK = ['ov:back', 'ov:ask', 'ov:notes', 'ov:qr', 'ov:close', 'ov:repeat', 'ov:rw', 'ov:play', 'ov:ff', 'ov:q', 'ov:zoom', 'ov:bar'];
        const ovKeys = () => {
            const k = OVK.filter((x) => (x !== 'ov:repeat' || canRepeat()) && (x !== 'ov:notes' || (canPane('comments') && model.id)) && (x !== 'ov:ask' || (canPane('ask') && model.id)));
            const q = k.indexOf('ov:qr');
            return model.can('download') && model.id ? k.slice(0, q).concat('ov:dl', k.slice(q)) : k;
        };
        // a play failed with no internet while downloads are on the car: where they are
        const offlineHint = () => (model.state === 'error' && model.errorOffline && model.downloaded().length ? translate('Downloaded videos still play - Library') : null);
        // podcast mode (driving): artwork, title, chapter, the bar with chapter ticks and skipped segments, controls
        // a glove can hit (-10 s, play/pause, +10 s (held: previous / next), Close), the next video, a skipped-sponsor notice
        function drawPodcast(cv, SW, SH, LX, tg, run, live) {
            cv.fillRect(0, 0, SW, SH, C.bg);
            const x0 = LX + 46, top = 40, ch = model.channel || (model.item(model.id) || {}).channel;
            const brand = 'AntenaPlay', bx = x0 + Math.max(170, cv.textWidth(brand, 34, LITB) + 24);
            cv.text(brand, x0, top + 30, 34, '#ffffff', LITB);
            const chip = translate('Podcast mode · driving'), cw = cv.textWidth(chip, 22, LIT) + 40;
            cv.roundRect(bx, top, cw, 40, 20, C.ph);
            cv.text(chip, bx + cw / 2, top + 28, 22, C.dim, { literal: true, align: 'center' });
            // Repeat: a pill after the chip (pink while on), its target larger than it
            if (canRepeat()) {
                const rp = repeatOn(), rt = translate(rp ? 'Repeat on' : 'Repeat off'), rw = cv.textWidth(rt, 22, LITB) + 76, rx = bx + cw + 24, rf = focusKey === 'ov:repeat';
                cv.roundRect(rx, top, rw, 40, 20, rf ? '#3ea6ff' : rp ? C.red : C.ph);
                repeatGlyph(cv, rx + 26, top + 20, '#ffffff', 0.6);
                cv.text(rt, rx + 46, top + 28, 22, '#ffffff', LITB);
                tg(rx - 10, top - 16, rw + 20, 72, run(toggleRepeat), 'ov:repeat', 30);
            }
            cv.text(translate('Video returns when parked'), SW - 60, top + 28, 22, '#717171', { literal: true, align: 'right' });
            // laid out from the bottom: the notice / up-next row, the controls, the bar; the artwork takes what is left
            const cy = SH - 178, by = cy - 128, ay = top + 72, ah = Math.max(120, by - 56 - ay), aw = Math.round(ah * 16 / 9), ax = x0;
            const th = model.thumbs[model.id];
            if (!th) model.wantThumb(model.id);
            const pid = th && cv.place ? slot(model.id, th) : null;
            if (pid) cv.picture(pid, ax, ay, aw, ah, 24); else { cv.roundRect(ax, ay, aw, ah, 24, C.ph); tri(cv, ax + aw / 2 + 4, ay + ah / 2, 50, '#ffffff38'); }
            // title block
            const tx = ax + aw + 70, tw = SW - tx - 60;
            if (ch) cv.text(fit(cv, ch, 28, tw, LIT), tx, ay + 30, 28, C.dim, LIT);
            const words = String(model.title || model.id || '').split(/\s+/).filter(Boolean);
            let l1 = '', i = 0;
            for (; i < words.length; i++) { const t = l1 ? l1 + ' ' + words[i] : words[i]; if (l1 && cv.textWidth(t, 44, LITB) > tw) break; l1 = t; }
            [fit(cv, l1, 44, tw, LITB), fit(cv, words.slice(i).join(' '), 44, tw, LITB)].filter(Boolean).forEach((l, k) => cv.text(l, tx, ay + 84 + k * 52, 44, '#ffffff', LITB));
            const chap = model.chapter();
            if (chap) cv.text(fit(cv, chap, 28, tw, LIT), tx, ay + ah - 6, 28, '#3ea6ff', LIT);
            // the bar
            const bw = SW - x0 - 60, tot = model.total, ex = model.extras && model.extras.id === model.id ? model.extras : null;
            const at = (ms) => x0 + Math.round(bw * Math.min(1, tot ? ms / tot : 0));
            let barT = null;                // the bar's target, recorded last: the knob seeks there, so turning ends on it
            cv.roundRect(x0, by, bw, 10, 5, '#3f3f3f');
            if (tot > 0) {
                const el = shownAt(), bf = focusKey === 'ov:bar';
                cv.roundRect(x0, by, Math.max(10, at(el) - x0), 10, 5, C.red);
                if (ex) sbSegs(ex).forEach((g) => cv.fillRect(at(g[0]), by, Math.max(4, at(g[1]) - at(g[0])), 10, sbColor(g)));
                if (ex) ex.chapters.forEach((k) => { if (k[0] > 0) cv.fillRect(at(k[0]) - 2, by, 4, 10, C.bg); });
                if (bf) cv.circle(at(el), by + 5, 24, '#3ea6ff');
                cv.circle(at(el), by + 5, bf || scrub ? 18 : 14, C.red);
                barT = () => tg(x0 - 10, by - 36, bw + 20, 80, run(() => model.toggle()), 'ov:bar', 0, turnSeek);
                seekBar = { x0, w: bw, y0: by - 40, y1: by + 50, s: cv.place.scale };
                scrubBubble(cv, at(el), by - 6);
                cv.text(clock(el), x0, by + 50, 26, C.dim, LIT);
                cv.text('-' + clock(tot - el), x0 + bw, by + 50, 26, C.dim, { literal: true, align: 'right' });
            } else if (model.state === 'preparing') cv.text(prepText(), x0, by + 50, 26, C.dim, LIT);
            // controls
            const mid = x0 + bw / 2 + 100;                        // four buttons: previous, play, next, Close
            const big = (key, x, r, light, fn, glyph, hold) => {
                const f = focusKey === key;
                cv.circle(x, cy, r, f ? '#3ea6ff' : light ? '#ffffff' : C.ph);
                glyph(light && !f ? C.bg : '#ffffff');
                tg(x - r - 10, cy - r - 10, 2 * r + 20, 2 * r + 20, run(fn), key, r + 10, undefined, hold);
            };
            // -10 s / +10 s; held, previous / next video, as the overlay's
            const skip = (key, x, dir) => big(key, x, 58, false, () => liveStep(dir) || model.skip(dir * 10000), (c) => {
                if (!skipHeld(dir) && !model.live) { cv.text(dir < 0 ? '-10' : '+10', x, cy + 14, 38, c, { literal: true, font: 'bold', align: 'center' }); return; }
                cv.quad([[x - 18 * dir, cy - 26], [x - 18 * dir, cy + 26], [x + 16 * dir, cy], [x - 18 * dir, cy - 26]], c);
                cv.fillRect(dir > 0 ? x + 17 : x - 26, cy - 26, 9, 52, c);
            }, skipBtn(dir));
            if (live) {
                skip('ov:rw', mid - 300, -1);
                big('ov:play', mid - 100, 72, true, () => model.toggle(), (c) => {
                    if (model.state === 'paused') tri(cv, mid - 92, cy, 60, c);
                    else { cv.roundRect(mid - 124, cy - 32, 16, 64, 4, c); cv.roundRect(mid - 92, cy - 32, 16, 64, 4, c); }
                });
                skip('ov:ff', mid + 100, 1);
            }
            else if (model.state === 'error' && model.id) big('ov:play', mid - 100, 72, true, again, (c) => retryGlyph(cv, mid - 100, cy, 30, c));
            if (model.active()) {
                // Close, after the other controls
                const kx = mid + 300;
                big('ov:close', kx, 58, false, closeVideo, (c) => xGlyph(cv, kx, cy, 20, c));
            }
            if (queue.length) {
                const up = translate('Up next') + '  ·  ' + String(queue[0].title || queue[0].id), uw = Math.min(700, cv.textWidth(up, 26, LIT) + 50);
                cv.roundRect(SW - 60 - uw, SH - 96, uw, 64, 16, '#1c1c1c');
                cv.text(fit(cv, up, 26, uw - 50, LIT), SW - 60 - uw + 25, SH - 54, 26, '#dddddd', LIT);
            }
            const ask = askSeg();
            if (ask) {
                const tt = translate('Skip ') + translate(sbName(ask[2])), w2 = cv.textWidth(tt, 30, LITB) + 80, f = focusKey === 'ov:sbskip';
                cv.roundRect(x0, SH - 100, w2, 72, 36, f ? '#3ea6ff' : '#ffffff');
                cv.text(tt, x0 + 40, SH - 52, 30, f ? '#ffffff' : C.bg, LITB);
                tg(x0, SH - 100, w2, 72, run(sbJump(ask)), 'ov:sbskip', 36);
            } else if (resumePill(cv, x0, SH - 100, 72, 30, tg, run)) {
                // (the resume notice)
            } else if (model.toast && Date.now() < model.toast.until) {
                const tt = model.toast.warn ? model.toast.text : translate(model.toast.text), w2 = cv.textWidth(tt, 26, LIT) + 60, wn = model.toast.warn;
                cv.roundRect(x0, SH - 96, w2, 64, 32, wn ? '#4a3a10' : '#1f3d1f');
                cv.text(tt, x0 + 30, SH - 54, 26, wn ? '#ffd27a' : '#7ee07e', LIT);
            }
            if (model.state === 'error') cv.text(fit(cv, translate('Error: ') + (model.error ? whole(model.error) : translate('playback stopped')), 28, bw, LIT), x0, SH - 54, 28, '#ff6b6b', LIT);
            if (barT) barT();
        }
        let removeArmed = null;   // {id, t}: the player's Downloaded pressed once (ov:dl)
        // CarTV: -10 / +10 on a channel are the previous / next channel of its row
        const liveStep = (dir) => { if (!model.live) return false; if (dir < 0) skipPrev(false); else skipNext(false); return true; };
        // a red LIVE pill at the player's foot, with how far behind the broadcast it plays
        function livePill(cv, x, y) {
            const lt = translate('LIVE'), lw = cv.textWidth(lt, 22, LITB) + 22;
            cv.roundRect(x, y - 30, lw, 34, 8, '#cc0000');
            cv.text(lt, x + 11, y - 6, 22, '#ffffff', LITB);
            const b = Math.round((model.behind || 0) / 1000);
            if (b > 0) cv.text(whole('{seconds} s behind', { seconds: b }), x + lw + 14, y - 6, 22, '#dddddd', LIT);
        }
        function drawFull(cv) {
            const pl = cv.place, s = pl.scale, FW = pl.w / s, SH = pl.h / s, dx = pl.ox / s, dy = pl.oy / s;
            let SW = FW;                                   // the video's part: all of it, or left of the side pane
            cv.chrome = null;              // no header or bar composed over it (display.js present)
            // read: the page stays placed as the browsing pages (reaching down), so oy, and the targets with it, hold
            void cv.extra;
            const ctls = [];                               // the controls this frame shows (a double tap on them is theirs)
            const tg = (x, y, w, h, run, key, r, turn, hold) => { ctls.push({ x, y, w, h }); return cv.target(x - dx, y - dy, w, h, run, key, r, turn, hold); };
            cv.xf(1, 0, 0).fillRect(0, 0, pl.w, pl.h, '#000000');
            seekBar = null;                                // (set again where this frame draws the bar)
            const pod = model.active() && noVideo();   // driving: podcast mode (no picture, big controls, always shown)
            const pane = !pod && paneShown();
            if (pane) SW = FW - PANE_W;
            if (!pane) paneBody = null;                   // (shown: kept, pinned() reads it before drawPane places it again)
            picArea = pod ? null : { SW, s, ctls };        // double taps: the video player only (podcast mode has its big buttons)
            if (videoShown && !pod) cv.video(VID, ...vbox(0, 0, pane ? Math.round(SW * s) : pl.w, pl.h), 0);
            if (!overlay() && !pod) {
                cv.xf(); ovKeys().forEach((k) => tg(0, 0, SW, SH, wake, k, 0, k === 'ov:bar' ? turnSeek : undefined));
                picArea.ctls = [];                         // (hidden: those keys only wake it, no control under a tap)
                return;
            }
            cv.xf(s, 0, 0);
            const LX = HMI.left / s, act = model.active(), live = model.state === 'playing' || model.state === 'paused';
            const cx = SW / 2, cy = SH / 2 - 6, run = (fn) => () => { fn(); wake(); };
            if (pod) { drawPodcast(cv, SW, SH, LX, tg, run, live); hmiIcons(cv); return; }
            // a round control: dark, white when the controller is on it (its glyph dark then)
            const ctl = (key, x, y, r, fn, glyph, hold) => {
                const f = focusKey === key;
                cv.circle(x, y, r, f ? '#ffffff' : '#00000099');
                glyph(f ? '#0f0f0f' : '#ffffff');
                tg(x - r - 6, y - r - 6, 2 * r + 12, 2 * r + 12, run(fn), key, r + 6, undefined, hold);
            };
            // top: back to the list, the title and channel over a scrim
            cv.gradientRect(0, 0, SW, 160, [[0, '#000000d8'], [1, '#00000000']]);
            const bx = LX + 44, by = 52, topAt = cv.targets.length;
            ctl('ov:back', bx, by, 30, () => goBack(browse), (c) => cv.polyline([[bx + 5, by - 12], [bx - 7, by], [bx + 5, by + 12]], 5, c));
            const ch = model.channel || (model.item(model.id) || {}).channel;
            // top right, Download (cap download), left of On phone: a press downloads the video; on one downloaded (or on its
            // way), the first press asks "Press again to remove" for 5 s (as Sign out), the second removes it
            let tright = SW - 64;
            if (model.id && model.can('download') && !model.live) {
                const sv = model.saved(model.id), dlx = SW - 150 - 42 - cv.textWidth(translate('On phone'), 24, LIT) - 70;
                const armed = !!removeArmed && removeArmed.id === model.id && !!sv && !sv.error;
                const label = armed ? translate('Press again to remove') : !sv ? translate('Download') : sv.ready ? translate('Downloaded') : dlText(sv);
                ctl('ov:dl', dlx, by, 30, () => {
                    if (!sv || sv.error) { model.download(model.id, String(settings.get('quality') || 'auto')); return; }
                    if (removeArmed) clearTimeout(removeArmed.t);
                    if (armed) { removeArmed = null; model.remove(model.id); return; }
                    const a = removeArmed = { id: model.id, t: setTimeout(() => { if (removeArmed === a) { removeArmed = null; dirty = true; } }, 5000) };
                }, (c) => {
                    if (sv && sv.ready) cv.polyline([[dlx - 12, by], [dlx - 3, by + 10], [dlx + 13, by - 9]], 5, c);
                    else { cv.line(dlx, by - 15, dlx, by + 4, 4, c); cv.polyline([[dlx - 9, by - 5], [dlx, by + 5], [dlx + 9, by - 5]], 4, c); cv.roundRect(dlx - 13, by + 10, 26, 4, 2, c); }
                    if (sv && !sv.ready && !sv.error && sv.pct > 0) cv.arc(dlx, by, 27, 31, 0, sv.pct * 3.6, C.red, { round: true });
                });
                const lw = cv.textWidth(label, 24, LIT);
                cv.text(label, dlx - 42, by + 9, 24, sv && sv.error ? '#ff8a80' : '#ffffff', Object.assign({}, LIT, { align: 'right' }));
                tright = dlx - 42 - lw - 24;
            }
            // left of them, Comments and Ask (the side pane's two modes), each pink while its pane is open
            if (!model.can('download')) tright = SW - 150 - 42 - cv.textWidth(translate('On phone'), 24, LIT) - 24;
            [['comments', 'ov:notes', 'Comments', (k, nx) => {
                cv.strokeRoundRect(nx - 15, by - 14, 30, 22, 6, 3, k);
                cv.polyline([[nx - 6, by + 8], [nx - 9, by + 16], [nx + 2, by + 8]], 3, k);
            }], ['ask', 'ov:ask', 'Ask', (k, nx) => sparkle(cv, nx, by, 15, k)]].forEach(([m, key, label, glyph]) => {
                if (!model.id || !canPane(m) || model.live) return;
                const on = pane && paneMode === m, nx = tright - 30;
                ctl(key, nx, by, 30, () => togglePane(m), (c) => glyph(on && c === '#ffffff' ? C.red : c, nx));
                if (pane) { tright = nx - 30 - 24; return; }   // (beside the pane: icons only, the title keeps room)
                const nt = translate(label);
                cv.text(nt, nx - 42, by + 9, 24, on ? C.red : '#ffffff', Object.assign({}, LIT, { align: 'right' }));
                tright = nx - 42 - cv.textWidth(nt, 24, LIT) - 24;
            });
            if (model.title) cv.text(fit(cv, model.title, 30, Math.min(SW - LX - 160, tright - LX - 96), LITB), LX + 96, by - 4, 30, '#ffffff', LITB);
            if (ch) cv.text(fit(cv, ch, 22, Math.min(SW - LX - 300, tright - LX - 96), LIT), LX + 96, by + 30, 22, '#cccccc', LIT);
            // top right, On phone: a QR code of the video's public link at this second
            if (model.id && !model.live) {
                const px = SW - 150;
                ctl('ov:qr', px, by, 30, () => { qrUntil = qrUntil > Date.now() ? 0 : Date.now() + 30000; qrAt = model.elapsed; }, (c) => {
                    cv.strokeRoundRect(px - 10, by - 17, 20, 34, 4, 3, c); cv.fillRect(px - 4, by + 10, 8, 3, c);
                });
                cv.text(translate('On phone'), px - 42, by + 9, 24, '#ffffff', Object.assign({}, LIT, { align: 'right' }));
            } else if (model.id && model.live && /^u-\d+$/.test(String(model.id))) {
                // CarTV: one of "Sursele mele" playing: Delete source (pressed twice within 5 s)
                const px = SW - 150, armed = delArmed && delArmed.id === model.id && Date.now() < delArmed.until;
                ctl('ov:del', px, by, 30, () => {
                    if (armed) { delArmed = null; ctl2.send({ cmd: 'remove_source', id: model.id }); return; }
                    delArmed = { id: model.id, until: Date.now() + 5000 };
                    setTimeout(changed, 5100);
                }, (c) => {
                    cv.fillRect(px - 12, by - 12, 24, 4, c); cv.fillRect(px - 4, by - 16, 8, 4, c);
                    cv.roundRect(px - 9, by - 6, 18, 22, 3, c);
                });
                cv.text(armed ? translate('Press again to delete it') : translate('Delete source'), px - 42, by + 9, 24, armed ? '#ff6b6b' : '#ffffff', Object.assign({}, LIT, { align: 'right' }));
            }
            // laid out from the right, so declared out of order: the knob goes through them as they read, left to right
            cv.targets.splice(topAt, Infinity, ...cv.targets.slice(topAt).sort((p, q) => p.x - q.x));
            if (model.id && qrUntil > Date.now()) {
                const url = 'https://youtu.be/' + model.id + (qrAt > 5000 ? '?t=' + Math.floor(qrAt / 1000) : ''), mod = 8;   // a fixed code while it is scanned
                const n = QR.encode(url).length, side = (n + 8) * mod, cw = side + 520, chh = side + 60, qx0 = cx - cw / 2, qy0 = cy - chh / 2;
                cv.roundRect(qx0, qy0, cw, chh, 24, '#212121f2');
                cv.roundRect(qx0 + 30 - 6, qy0 + 30 - 6, side + 12, side + 12, 18, '#ffffff');
                QR.draw(cv, url, qx0 + 30, qy0 + 30, mod);
                cv.text(translate('Continue on your phone'), qx0 + side + 80, qy0 + chh / 2 - 20, 34, '#ffffff', LITB);
                cv.text(translate('Scan with the camera to go on from ') + clock(qrAt), qx0 + side + 80, qy0 + chh / 2 + 24, 22, '#cccccc', LIT);
                tg(qx0, qy0, cw, chh, () => { qrUntil = 0; wake(); }, 'ov:qrcard', 24);
                cv.xf();
                hmiIcons(cv);
                return;
            }
            // middle left, Close: the video ends and the list shows again (mirrors Quality / Zoom on the right)
            if (act) {
                const kx = LX + (pane ? 100 : 150);
                ctl('ov:close', kx, cy, 42, closeVideo, (c) => xGlyph(cv, kx, cy, 15, c));
                cv.text(translate('Close'), kx, cy + 76, 22, '#dddddd', { literal: true, align: 'center' });
            }
            // beside it, Repeat (pink while on): the video plays again from the start when it ends
            if (model.id && live && canRepeat() && !pane && !model.live) {   // (beside the pane: in the menu only)
                const rx = LX + 330, on = repeatOn();
                ctl('ov:repeat', rx, cy, 42, toggleRepeat, (c) => repeatGlyph(cv, rx, cy, on && c === '#ffffff' ? C.red : c));
                cv.text(translate(on ? 'Repeat on' : 'Repeat'), rx, cy + 76, 22, on ? C.red : '#dddddd', { literal: true, align: 'center' });
            }
            // middle: -10 s, play / pause, +10 s (held: previous / next); preparing: the ring with the percentage
            let mid = null;
            if (!model.connected) mid = OFF;
            else if (model.state === 'error') mid = translate('Error: ') + (model.error ? whole(model.error) : translate('playback stopped'));
            const up = upNext;
            if (up) {
                mid = message('Up next in {seconds} s: {title}', { seconds: Math.max(1, Math.ceil((nextAt - Date.now()) / 1000)), title: up.title || up.id });
                ctl('ov:play', cx, cy, 58, () => { nextAt = 1; }, (c) => tri(cv, cx + 5, cy, 46, c));
            } else if (!act && model.state !== 'error') mid = model.state === 'ended' ? translate('Finished') : whole('Pick a channel');
            else if (model.live && model.buffering) mid = translate('Loading...');
            else if (noVideo()) mid = translate('Video stops while driving - the sound plays on');
            else if (!gpu()) mid = translate('The picture needs the GPU renderer (mgu-render) - the sound plays');
            else if (live && !videoShown) mid = translate('Starting the picture...');
            if (model.state === 'preparing') {
                const p = Math.max(0, Math.min(100, model.pct || 0));
                cv.circle(cx, cy, 56, '#00000099');
                cv.arc(cx, cy, 44, 52, 0, 360, '#ffffff26');
                if (p > 0) cv.arc(cx, cy, 44, 52, 0, p * 3.6, C.red, { round: true });
                cv.text(Math.round(p) + '%', cx, cy + 10, 30, '#ffffff', { literal: true, font: 'bold', align: 'center' });
                cv.text(prepText(), cx, cy + 100, 26, '#dddddd', { literal: true, align: 'center' });
            } else if (live) {
                // -10 s / +10 s; held, previous / next video (#18: the button shows it, letting go takes it)
                const skip = (key, x, dir) => ctl(key, x, cy, 42, () => liveStep(dir) || model.skip(dir * 10000), (c) => {
                    if (skipHeld(dir) || model.live) {
                        cv.quad([[x - 14 * dir, cy - 20], [x - 14 * dir, cy + 20], [x + 12 * dir, cy], [x - 14 * dir, cy - 20]], c);
                        cv.fillRect(dir > 0 ? x + 13 : x - 20, cy - 20, 7, 40, c);
                        return;
                    }
                    cv.arc(x, cy, 19, 23.5, dir < 0 ? 0 : 60, dir < 0 ? 300 : 360, c);
                    cv.quad([[x - 1 * dir, cy - 29], [x + 9 * dir, cy - 21], [x - 1 * dir, cy - 13], [x - 1 * dir, cy - 29]], c);
                    cv.text('10', x, cy + 7, 18, c, { literal: true, font: 'bold', align: 'center' });
                }, skipBtn(dir));
                skip('ov:rw', cx - (pane ? 180 : 210), -1);
                ctl('ov:play', cx, cy, 58, () => model.toggle(), (c) => {
                    if (model.state === 'paused') tri(cv, cx + 5, cy, 46, c);
                    else { cv.roundRect(cx - 17, cy - 22, 12, 44, 3, c); cv.roundRect(cx + 5, cy - 22, 12, 44, 3, c); }
                });
                skip('ov:ff', cx + (pane ? 180 : 210), 1);
                // right: Video quality (a press takes the next one; the video starts again there) and zoom (fill crops)
                const qv = String(settings.get('quality') || 'auto'), fl = settings.get('fill') !== false, qx = SW - (pane ? 260 : 330), zx = SW - (pane ? 110 : 150);
                if (!model.live) ctl('ov:q', qx, cy, 42, () => { const q = QUALITIES[(QUALITIES.indexOf(qv) + 1) % QUALITIES.length]; settings.set('quality', q); model.quality(q); },
                    (c) => cv.text(qv === 'auto' ? translate('Auto') : qv + 'p', qx, cy + 8, 22, c, { literal: true, font: 'bold', align: 'center' }));
                if (!model.live) cv.text(translate('Quality'), qx, cy + 76, 22, '#dddddd', { literal: true, align: 'center' });
                ctl('ov:zoom', zx, cy, 42, () => { settings.set('fill', !fl); model.fill(!fl); }, (c) => {
                    cv.strokeRoundRect(zx - 22, cy - 15, 44, 30, 4, 3, c);
                    if (fl) cv.fillRect(zx - 22, cy - 15, 44, 30, c); else cv.fillRect(zx - 12, cy - 15, 24, 30, c);
                });
                cv.text(translate(fl ? 'Unzoom' : 'Zoom'), zx, cy + 76, 22, '#dddddd', { literal: true, align: 'center' });
            } else if (model.state === 'error' && model.id && model.connected) {
                const tx = cx - 105, lx = cx + 105; // the pair centred under the title
                ctl('ov:play', tx, cy, 58, again, (c) => retryGlyph(cv, tx, cy, 26, c));
                cv.text(translate('Try again'), tx, cy + 100, 26, '#dddddd', { literal: true, align: 'center' });
                // beside it: the logs page (an arrow going up, out of the car)
                ctl('ov:logs', lx, cy, 42, openLogs, (c) => { cv.line(lx, cy + 15, lx, cy - 14, 5, c); cv.polyline([[lx - 12, cy - 2], [lx, cy - 14], [lx + 12, cy - 2]], 5, c); });
                cv.text(whole('Send logs'), lx, cy + 100, 26, '#dddddd', { literal: true, align: 'center' });
            }
            if (mid) cv.text(fit(cv, mid, 30, SW - 2 * LX, LIT), cx, model.state === 'preparing' || live || up || (model.state === 'error' && model.id) ? cy + 150 : cy + 10, 30, '#ffffff', { literal: true, align: 'center' });
            if (mid && offlineHint()) cv.text(fit(cv, offlineHint(), 26, SW - 2 * LX, LIT), cx, model.id ? cy + 196 : cy + 56, 26, '#ffd27a', { literal: true, align: 'center' });
            // bottom: the progress bar (the track, the part played, the scrubber) and the times; its target recorded
            // last (after Skip and Start over): the knob seeks there, so turning ends on it
            let barT = null;
            if (model.total > 0 && live) {
                cv.gradientRect(0, SH - 150, SW, 150, [[0, '#00000000'], [1, '#000000d8']]);
                const x0 = LX + 40, w = SW - x0 - 40, y = SH - 66, el = shownAt(), fx = x0 + Math.round(w * Math.min(1, el / model.total)), bf = focusKey === 'ov:bar';
                const at = (ms) => x0 + Math.round(w * Math.min(1, ms / model.total)), ex = model.extras && model.extras.id === model.id ? model.extras : null;
                cv.roundRect(x0, y, w, 6, 3, '#ffffff55');
                cv.roundRect(x0, y, fx - x0, 6, 3, C.red);
                if (ex) sbSegs(ex).forEach((g) => cv.fillRect(at(g[0]), y, Math.max(3, at(g[1]) - at(g[0])), 6, sbColor(g)));   // SponsorBlock: skipped green, asked yellow
                if (ex) ex.chapters.forEach((c) => { if (c[0] > 0) cv.fillRect(at(c[0]) - 2, y, 4, 6, '#000000'); });
                if (bf) cv.circle(fx, y + 3, 18, '#ffffff');
                cv.circle(fx, y + 3, bf || scrub ? 14 : 10, C.red);
                barT = () => tg(x0 - 10, y - 34, w + 20, 70, run(() => model.toggle()), 'ov:bar', 0, turnSeek);
                seekBar = { x0, w, y0: y - 40, y1: y + 40, s };
                scrubBubble(cv, fx, y - 8);
                const tt0 = clock(el) + ' / ' + clock(model.total), tw = cv.textWidth(tt0, 24, LITB), chap = model.chapter();
                cv.text(tt0, x0, SH - 22, 24, '#ffffff', LITB);
                if (chap) cv.text(fit(cv, '·  ' + chap, 24, w - tw - 20, LIT), x0 + tw + 14, SH - 22, 24, '#dddddd', LIT);
            }
            if (model.live && live) livePill(cv, LX + 40, SH - 40);
            const resumed = live && resumePill(cv, LX + 40, SH - 170, 60, 26, tg, run);
            if (!resumed && model.toast && Date.now() < model.toast.until && live) {
                const tt = model.toast.warn ? model.toast.text : translate(model.toast.text), tw2 = cv.textWidth(tt, 24, LIT) + 48, wn = model.toast.warn;
                cv.roundRect(LX + 40, SH - 150, tw2, 50, 25, wn ? '#4a3a10e6' : '#1f3d1fe6');
                cv.text(tt, LX + 64, SH - 116, 24, wn ? '#ffd27a' : '#7ee07e', LIT);
            }
            const ask = live && askSeg();
            if (ask) {
                const tt = translate('Skip ') + translate(sbName(ask[2])), w2 = cv.textWidth(tt, 28, LITB) + 70, sx = SW - 60 - w2, sy = SH - 168, f = focusKey === 'ov:sbskip';
                cv.roundRect(sx, sy, w2, 60, 30, f ? '#ffffff' : '#3a3a3ae6');
                cv.text(tt, sx + 35, sy + 40, 28, f ? '#0f0f0f' : '#ffffff', LITB);
                tg(sx, sy, w2, 60, run(sbJump(ask)), 'ov:sbskip', 30);
            }
            // a double tap's hint on its side: « 10 s / 20 s » (10 s a tap after the first)
            if (tapFx && Date.now() < tapFx.until) {
                const t = (tapFx.dir < 0 ? '«  ' : '') + tapFx.n * 10 + ' s' + (tapFx.dir > 0 ? '  »' : ''), tw = cv.textWidth(t, 34, LITB) + 56;
                const hx = tapFx.dir < 0 ? LX + 60 : SW - 60 - tw, hy = cy - 150;
                cv.roundRect(hx, hy, tw, 64, 32, '#000000b0');
                cv.text(t, hx + tw / 2, hy + 44, 34, '#ffffff', { literal: true, font: 'bold', align: 'center' });
            }
            if (pane) drawPane(cv, SW, FW - SW, SH, tg, run, s);
            if (barT) barT();
            hmiIcons(cv);
        }
        // the side pane at x0, w wide: its title and a close button, then its lines from paneTop (Ask: YouTube's "Ask
        // Gemini" line under them); the knob turned on it or a finger moving it scrolls it, a tap on an error asks again
        const PANE_W = 500, PANE_LINE = 34;   // (of the 1600 the overlay has: the controls close up beside it)
        let paneMemo = { k: null, lines: [], anchor: -1 }, paneAnchor = -1, keyArmed = null, paneFrame = 0, paneVis = { first: 0, end: 0 };
        // the controller on a group of the pane not shown whole: scrolled to its first line
        function paneReveal(key) {
            const ls = paneMemo.lines, a = ls.findIndex((l) => l.g && l.g.key === key);
            if (a < 0) return;
            let b = a;
            while (b + 1 < ls.length && ls[b + 1].g === ls[a].g) b++;
            if (a < paneVis.first || b >= paneVis.end) { paneTop = a; dirty = true; }
        }   // keyArmed: Remove key pressed once (its timer)
        function drawPane(cv, x0, w, SH, tg, run, s) {
            const id = model.id, ask = paneMode === 'ask';
            if (!ask) model.loadNotes(id, 'comments');
            else if (model.auth.state === 'signed_in') model.loadAsk(id);   // (free: YouTube's own suggested questions)
            const a = ask && model.ask && model.ask.id === id ? model.ask : null, cm = !ask && model.notes && model.notes.id === id ? model.notes.comments : null;
            cv.fillRect(x0, 0, w, SH, '#0f0f0ff4');
            const head = ask ? (a && a.title) || 'Gemini' : translate('Comments') + (cm && cm.count ? '  ' + cm.count : '');
            const hl = paragraph(cv, head, 24, w - 130).slice(0, 2);
            hl.forEach((t, i) => cv.text(fit(cv, t, 24, w - 130, LIT), x0 + 24, (hl.length > 1 ? 42 : 58) + i * 32, 24, '#ffffff', LITB));
            const kx = x0 + w - 50, kf = focusKey === 'ov:pclose';
            cv.circle(kx, 50, 26, kf ? '#ffffff' : C.ph);
            xGlyph(cv, kx, 50, 11, kf ? '#0f0f0f' : '#ffffff');
            tg(kx - 32, 18, 64, 64, run(() => togglePane(paneMode)), 'ov:pclose', 32);
            let y0 = 100;
            const y1 = SH - (ask ? 70 : 16);
            if (!ask) {   // the comments' order, YouTube's two pills (the one shown filled)
                let px = x0 + 24;
                [['top', 'Top'], ['new', 'Newest']].forEach(([k, label]) => {
                    const t = translate(label), tw = cv.textWidth(t, 22, LIT) + 40, on = model.csort === k;
                    if (focusKey === 'ov:sort:' + k) cv.strokeRoundRect(px - 5, 99, tw + 10, 54, 27, 3, '#ffffff');
                    cv.roundRect(px, 104, tw, 44, 22, on ? '#f1f1f1' : '#3f3f3f');
                    cv.text(t, px + tw / 2, 134, 22, on ? '#0f0f0f' : '#ffffff', { literal: true, align: 'center' });
                    tg(px - 5, 99, tw + 10, 54, run(() => { if (model.sortComments(k)) paneTop = 0; }), 'ov:sort:' + k, 27);   // (the new list from its top)
                    px += tw + 14;
                });
                y0 = 166;
            }
            if (ask) {   // "Ask Gemini", in YouTube's words (the account's language)
                const f = a && a.foot.length ? a.foot : ['', 'Gemini'], t0 = f.length > 1 ? f[0] : '', t1 = f[f.length - 1];
                const w0 = t0 ? cv.textWidth(t0, 22, LIT) : 0, tot = w0 + 32 + cv.textWidth(t1, 22, LITB), fx = x0 + Math.round((w - tot) / 2), fy = SH - 26;
                cv.fillRect(x0 + 24, SH - 66, w - 48, 1, '#ffffff22');
                if (t0) cv.text(t0, fx, fy, 22, C.dim, LIT);
                sparkle(cv, fx + w0 + 13, fy - 8, 11, '#ffffff');
                cv.text(t1, fx + w0 + 32, fy, 22, '#ffffff', LITB);
            }
            const lines = paneLines(cv, w - 60);
            if (paneMemo.anchor !== paneAnchor) { paneAnchor = paneMemo.anchor; if (paneAnchor >= 0) paneTop = paneAnchor; }   // (a question asked: it and its answer in view)
            let room = y1 - y0, last = lines.length;   // the last first line that still fills the pane
            while (last > 0 && room - lines[last - 1].h >= 0) room -= lines[--last].h;
            paneTop = Math.max(0, Math.min(paneTop, last));
            // the lines that fit, then the groups they make (a card, a moment, a video, a chip): their place this frame
            const vis = [], gs = [];
            paneFrame++;
            let end = paneTop;
            for (let y = y0; end < lines.length && y + lines[end].h <= y1; y += lines[end++].h) vis.push([lines[end], y]);
            paneVis = { first: paneTop, end };
            vis.forEach(([l, y]) => {
                const g = l.g;
                if (!g) return;
                if (g.f !== paneFrame) { g.f = paneFrame; g.ya = y; g.vn = 0; gs.push(g); }
                g.yb = y + l.h; g.vn++;
            });
            const X = x0 + 24;
            gs.forEach((g) => {
                const gi = g.ind || 0;   // (a reply: indented under its comment)
                if (g.card) cv.roundRect(x0 + 16 + gi, g.ya, w - 40 - gi, g.yb - g.ya, 16, gi ? '#1e1e1e' : C.ph);
                if (g.key && !g.chip && focusKey === g.key) cv.strokeRoundRect(x0 + 12 + gi, g.ya - 2, w - 32 - gi, g.yb - g.ya + 4, 18, 3, '#ffffff');
                if (g.thumb && g.vn === g.n) {   // a video card's picture, once the whole card shows (a picture is never cut)
                    const th = model.thumbs[g.thumb];
                    if (!th) model.wantThumb(g.thumb);
                    const pid = th && cv.place ? slot(g.thumb, th) : null;
                    if (pid) cv.picture(pid, X + 4, g.ya + 12, 144, 81, 10); else cv.roundRect(X + 4, g.ya + 12, 144, 81, 10, '#3f3f3f');
                }
            });
            vis.forEach(([l, y]) => {
                if (l.pill) {   // a suggested question (outlined, white while the controller is on it), the one asked (filled), Remove key
                    const f = l.g && focusKey === l.g.key, tw = Math.max(cv.textWidth(l.t, 22, LIT), l.t2 ? cv.textWidth(l.t2, 22, LIT) : 0) + 44, px = x0 + w - 36 - tw, py = y + 6, ph = l.h - 12;
                    if (f) cv.roundRect(px, py, tw, ph, Math.min(ph / 2, 25), '#ffffff');
                    else if (l.pill === 'fill') cv.roundRect(px, py, tw, ph, Math.min(ph / 2, 25), '#3f3f3f');
                    else cv.strokeRoundRect(px, py, tw, ph, Math.min(ph / 2, 25), 2, '#ffffffaa');
                    const tc = f ? '#0f0f0f' : '#ffffff', tl = { literal: true, align: 'center' };
                    if (l.t2) { cv.text(l.t, px + tw / 2, py + 33, 22, tc, tl); cv.text(l.t2, px + tw / 2, py + 63, 22, tc, tl); } else cv.text(l.t, px + tw / 2, py + ph / 2 + 8, 22, tc, tl);
                    return;
                }
                if (l.av) {   // a comment's author: their picture, else a round initial (while it comes, or with none)
                    const cx = X + l.avx, th = l.avp ? model.avatars[l.avp] : null;
                    if (l.avp && !th) model.wantAvatar(l.avp);
                    const pid = th && cv.place ? slot('av:' + l.avp, th) : null;
                    if (pid) cv.picture(pid, cx - 17, y + 3, 34, 34, 17);
                    else {
                        cv.circle(cx, y + 20, 17, l.avc);
                        cv.text(l.av, cx, y + 28, 20, '#ffffff', { literal: true, font: 'bold', align: 'center' });
                    }
                }
                if (l.info) { cv.strokeRoundRect(X, y + 7, 22, 22, 11, 2, C.dim); cv.text('i', X + 11, y + 25, 16, C.dim, { literal: true, font: 'bold', align: 'center' }); }
                if (l.ts) cv.text(l.ts, X, y + l.size + 4, l.size, C.red, LITB);
                if (l.t) cv.text(l.t, X + (l.ind || 0), y + l.size + 4, l.size, l.c, l.b ? LITB : LIT);
                if (l.rep) cv.text(l.rep, X + (l.ind || 0) + (l.t ? cv.textWidth(l.t, l.size, LIT) + 24 : 0), y + l.size + 4, l.size, '#3ea6ff', LITB);   // (a tap opens them)
            });
            if (last > 0) {   // where it is: a thin bar on the right
                const th = y1 - y0, kh = Math.max(40, th * (lines.length - last) / lines.length);
                cv.roundRect(x0 + w - 10, y0 + (th - kh) * paneTop / last, 4, kh, 2, '#ffffff55');
            }
            // the knob goes group to group: the nearest one above and below the shown lines are thin targets at the
            // edges (focused or pressed, they scroll into view: onPageFocus), so turning walks the whole pane
            const keyed = lines.some((l) => l.g && l.g.key), near = (from, to, step) => { for (let i = from; i !== to; i += step) if (lines[i].g && lines[i].g.key && gs.indexOf(lines[i].g) < 0) return lines[i].g.key; return null; };
            const above = keyed && near(paneTop - 1, -1, -1), below = keyed && near(end, lines.length, 1);
            if (above) tg(x0, y0, w, 8, run(() => paneReveal(above)), above, 0);
            gs.forEach((g) => { if (g.key) tg(x0, g.ya, w, g.yb - g.ya, run(g.tap || (() => {})), g.key, 16); });   // (before the pane's own: a tap finds them first)
            if (below) tg(x0, y1 - 8, w, 8, run(() => paneReveal(below)), below, 0);
            const retry = ask ? a && a.error && a.error !== 'signin' && a.error !== 'noask' && (() => model.loadAsk(id, true)) : cm && cm.error && (() => model.loadNotes(id, 'comments', true));
            tg(x0, y0, w, y1 - y0, run(() => { if (retry) retry(); }), 'ov:pane', 0, keyed ? undefined : (d) => { paneTop += d * 3; wake(); });
            paneBody = { x0, y0, y1, s };
        }
        // Gemini's four-pointed star (the Ask button, the "Ask Gemini" line): two thin diamonds
        function sparkle(cv, x, y, r, c) {
            const q = r * 0.3;
            cv.quad([[x, y - r], [x + q, y], [x, y + r], [x - q, y]], c);
            cv.quad([[x - r, y], [x, y - q], [x + r, y], [x, y + q]], c);
        }
        // the pane's lines {t, size, c (colour), b (bold), ind (indent), h (height), g (its group: card, tap, key), pill,
        // ts (a moment's time), av/avc (an initial), info}, wrapped to maxW; kept while nothing it shows changed
        // (paragraph() measures every word). anchor: the last question asked's line (scrolled to once)
        const SUM_ERR = { badkey: 'Gemini refused the key: paste a new one on the Phone remote page', quota: 'The Gemini key has no free quota left for now: try again later',
            failed: 'Gemini could not sum up this video - tap to try again', noask: 'YouTube does not offer a summary for this video', offline: 'No connection - tap to try again' };
        function paneLines(cv, maxW) {
            const id = model.id, ask = paneMode === 'ask', signedIn = model.auth.state === 'signed_in';
            const n = model.notes && model.notes.id === id ? model.notes : null, cm = n && n.comments, sm = n && n.summary;
            const a = ask && model.ask && model.ask.id === id ? model.ask : null;
            const key = JSON.stringify([paneMode, id, maxW, model.gemini, signedIn, !!keyArmed, ask
                ? [a && [a.loading, a.error, a.note, a.chips, a.turns.map((t) => [t.q, t.loading, t.error, t.blocks.length])], sm && [sm.loading, sm.error, sm.text.length]]
                : cm && [cm.loading, cm.error, cm.items.length, model.csort, model.replies && [model.replies.c, model.replies.loading, model.replies.error, model.replies.items.length]]]);
            if (paneMemo.k === key) return paneMemo.lines;
            const out = [];
            let anchor = -1, gid = 0;   // gid: each group's own number in its key (a moment or a video can come twice)
            const gap = (h) => out.push({ t: '', h: h || 14 });
            const para = (text, size, c, o) => {
                const ind = (o && o.ind) || 0;
                paragraph(cv, text, size, maxW - ind).forEach((t, i) => out.push(Object.assign({ t: fit(cv, t, size, maxW - ind, LIT), size, c, h: Math.round(size * 1.4) }, o || {}, i && o && o.info ? { info: false } : {})));
            };
            const say = (k) => para(translate(k), 24, C.dim);
            const pill = (t, g, kind) => {   // up to two lines (a question is read before it is asked)
                const ls = paragraph(cv, t, 22, maxW - 80), two = ls.length > 1;
                out.push({ t: fit(cv, ls[0] || t, 22, maxW - 80, LIT), t2: two ? fit(cv, ls.length > 2 ? ls[1] + ' …' : ls[1], 22, maxW - 80, LIT) : '', pill: kind || 'line', h: two ? 92 : 62, g: g && Object.assign({ chip: true }, g) });
            };
            // Gemini's text: paragraphs and "- " points, each a place the knob stops on (5 lines at most: a long answer
            // is read turn by turn)
            const text = (s) => s.split('\n').forEach((l) => {
                if (!l.trim()) return gap();
                const pt = /^\s*[-*] /.test(l), ls = paragraph(cv, l.replace(/^\s*[-*] /, '').replace(/\*\*/g, ''), 24, maxW - (pt ? 28 : 0));
                let g = null;
                ls.forEach((t, i) => {
                    if (i % 5 === 0) g = { key: 'ov:t:' + gid++ };
                    out.push({ t: (pt && !i ? '•  ' : '') + fit(cv, t, 24, maxW - (pt ? 28 : 0), LIT), ind: pt && i ? 28 : 0, size: 24, c: pt ? C.text : '#ffffff', h: 34, g });
                });
            });
            const asked = (q) => { gap(6); anchor = out.length; pill(q, null, 'fill'); };
            const answer = (bs) => bs.forEach((b) => {
                if (b.videos) {   // suggested videos: a card each, a tap plays it
                    return b.videos.forEach((v) => {   // its picture on the left (drawPane), title, channel, views and age
                        const g = { card: true, tap: () => play(v.id, v), key: 'ov:vid:' + gid++ + ':' + v.id, thumb: v.id };   // (no list: the queue stays the one it came from)
                        const TX = 160, tw = maxW - TX - 8, ls = [{ t: '', h: 12, g }];
                        paragraph(cv, v.title || v.id, 22, tw).slice(0, 2).forEach((t) => ls.push({ t: fit(cv, t, 22, tw, LIT), size: 22, c: '#ffffff', b: true, ind: TX, h: 30, g }));
                        const meta = [(Array.isArray(v.meta) ? v.meta : []).filter((s) => typeof s === 'string' && s).join(' • '), v.duration_s ? clock(v.duration_s * 1000) : ''].filter(Boolean).join('  ·  ');
                        [chanName(v.channel), meta].forEach((s) => { if (s) ls.push({ t: fit(cv, s, 20, tw, LIT), size: 20, c: C.dim, ind: TX, h: 28, g }); });
                        const hh = ls.reduce((n, l) => n + l.h, 0);
                        ls.push({ t: '', h: Math.max(12, 105 - hh), g });   // (the picture's 81 px and its margins)
                        g.n = ls.length;
                        out.push(...ls); gap(10);
                    });
                }
                if (typeof b.ms !== 'number') return text(b.text), gap(8);
                // a moment of the video: its time (pink), a tap goes there
                const g = { tap: () => model.seekTo(b.ms), key: 'ov:seek:' + gid++ + ':' + b.ms }, ts = b.ts || clock(b.ms), tw = cv.textWidth(ts, 24, LITB) + 14;
                paragraph(cv, b.text.replace(/\*\*/g, ''), 24, maxW - tw).forEach((t, i) => out.push({ t: fit(cv, t, 24, maxW - tw, LIT), ts: i ? '' : ts, size: 24, c: C.text, ind: tw, h: 34, g }));
                gap(12);
            });
            if (ask) {
                const own = model.can('ask') && signedIn && !(a && (a.error === 'signin' || a.error === 'noask'));
                if (own) {   // YouTube's Ask: its warning, the questions asked and their answers, then its suggested questions
                    if (!a || a.loading) say('Gemini is watching the video...');
                    else if (a.error) say(SUM_ERR[a.error] || SUM_ERR.offline);
                    else {
                        if (a.note) para(a.note, 20, C.dim, { ind: 32, info: true });
                        a.turns.forEach((t) => {
                            asked(t.q);
                            if (t.loading) say('Gemini is watching the video...');
                            else if (t.error) say(t.error === 'offline' ? SUM_ERR.offline : 'Gemini could not answer - ask again');
                            else answer(t.blocks);
                        });
                        gap(6);
                        a.chips.slice(0, a.turns.length ? 3 : 5).forEach((q, i) => pill(q, { tap: () => model.askChip(i), key: 'ov:chip:' + i }));
                    }
                } else {   // no account (or no Ask for this video): the summary on the user's own Gemini key, if any
                    if (a && a.error === 'noask') say(SUM_ERR.noask);
                    if (!model.gemini || !model.can('summary')) { if (!(a && a.error === 'noask')) say('Sign in to YouTube (in the menu) and Gemini sums up each video here, as in the YouTube app. Without an account: a free Gemini API key (aistudio.google.com/apikey) pasted on the Phone remote page.'); }
                    else {
                        const q = translate('Summarize the video');
                        if (sm) {
                            asked(q);
                            if (sm.loading) say('Gemini is watching the video...');
                            else if (sm.error) say(SUM_ERR[sm.error] || SUM_ERR.failed);
                            else text(sm.text);
                        }
                        gap(6);
                        if (!sm || (sm.error && sm.error !== 'nokey' && sm.error !== 'noask')) pill(q, { tap: () => model.loadNotes(id, 'summary', true), key: 'ov:chip:sum' });
                        // Remove key (a key is the user's own: the car forgets it), pressed twice
                        pill(translate(keyArmed ? 'Press again to remove' : 'Remove key'), { tap: () => {
                            const armed = !!keyArmed;
                            clearTimeout(keyArmed);
                            if (armed) { keyArmed = null; model.removeGeminiKey(); return; }
                            const t = keyArmed = setTimeout(() => { if (keyArmed === t) { keyArmed = null; dirty = true; } }, 5000);
                        }, key: 'ov:pkey' });
                    }
                }
            } else if (!cm || cm.loading) say('Loading comments...');
            else if (cm.error) say('The comments could not be loaded - tap to try again');
            else if (!cm.items.length) say('No comments');
            else cm.items.forEach((x, n) => {   // a card each; a tap on one with replies opens them under it (again: closes them)
                const rs = model.replies, open = !!x.i && !!rs && rs.id === id && rs.c === x.i;
                if (open) anchor = out.length;   // (opened: it goes to the top, its replies under it in view)
                const g = card(x, 'ov:cm:' + n, 0, x.i && x.r && x.r !== '0' ? () => model.openReplies(x.i) : null);
                if (!open) return;
                if (rs.loading || rs.error) {   // in its card: a tap there asks again (none: closes)
                    out.pop();
                    para(translate(rs.loading ? 'Loading replies...' : rs.error === 'none' ? 'No replies' : 'The replies could not be loaded - tap to try again'), 22, C.dim, { ind: 56, g });
                    out.push({ t: '', h: 10, g }); gap(12);
                }
                else rs.items.forEach((y, k) => card(y, 'ov:rp:' + n + ':' + k, 40, () => model.openReplies(x.i)));
            });
            // a comment (or a reply, ind px in): the author's picture or initial, name and when, the text, likes (replies)
            function card(x, key, ind, tap) {
                const g = { card: true, key, ind, tap }, IN = 16 + ind, name = x.a.replace(/^@/, '');
                let hue = 0;
                for (const ch of name) hue = (hue * 31 + ch.charCodeAt(0)) >>> 0;
                const ini = (Array.from(name).find((ch) => /[0-9]/.test(ch) || ch.toLowerCase() !== ch.toUpperCase()) || name.charAt(0) || '?').toUpperCase();   // (Node 8: no \p{L})
                out.push({ t: '', h: 12, g });
                out.push({ t: fit(cv, x.a + (x.w ? '  ·  ' + x.w : ''), 20, maxW - IN - 64, LIT), size: 20, c: C.dim, b: true, ind: IN + 46, h: 40, g, av: ini, avc: HUES[hue % HUES.length], avx: IN + 18, avp: x.p || '' });
                const ls = [];
                x.t.split('\n').forEach((p) => { if (p.trim()) paragraph(cv, p, 22, maxW - IN - 16).forEach((t) => ls.push(t)); });
                ls.slice(0, 8).forEach((t, i) => out.push({ t: fit(cv, i === 7 && ls.length > 8 ? t + ' …' : t, 22, maxW - IN - 16, LIT), size: 22, c: '#ffffff', ind: IN, h: 31, g }));
                const likes = x.l && x.l !== '0' ? message('{count} likes', { count: x.l }) : '', reps = !ind && x.r && x.r !== '0' ? message('{count} replies', { count: x.r }) : '';
                if (likes || reps) out.push({ t: likes, rep: reps, size: 20, c: C.dim, ind: IN, h: 36, g });
                out.push({ t: '', h: 10, g }); gap(12);
                return g;
            }
            paneMemo = { k: key, lines: out, anchor };
            return out;
        }
        // the HMI's home and back arrow column: its taps stay the HMI's, but no black hole over the video;
        // the same two icons where the HMI has them (screen px), on the scrim
        function hmiIcons(cv) {
            cv.xf(1, 0, 0);
            cv.circle(44, 42, 30, '#00000099');
            RAIL.find((r) => r[0] === 'seriale')[2](cv, 44, 44, '#ffffff', '#1a1a1a');   // the TV set
            cv.circle(52, 398, 30, '#00000099');
            cv.polyline([[60, 384], [46, 398], [60, 412]], 5, '#ffffff');
            cv.xf();
        }
        // the controller (in use) on a key this frame lacks - the page changed under it (a tile played, a question page
        // came up, the player went to podcast mode): onto the page's own place. Never onto I agree or Send: a push there acts
        const SAFE = { risk: 'risk:cancel', logs: 'logs:cancel', clock: 'clock:ok', player: 'ov:play' };
        // A question page just come up takes it onto its safe answer, even from the rail
        let focusMode = null;
        function keepFocus(cv) {
            const fresh = mode !== focusMode;
            focusMode = mode;
            if (!focusKey || !cv.own || !ctx.focus) return;
            const ks = cv.targets.map((x) => x.key), ask = fresh && /^(risk|logs|clock)$/.test(mode) && ks.indexOf(SAFE[mode]) >= 0;
            if (!ks.length || (ks.indexOf(focusKey) >= 0 && !ask)) return;
            const k = [/^ov:(chip|seek|vid|t|cm|rp|sort):|^ov:pkey$/.test(focusKey) && 'ov:pane', SAFE[mode], backKey[mode]].find((x) => x && ks.indexOf(x) >= 0)
                || ks.find((x) => !/^rail:|:[<>]$|^risk:ok$|^logs:send$/.test(x)) || (ks.indexOf('rail:' + railSel()) >= 0 ? 'rail:' + railSel() : ks[0]);
            focusKey = k;
            setImmediate(() => ctx.focus(k));
        }
        let last = null, lastRev = -1, lastT = 0, upNext = null;
        function render() {
            const now = Date.now();
            upNext = autoNext();
            // the wrong-clock warning, the first time a page (not the player or the logs) is drawn this app session
            if (model.clock && !clockSeen && mode !== 'clock' && mode !== 'player' && mode !== 'logs' && mode !== 'risk') { clockFrom = mode; show('clock'); }
            else if (mode === 'clock' && !model.clock) goBack(clockFrom);   // set right meanwhile
            else if (newsDue && mode !== 'clock' && mode !== 'player' && mode !== 'logs' && mode !== 'risk') { newsFrom = mode; show('news'); }
            // redraw on a change (and 4 times a second); unchanged, the same frame again keeps the layer alive (>= 1 message/s)
            if (!last || dirty || model.rev !== lastRev || now - lastT > 250) {
                dirty = false; lastRev = model.rev; lastT = now;
                const cv = ctx.canvas(W, H).clear(C.bg);
                frameNo++;
                inset(cv);
                if (mode === 'player' && cv.own && cv.place && cv.place.full) drawFull(cv);
                else {
                    if (browsing()) drawRail(cv);
                    if (mode === 'player') drawPlayer(cv); else if (mode === 'channel') drawChannel(cv); else if (mode === 'results') drawResults(cv);
                    else if (mode === 'pl') drawPlaylists(cv); else if (mode === 'list') drawPlaylist(cv); else if (mode === 'logs') drawLogs(cv); else if (mode === 'clock') drawClock(cv); else if (mode === 'risk') drawRisk(cv); else if (mode === 'news') drawNews(cv); else if (PAGES[mode]) PAGES[mode](cv); else PAGES.tv(cv);
                    if (browsing() && note && now < note.until) {
                        const nt = note.text, nw = cv.textWidth(nt, 26, LIT) + 60, ny = H + (cv.own ? cv.extra : 0) - 96;
                        cv.roundRect(MID - nw / 2, ny, nw, 64, 32, '#4a3a10');
                        cv.text(nt, MID, ny + 42, 26, '#ffd27a', { literal: true, align: 'center' });
                    }
                    // where the kit runs the screen the rail has the pages: the header shows just the name
                    if (cv.own) G.frame(cv, ctx.theme(), [], -1); else G.frame(cv, ctx.theme(), TABS.map((m) => NAMES[m]), TABS.indexOf(mode));
                }
                drawVolume(cv);
                last = cv;
                keepFocus(cv);
            }
            return ui.image('VIEW_GFX', last);
        }
        viewLoop = ctx.loop('VIEW', 10, render);
        // the Language setting changed (or, on Auto, the car's language): the new catalog, hello again with its lang and
        // region (feeds, search and related come in it), the page shown asks again, every text drawn or sent again
        function relang() {
            const lang = pickLanguage();
            if (!setLanguage(lang)) return;
            const hi = hello();
            if (JSON.stringify(hi) === helloSent) return;   // same text and same YouTube language and country
            helloSent = JSON.stringify(hi);
            log.info('language ' + lang + ', YouTube ' + hi.lang + (hi.region ? '-' + hi.region : ''));
            model.relang(hi);
            OFF = whole('The CarTV service (av-cartv-d) is not running');
            OFF2 = whole('Install the CarTV service (av-cartv-d) from the MGU Store');
            OFFLINE = translate('The video service is not reachable - check the car\'s internet connection');
            suggestions = SUGGEST.map(translate);
            showSlots();
            lastPlay = lastList = lastAcct = null;
            labels(); info(); openFeed();
            dirty = true;
        }
        if (settings.onChange) settings.onChange((key) => {
            if (key === 'language') relang();
            if (key !== 'video_driving') return;
            if (settings.get('video_driving') !== true) { riskAgreed = false; if (mode === 'risk' && riskAsk) { riskAsk = false; goBack(riskFrom); } }
            else if (!riskAgreed && mode !== 'risk') { riskFrom = mode; show('risk'); }
        });
        if (ctx.hmiLanguage) ctx.hmiLanguage(() => relang());   // the country follows the car in every mode
        log.info('cartv app started');
    },
});
