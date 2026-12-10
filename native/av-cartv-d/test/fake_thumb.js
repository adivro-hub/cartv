#!/usr/bin/env node
'use strict';
// stands in for thumb.js in test_ytd.js: argv = [log, id] or [log, '--url', <picture URL>] (the id: its file name).
// Ids starting Z fail, H hang, S give a short answer.
const fs = require('fs');
const log = process.argv[2], url = process.argv[3] === '--url' ? process.argv[4] : null;
const id = url ? require('path').basename(url).replace(/\.[a-z]+$/, '') : process.argv[3];
fs.appendFileSync(log, JSON.stringify({ id: id, url: url, env: Object.keys(process.env), cwd: process.cwd() }) + '\n');
if (id[0] === 'Z') { process.stderr.write('no thumbnail\n'); process.exit(1); }
if (id[0] === 'H') setInterval(() => {}, 1000);
else process.stdout.write(Buffer.alloc(id[0] === 'S' ? 1000 : 230400, 9));
