// Skapar app/app.json (version, sha256, storlek) från app/app.js. Kör: node tools/bygg.js
const fs = require('fs'), crypto = require('crypto'), path = require('path');
const file = path.join(__dirname, '..', 'app', 'app.js');
const buf = fs.readFileSync(file);
const src = buf.toString('utf8');
const m = /const\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(src);
if (!m) throw new Error('APP_VERSION saknas');
if (!src.trimEnd().endsWith('// ==== SLUT PÅ APPEN ====')) throw new Error('Slutmarkering saknas');
const meta = { version: m[1], sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length, file: 'app/app.js' };
fs.writeFileSync(path.join(__dirname, '..', 'app', 'app.json'), JSON.stringify(meta, null, 2) + '\n');
console.log(meta);
