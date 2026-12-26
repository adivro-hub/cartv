'use strict';
// node22 thumb.js <id> [--lease <path>]: i.ytimg.com's mqdefault.jpg as 320x180 RGBA (230400 bytes) on stdout.
// node22 thumb.js --avatar <url> [--lease <path>]: a commenter's picture (YouTube's image hosts only) as 64x64 RGBA.
// node22 thumb.js --url <url> [--lease <path>]: an AntenaPlay picture (assets/ivm.antenaplay.ro, JPEG or PNG) as
// 320x180 RGBA, its shape kept (a portrait poster centred on a dark band).
// Runs as the fetch uid (env: only the Store's proxy, RT_PROXY; cwd /); the car has no image library, so the JPEG is decoded here.
const https = require('https');
const proxy = require('./proxy.js');
const decode = require('./vendor/jpeg-js/decoder.js');

const W = 320, H = 180, MAX = 4 * 1024 * 1024, TIMEOUT_MS = 8000, AV = 64;
// as ytd.js's AVATAR_RE: https, yt3/yt4.ggpht.com or .googleusercontent.com, a plain path
const AVATAR_RE = /^https:\/\/(yt[34]\.(?:ggpht|googleusercontent)\.com)(\/[\w\-/.=~]{1,300})$/;
// as ytd.js's AP_IMG_RE: https, AntenaPlay's two image hosts, a plain path to a .jpg/.jpeg/.png
const AP_IMG_RE = /^https:\/\/((?:assets|ivm)\.antenaplay\.ro)(\/[\w\-/.]{1,300}\.(?:jpe?g|png))$/i;
// as ytd.js's JF_IMG_RE: a poster of the user's Jellyfin server (any https host, this path only; no token needed)
// Service 0.3.3: http and a port too, as apjf.py's SERVER_RE (http://192.168.1.5:8096: a user's server had no pictures)
const JF_IMG_RE = /^(https?):\/\/([A-Za-z0-9.-]{1,200})(?::(\d{1,5}))?(\/Items\/[0-9a-f]{32}\/Images\/Primary\?maxWidth=\d{2,4}&quality=85&format=Jpg)$/;

// as ytd.js's uplinkLookup (Node 8 there); Node 22's autoSelectFamily asks with {all: true}
function uplinkLookup(leaseFile) {
    let servers = [];
    try { servers = (JSON.parse(require('fs').readFileSync(leaseFile || '/run/mgu-uplink/lease.json', 'utf8')).dns || []).filter((x) => typeof x === 'string'); } catch (e) { /* no lease: system resolver */ }
    if (!servers.length) return undefined;
    const r = new (require('dns').Resolver)();
    r.setServers(servers);
    return function (host, opts, cb) {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        r.resolve4(host, (e, a) => (e ? cb(e) : opts.all ? cb(null, a.map((address) => ({ address, family: 4 }))) : cb(null, a[0], 4)));
    };
}

// via (proxy.js fromEnv's): the TLS through its tunnel, the name looked up there
function fetchJpeg(host, where, lookup, via, port, plain) {
    const P = port || (plain ? 80 : 443), lib = plain ? require('http') : https;
    return new Promise((resolve, reject) => {
        if (!via) return ask(null);
        return proxy.connect(via, host, P, { timeoutMs: TIMEOUT_MS, lookup }, (e, sock) => (e ? reject(e)
            : ask(plain ? () => sock : () => require('tls').connect({ socket: sock, servername: host }))));
        function ask(cc) {
            const o = { host, port: P, path: where, lookup, headers: { 'user-agent': 'Mozilla/5.0' } };
            if (cc) Object.assign(o, { defaultPort: P, createConnection: cc });
            const req = lib.request(o, (res) => {
                // 404 is YouTube's placeholder for private/removed videos; redirects are not followed
                if (res.statusCode !== 200) { res.resume(); return reject(new Error('http ' + res.statusCode)); }
                const parts = [];
                let n = 0;
                res.on('data', (d) => { n += d.length; if (n > MAX) req.destroy(new Error('body over 4 MB')); else parts.push(d); });
                res.on('end', () => resolve(Buffer.concat(parts)));
                res.on('error', reject);
            });
            req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('timeout')));
            setTimeout(() => req.destroy(new Error('timeout')), TIMEOUT_MS).unref();
            req.on('error', reject);
            req.end();
        }
    });
}

// PNG (non-interlaced, 8 bits: grey, RGB, palette, grey+alpha, RGBA) -> {width, height, data RGBA}; alpha over black
function decodePng(b) {
    const zlib = require('zlib');
    if (b.length < 33 || b.readUInt32BE(0) !== 0x89504e47) throw new Error('not a png');
    let i = 8, w = 0, h = 0, depth = 0, type = 0, lace = 0, pal = null;
    const idat = [];
    while (i + 8 <= b.length) {
        const n = b.readUInt32BE(i), t = b.toString('latin1', i + 4, i + 8), d = b.subarray(i + 8, i + 8 + n);
        if (t === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; type = d[9]; lace = d[12]; }
        else if (t === 'PLTE') pal = d;
        else if (t === 'IDAT') idat.push(d);
        else if (t === 'IEND') break;
        i += 12 + n;
    }
    const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
    if (!w || !h || w * h > 4e6 || depth !== 8 || !ch || lace || (type === 3 && !pal)) throw new Error('png: unsupported (' + w + 'x' + h + ', ' + depth + ' bit, type ' + type + (lace ? ', interlaced' : '') + ')');
    const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (w * ch + 1) * h });
    const stride = w * ch, px = Buffer.alloc(stride * h), data = Buffer.alloc(w * h * 4);
    if (raw.length < (stride + 1) * h) throw new Error('png: short data');
    for (let y = 0; y < h; y++) {
        const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, row = y * stride, up = row - stride;
        for (let x = 0; x < stride; x++) {
            const a = x >= ch ? px[row + x - ch] : 0, u = y ? px[up + x] : 0, c = x >= ch && y ? px[up + x - ch] : 0;
            let v = raw[src + x];
            if (f === 1) v += a;
            else if (f === 2) v += u;
            else if (f === 3) v += (a + u) >> 1;
            else if (f === 4) { const p = a + u - c, pa = Math.abs(p - a), pb = Math.abs(p - u), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? u : c; }
            else if (f !== 0) throw new Error('png: bad filter ' + f);
            px[row + x] = v & 255;
        }
    }
    for (let k = 0; k < w * h; k++) {
        const s = k * ch, d = k * 4;
        let r, g, bl, al = 255;
        if (type === 0) r = g = bl = px[s];
        else if (type === 4) { r = g = bl = px[s]; al = px[s + 1]; }
        else if (type === 3) { const q = px[s] * 3; r = pal[q] || 0; g = pal[q + 1] || 0; bl = pal[q + 2] || 0; }
        else { r = px[s]; g = px[s + 1]; bl = px[s + 2]; if (type === 6) al = px[s + 3]; }
        data[d] = r * al / 255; data[d + 1] = g * al / 255; data[d + 2] = bl * al / 255; data[d + 3] = 255;
    }
    return { width: w, height: h, data };
}

function decodeImage(b) {
    if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return decodePng(b);
    return decode(b, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 4, maxMemoryUsageInMB: 64 });
}

// fit: false = stretched to w x h (YouTube's 16:9 thumbs, avatars); true = its shape kept, centred on BG
const BG = 16;
function thumbRgba(jpeg, w, h, fit) {
    w = w || W; h = h || H;
    const img = decodeImage(jpeg);
    const out = Buffer.alloc(w * h * 4);
    let dw = w, dh = h;
    if (fit) {
        const k = Math.min(w / img.width, h / img.height);
        dw = Math.max(1, Math.min(w, Math.round(img.width * k)));
        dh = Math.max(1, Math.min(h, Math.round(img.height * k)));
    }
    const ox = (w - dw) >> 1, oy = (h - dh) >> 1;
    for (let y = 0; y < h; y++) {
        const iy = y - oy, sy = Math.floor((iy + 0.5) * img.height / dh);
        for (let x = 0; x < w; x++) {
            const d = (y * w + x) * 4, ix = x - ox;
            if (iy < 0 || iy >= dh || ix < 0 || ix >= dw) { out[d] = out[d + 1] = out[d + 2] = BG; out[d + 3] = 255; continue; }
            const s = (sy * img.width + Math.floor((ix + 0.5) * img.width / dw)) * 4;
            out[d] = img.data[s]; out[d + 1] = img.data[s + 1]; out[d + 2] = img.data[s + 2]; out[d + 3] = 255;
        }
    }
    return out;
}

// an AntenaPlay picture URL -> [host, path], or null when not one of its image hosts
// (a Jellyfin one: [host, path, port, plain]; its port 1..65535)
function apWhere(u) {
    const m = AP_IMG_RE.exec(String(u || ''));
    if (m) return m[2].indexOf('..') < 0 && m[2].indexOf('//') < 0 ? [m[1].toLowerCase(), m[2]] : null;
    const j = JF_IMG_RE.exec(String(u || ''));
    if (!j) return null;
    const port = j[3] ? Number(j[3]) : 0;
    if (j[3] && !(port > 0 && port < 65536)) return null;
    return [j[2].toLowerCase(), j[4], port, j[1] === 'http'];
}

// an avatar URL -> [host, path at 64 px] (its size suffix, "=s88-c-k-...", replaced), or null when not YouTube's
function avatarWhere(u) {
    const m = AVATAR_RE.exec(String(u || ''));
    return m ? [m[1], m[2].replace(/=[swh]\d+[^/]*$/, '') + '=s' + AV + '-c-k-c0x00ffffff-no-rj'] : null;
}

module.exports = { thumbRgba, uplinkLookup, avatarWhere, apWhere, decodePng };

if (require.main === module) {
    const fail = (m) => { process.stderr.write('thumb: ' + m + '\n'); process.exit(1); };
    const a = process.argv.slice(2);
    const av = a[0] === '--avatar', ap = a[0] === '--url', id = av || ap ? null : a[0];
    const where = av ? avatarWhere(a[1]) : ap ? apWhere(a[1]) : ['i.ytimg.com', '/vi/' + id + '/mqdefault.jpg'];
    const li = a.indexOf('--lease');
    if (av || ap ? !where : !/^[A-Za-z0-9_-]{11}$/.test(id || '')) fail(av ? 'bad avatar' : ap ? 'bad url' : 'bad id');
    if (li > 0 && !a[li + 1]) fail('--lease needs a path');
    fetchJpeg(where[0], where[1], uplinkLookup(li > 0 ? a[li + 1] : undefined), proxy.fromEnv(), where[2], where[3])
        .then((jpeg) => { const b = av ? thumbRgba(jpeg, AV, AV) : thumbRgba(jpeg, W, H, ap); process.stdout.write(b, () => process.exit(0)); })
        .catch((e) => fail(e.message));
}
