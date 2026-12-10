'use strict';
// apfetch.py's catalog / session / login as test_apdaemon.js needs them: argv logged (one JSON line per call) to <log>.
// node fake_apfetch.js <log> <cmd> [options] -- <positionals>
const fs = require('fs');
const a = process.argv.slice(2), log = a.shift();
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
const dd = a.indexOf('--'), pos = dd >= 0 ? a.slice(dd + 1) : [];
const cmd = a[0], cookies = opt('--cookies');
fs.appendFileSync(log, JSON.stringify(a) + '\n');
const card = (kind, id, url, img) => ({ kind: kind, id: id, title: 'T ' + id, url: url, img: img, date: null });
const IMG = 'https://assets.antenaplay.ro/2026/12/06/';

if (cmd === 'catalog' && pos[0] === 'explore') {
    emit({ ev: 'catalog', kind: 'explore', arg: pos[1], data: [
        { section: 'Noi', items: [card('show', '2419', '/insula-iubirii', IMG + 'a.jpg'), card('episode', 'Veaw6dSWygk', '/conclave', IMG + 'b.png'),
            card('show', '77', 'https://evil.com/x', IMG + 'c.jpg'), card('episode', 'short', '/x', IMG + 'd.jpg'),
            card('show', '78', '/fara-poza', 'https://evil.com/e.jpg')] },
        { section: 'Gol', items: [card('show', '9', null, null)] }] });
} else if (cmd === 'catalog' && pos[0] === 'show') {
    emit({ ev: 'catalog', kind: 'show', arg: pos[1], data: { id: '2419', title: 'Insula Iubirii', url: pos[1], pages: 2,
        episodes: [card('episode', 'AAAAAAAAAA1', '/insula-iubirii/e1', IMG + 'e1.jpg'), card('episode', 'AAAAAAAAAA2', '/s10-e2-insula-iubirii/AAAAAAAAAA2', IMG + 'e2.jpg')] } });
} else if (cmd === 'catalog' && pos[0] === 'search') {
    if (pos[1] === 'offline') { emit({ ev: 'error', msg: 'catalog offline: [Errno 101] Network is unreachable' }); process.exit(1); }
    emit({ ev: 'catalog', kind: 'search', arg: pos[1], data: { shows: [card('show', '5', '/conclave', IMG + 's.jpg')], episodes: [card('episode', 'Veaw6dSWygk', '/conclave', IMG + 'b.png')] } });
} else if (cmd === 'session') {
    emit({ ev: 'session', signed_in: fs.existsSync(cookies) && fs.readFileSync(cookies, 'utf8') === 'ok' });
} else if (cmd === 'login') {
    let buf = '';
    process.stdin.on('data', (d) => { buf += d; });
    process.stdin.on('end', () => {
        const c = JSON.parse(buf);
        fs.appendFileSync(log, JSON.stringify({ stdin_email: c.email, stdin_has_password: !!c.password }) + '\n');
        if (c.password !== 'right') { emit({ ev: 'error', msg: 'login: wrong email or password, or the site asks for a check this cannot do' }); process.exit(1); }
        fs.writeFileSync(cookies, 'ok');
        emit({ ev: 'login', ok: true });
    });
} else {
    emit({ ev: 'error', msg: 'fake: unknown ' + cmd });
    process.exit(1);
}
