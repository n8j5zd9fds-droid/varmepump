// Bygger app/app.js (utan kommentarer och onödiga blanksteg) och app/app.json från src/app.js.
// Kör: npm install (en gång), sedan node tools/bygg.js
// Laddaren hämtar alltid app/app.js, så det är den bantade filen som ligger där. Namn ändras inte, så fel går att läsa.
const fs = require('fs'), crypto = require('crypto'), path = require('path'), { minify } = require('terser');
const root = path.join(__dirname, '..'), END = '// ==== SLUT PÅ APPEN ====';
const src = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8'), VER = /const\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/;
const m = VER.exec(src);
if (!m) throw new Error('APP_VERSION saknas');
if (!src.trimEnd().endsWith(END)) throw new Error('Slutmarkering saknas');
const js = async function (code) { return (await minify(code, { compress: false, mangle: false, format: { comments: false, ascii_only: false } })).code; };
(async function () {
  // Sidan ligger i String.raw`…`: skriptet och stilmallen bantas för sig.
  const a = src.indexOf('const HTML_ = String.raw`') + 'const HTML_ = String.raw`'.length, b = src.indexOf('`', a); let html = src.slice(a, b);
  if (html.includes('${')) throw new Error('${ i sidan');
  const parts = html.split(/(<script>[\s\S]*?<\/script>|<style>[\s\S]*?<\/style>)/);
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith('<script>')) parts[i] = '<script>\n' + (await js(parts[i].slice(8, -9).replace('/*BOOT*/', 'PLATS_BOOT_();'))).replace(/PLATS_BOOT_\(\);?/, '\n/*BOOT*/\n') + '\n</script>'   // appen fyller i startvärden vid /*BOOT*/;
    else if (parts[i].startsWith('<style>')) parts[i] = parts[i].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\n+/g, '\n');
    else parts[i] = parts[i].replace(/\n\s*/g, '\n');
  }
  html = parts.join(''); if (html.split('/*BOOT*/').length !== 2) throw new Error('Platsen för startvärden försvann ur sidan'); if (/`|\$\{/.test(html)) throw new Error('Bantningen skapade ` eller ${ i sidan');
  const out = (await js(src.slice(0, a) + 'SIDAN' + src.slice(b))).replace('`SIDAN`', function () { return '`' + html + '`'; }) + '\n' + END + '\n';
  if ((VER.exec(out) || [])[1] !== m[1] || !out.includes(html)) throw new Error('Bygget blev fel');
  const buf = Buffer.from(out, 'utf8');
  fs.writeFileSync(path.join(root, 'app', 'app.js'), buf);
  fs.writeFileSync(path.join(root, 'app', 'app.json'), JSON.stringify({ version: m[1], sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length, file: 'app/app.js' }, null, 2) + '\n');
  const kb = function (s) { return Math.round(require('zlib').gzipSync(s).toString('base64').length / 1000) + ' kB'; };
  console.log(m[1], buf.length, 'byte, sparad:', kb(buf), '(källkoden:', kb(src) + ')');
})().catch(function (e) { console.error(e); process.exit(1); });
