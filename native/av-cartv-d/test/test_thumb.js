'use strict';
// node test/test_thumb.js: decodes JPEGs made by ffmpeg (baseline, resampled, progressive via jpegtran),
// then one real thumbnail when online.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { thumbRgba, decodePng, apWhere } = require('../thumb.js');

const bin = (n) => ['/opt/homebrew/bin/' + n, '/usr/local/bin/' + n].find((p) => fs.existsSync(p)) || n;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumb-'));
// left half red, right half blue
function jpeg(w, h, name) {
    const f = path.join(tmp, name);
    execFileSync(bin('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', `color=c=red:s=${w / 2}x${h}`, '-f', 'lavfi', '-i', `color=c=blue:s=${w / 2}x${h}`,
        '-filter_complex', 'hstack', '-frames:v', '1', '-q:v', '3', '-huffman', 'optimal', '-y', f]);
    return f;
}
function px(b, x, y) { const i = (y * 320 + x) * 4; return [b[i], b[i + 1], b[i + 2], b[i + 3]]; }
function near(got, want, what) {
    want.forEach((v, i) => assert(Math.abs(got[i] - v) <= 40, `${what}: ${got} not near ${want}`));
}
function check(file, what) {
    const b = thumbRgba(fs.readFileSync(file));
    assert.strictEqual(b.length, 230400, what + ' length');
    near(px(b, 40, 90), [255, 0, 0, 255], what + ' left');
    near(px(b, 280, 90), [0, 0, 255, 255], what + ' right');
    near(px(b, 0, 0), [255, 0, 0, 255], what + ' corner');
    near(px(b, 319, 179), [0, 0, 255, 255], what + ' far corner');
    for (let i = 3; i < b.length; i += 4) assert.strictEqual(b[i], 255, what + ' alpha');
    console.log('ok', what);
}

check(jpeg(320, 180, 'a.jpg'), 'baseline 320x180');
check(jpeg(480, 360, 'b.jpg'), 'baseline 480x360 resampled');
const jt = bin('jpegtran');
if (fs.existsSync(jt)) {
    const p = path.join(tmp, 'p.jpg');
    execFileSync(jt, ['-progressive', '-outfile', p, jpeg(480, 360, 'c.jpg')]);
    assert(fs.readFileSync(p).includes(Buffer.from([0xff, 0xc2])), 'jpegtran made no SOF2');
    check(p, 'progressive 480x360');
} else console.log('skip progressive (no jpegtran)');
assert.throws(() => thumbRgba(Buffer.from('<html>not a jpeg</html>')));

// PNG (AntenaPlay's posters): ffmpeg's -pred mixed uses every row filter; the pixels must match its raw RGB(A) exactly
for (const [fmt, ch] of [['rgb24', 3], ['rgba', 4], ['gray', 1], ['ya8', 2], ['pal8', 0]]) {
    const src = ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=96x60', '-frames:v', '1', '-vf', 'format=' + fmt];
    const f = path.join(tmp, 'p-' + fmt + '.png');
    execFileSync(bin('ffmpeg'), src.concat(fmt === 'pal8' ? [] : ['-pred', 'mixed'], ['-y', f]));
    const img = decodePng(fs.readFileSync(f));
    assert.deepStrictEqual([img.width, img.height], [96, 60], fmt + ' size');
    const raw = execFileSync(bin('ffmpeg'), ['-v', 'error', '-i', f, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { maxBuffer: 1 << 22 });
    let bad = 0;
    for (let i = 0; i < 96 * 60; i++) {
        const a = raw[i * 4 + 3];
        for (let c = 0; c < 3; c++) if (Math.abs(img.data[i * 4 + c] - raw[i * 4 + c] * a / 255) > 1) bad++;
    }
    assert.strictEqual(bad, 0, fmt + ': ' + bad + ' channel values differ');
    console.log('ok png', fmt);
}
// a portrait poster keeps its shape: dark bands left and right, the picture in the middle
{
    const f = path.join(tmp, 'poster.png');
    execFileSync(bin('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=90x160', '-frames:v', '1', '-y', f]);
    const b = thumbRgba(fs.readFileSync(f), 320, 180, true);
    assert.deepStrictEqual(px(b, 5, 90), [16, 16, 16, 255], 'poster band');
    near(px(b, 160, 90), [255, 0, 0, 255], 'poster middle');
    near(px(b, 160, 1), [255, 0, 0, 255], 'poster top');
    console.log('ok poster fit');
}
assert.deepStrictEqual(apWhere('https://assets.antenaplay.ro/2026/12/06/a.jpg'), ['assets.antenaplay.ro', '/2026/12/06/a.jpg']);
assert.deepStrictEqual(apWhere('https://ivm.antenaplay.ro/thumbs/antena1/x_3O.jpg'), ['ivm.antenaplay.ro', '/thumbs/antena1/x_3O.jpg']);
['https://evil.com/a.jpg', 'http://assets.antenaplay.ro/a.jpg', 'https://assets.antenaplay.ro/../a.jpg', 'https://assets.antenaplay.ro.evil.com/a.jpg',
    'https://assets.antenaplay.ro/a.jpg?x=1', 'https://assets.antenaplay.ro/a.gif', 'https://assets.antenaplay.ro//a.jpg']
    .forEach((u) => assert.strictEqual(apWhere(u), null, u));
const JFP = '/Items/' + 'b'.repeat(32) + '/Images/Primary?maxWidth=480&quality=85&format=Jpg';
assert.deepStrictEqual(apWhere('http://192.168.1.5:8096' + JFP), ['192.168.1.5', JFP, 8096, true], 'Jellyfin on http with a port (0.3.3)');
assert.deepStrictEqual(apWhere('https://jf.example' + JFP), ['jf.example', JFP, 0, false], 'https, no port');
['http://jf.example:99999' + JFP, 'ftp://jf.example' + JFP].forEach((u) => assert.strictEqual(apWhere(u), null, u));
console.log('ok apWhere');

const cli = (args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'thumb.js')].concat(args), { env: {}, cwd: '/', maxBuffer: 1 << 22 });
let r = cli(['bad']);
assert.strictEqual(r.status, 1); assert.strictEqual(r.stdout.length, 0); assert.match(r.stderr.toString(), /^thumb: bad id\n$/);
console.log('ok bad id');

require('dns').lookup('i.ytimg.com', (e) => {
    if (e) { console.log('skip online (offline)'); return done(); }
    r = cli(['dQw4w9WgXcQ', '--lease', path.join(tmp, 'none.json')]);
    assert.strictEqual(r.status, 0, r.stderr.toString());
    assert.strictEqual(r.stdout.length, 230400);
    console.log('ok online dQw4w9WgXcQ');
    r = cli(['AAAAAAAAAAA']); // no such video: 404 placeholder
    assert.strictEqual(r.status, 1); assert.strictEqual(r.stdout.length, 0); assert.match(r.stderr.toString(), /^thumb: http 404\n$/);
    console.log('ok online 404');
    done();
});
function done() { fs.rmSync(tmp, { recursive: true, force: true }); console.log('test_thumb: all ok'); }
