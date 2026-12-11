/**
 * Värmepumpen – LADDARE
 *
 * Klistra in den här filen i Kod.gs en gång. Den ändras inte vid uppdateringar.
 *
 * Själva appen (app/app.js i GitHub-repot) hämtas bara när en administratör trycker
 * på Uppdatera (eller när setup körs och ingen app finns). Den kontrolleras (hashsumma,
 * storlek, versionsrad, slutmarkering, att den går att starta), komprimeras och sparas
 * i Script Properties. Appen körs alltid från den sparade kopian, aldrig direkt från GitHub.
 * Förra versionen sparas också och kan återställas.
 *
 * Funktionerna här under (doGet, api, tick, dailyCleanup, setup) är tunna skal som laddar
 * den sparade appen och anropar dess funktioner. Allt annat slutar med "_" och kan inte
 * anropas från webbläsaren.
 */
// const APP_VERSION = '2.0.0';  ← läses bara av äldre appversioner som letar efter uppdateringar.

const LOADER_VERSION = '1';
const LOADER_REPO_ = 'n8j5zd9fds-droid/varmepump';   // förval om appen inte har ett eget repo inställt
const LOADER_BRANCH_ = 'main';
const LOADER_APP_PATH_ = 'app/app.js';
const LOADER_META_PATH_ = 'app/app.json';
const LOADER_END_ = '// ==== SLUT PÅ APPEN ====';
const LOADER_CHUNK_ = 8000;              // tecken per egenskap (gränsen är 9 kB)
const LOADER_MAX_TOTAL_ = 400 * 1024;    // gräns för allt i Script Properties (Googles gräns är 500 kB)

/* ---------------- Skal som Google anropar ---------------- */

function doGet(e) {
  let app = null, err = null;
  try { app = loaderApp_(); } catch (x) { err = x; }
  if (app) {
    try { return app.doGet(e); } catch (x) { err = x; }
  }
  return loaderPage_(e, err);
}

function api(token, action, payload) {
  if (typeof action === 'string' && action.indexOf('loader.') === 0) return loaderApi_(token, action, payload);
  let app;
  try { app = loaderApp_(); }
  catch (e) { return { ok: false, error: 'Appen kunde inte starta: ' + loaderMsg_(e) + ' Ladda om sidan.' }; }
  return app.api(token, action, payload);
}

function tick() {
  try { loaderApp_().tick(); }
  catch (e) { loaderNote_('tick: ' + loaderMsg_(e)); throw e; }
}

function dailyCleanup() {
  try { loaderApp_().dailyCleanup(); }
  catch (e) { loaderNote_('dailyCleanup: ' + loaderMsg_(e)); throw e; }
}

/**
 * Körs från redigeraren. Finns ingen app hämtas den från GitHub. Går den sparade appen inte
 * att starta byts den mot förra versionen (eller hämtas på nytt). Sedan körs appens setup.
 */
function setup() {
  const p = loaderProps_();
  const cur = loaderMeta_('app_cur');
  if (!cur) {
    const r = loaderInstall_('setup');
    console.log('Appen hämtades från GitHub och sparades: version ' + r.to + '.');
  } else {
    try { loaderApp_(); }
    catch (e) {
      console.log('Den sparade appen (' + cur.v + ') gick inte att starta: ' + loaderMsg_(e));
      let fixed = false;
      if (loaderMeta_('app_prev')) {
        try { loaderSwap_(); LOADER_APP_ = null; loaderApp_(); fixed = true; console.log('Bytte till förra versionen.'); }
        catch (e2) { loaderSwap_(); LOADER_APP_ = null; }
      }
      if (!fixed) { const r = loaderInstall_('setup'); console.log('Hämtade appen på nytt: version ' + r.to + '.'); }
    }
  }
  p.deleteProperty('loader_err');
  loaderApp_().setup();
  const m = loaderMeta_('app_cur'), prev = loaderMeta_('app_prev');
  console.log('Laddare ' + LOADER_VERSION + ' · app ' + m.v + (prev ? ' · förra versionen ' + prev.v + ' sparad' : '') +
    ' · Script Properties: ' + Math.round(loaderTotalSize_() / 1024) + ' kB av 500 kB.');
}

/* ---------------- Ladda och köra den sparade appen ---------------- */

let LOADER_APP_ = null;

function loaderProps_() { return PropertiesService.getScriptProperties(); }
function loaderMsg_(e) { return String((e && e.message) || e).slice(0, 400); }
function loaderNote_(msg) {
  try { loaderProps_().setProperty('loader_err', JSON.stringify({ m: msg, at: Date.now() })); } catch (e) {}
  console.error(msg);
}
function loaderMeta_(key) {
  const v = loaderProps_().getProperty(key);
  if (!v) return null;
  try { return JSON.parse(v); } catch (e) { return null; }
}
function loaderSha_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}
function loaderBytes_(s) { return Utilities.newBlob(s).getBytes().length; }

/** Det som appen får se av laddaren. */
const LOADER = {
  version: LOADER_VERSION,
  info: function () {
    const c = loaderMeta_('app_cur'), p = loaderMeta_('app_prev');
    const brief = function (m) { return m ? { v: m.v, at: m.at, by: m.by || '' } : null; };
    return { loader: LOADER_VERSION, cur: brief(c), prev: brief(p) };
  },
  /** Hämtar bara den lilla versionsfilen och sparar senaste version i 'latest'. */
  checkLatest: function () {
    const m = loaderFetchMeta_();
    loaderProps_().setProperty('latest', JSON.stringify({ v: m.version, at: Date.now() }));
    return m.version;
  }
};

/** Skapar appen från källkod. Kastar fel om något av skalens funktioner saknas. */
function loaderInstantiate_(src) {
  const f = new Function('LOADER', src + '\n;return { doGet: doGet, api: api, tick: tick, dailyCleanup: dailyCleanup, setup: setup, version: APP_VERSION };');
  const app = f(LOADER);
  ['doGet', 'api', 'tick', 'dailyCleanup', 'setup'].forEach(function (k) {
    if (typeof app[k] !== 'function') throw new Error('Funktionen ' + k + ' saknas i appen');
  });
  return app;
}

function loaderRead_(meta) {
  const p = loaderProps_();
  let b64 = '';
  for (let i = 0; i < meta.n; i++) {
    const part = p.getProperty('app_' + meta.slot + '_' + i);
    if (part == null) throw new Error('Sparad app är ofullständig (bit ' + i + ' saknas)');
    b64 += part;
  }
  const src = Utilities.ungzip(Utilities.newBlob(Utilities.base64Decode(b64), 'application/x-gzip')).getDataAsString('UTF-8');
  if (loaderSha_(src) !== meta.sha) throw new Error('Sparad app har fel hashsumma');
  return src;
}

function loaderApp_() {
  if (LOADER_APP_) return LOADER_APP_;
  const meta = loaderMeta_('app_cur');
  if (!meta) throw new Error('Appen är inte installerad än.');
  LOADER_APP_ = loaderInstantiate_(loaderRead_(meta));
  return LOADER_APP_;
}

/* ---------------- Hämta, kontrollera och spara ---------------- */

function loaderRepo_() {
  let cfg = {};
  try { cfg = JSON.parse(loaderProps_().getProperty('cfg') || '{}') || {}; } catch (e) {}
  const repo = String(cfg.githubRepo || LOADER_REPO_);
  const branch = String(cfg.githubBranch || LOADER_BRANCH_);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Ogiltigt GitHub-repo: ' + repo);
  return { repo: repo, branch: branch };
}

function loaderFetch_(path) {
  const r = loaderRepo_();
  const url = 'https://raw.githubusercontent.com/' + r.repo + '/' + encodeURIComponent(r.branch) + '/' + path + '?t=' + Date.now();
  const tok = loaderProps_().getProperty('GITHUB_TOKEN');
  const opt = { muteHttpExceptions: true, headers: { 'Cache-Control': 'no-cache' } };
  if (tok) opt.headers.Authorization = 'token ' + tok;
  let res;
  try { res = UrlFetchApp.fetch(url, opt); } catch (e) { throw new Error('Kunde inte nå GitHub: ' + loaderMsg_(e)); }
  if (tok && (res.getResponseCode() === 401 || res.getResponseCode() === 403)) {
    delete opt.headers.Authorization;               // felaktig token – publika repon fungerar utan
    res = UrlFetchApp.fetch(url, opt);
  }
  const code = res.getResponseCode();
  if (code === 404) throw new Error('Hittade inte ' + path + ' i ' + r.repo + ' (gren ' + r.branch + ').');
  if (code >= 300) throw new Error('GitHub svarade ' + code + ' för ' + path + '. Försök igen om en stund.');
  return res.getContentText('UTF-8');
}

function loaderFetchMeta_() {
  let m;
  try { m = JSON.parse(loaderFetch_(LOADER_META_PATH_)); } catch (e) {
    if (/GitHub|Hittade/.test(loaderMsg_(e))) throw e;
    throw new Error('Versionsfilen ' + LOADER_META_PATH_ + ' är trasig.');
  }
  if (!m || !/^[\w.-]{1,20}$/.test(String(m.version)) || !/^[0-9a-f]{64}$/.test(String(m.sha256)) || !(m.bytes > 1000)) {
    throw new Error('Versionsfilen ' + LOADER_META_PATH_ + ' saknar version, sha256 eller bytes.');
  }
  return m;
}

/** Storleken på allt i Script Properties (nycklar + värden), ungefär som Google räknar. */
function loaderTotalSize_(all) {
  all = all || loaderProps_().getProperties();
  let n = 0;
  Object.keys(all).forEach(function (k) { n += k.length + String(all[k]).length; });
  return n;
}

/**
 * Hämtar, kontrollerar och sparar en ny version. Den nya versionen skrivs till den lediga
 * platsen (A eller B) och kopplas in först när allt är kontrollerat. Om något går fel
 * fortsätter nuvarande version att köras.
 */
function loaderInstall_(who) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('En annan uppdatering pågår. Försök igen om en minut.');
  try {
    const meta = loaderFetchMeta_();
    const src = loaderFetch_(LOADER_APP_PATH_);

    // 1. Komplett och oförändrad?
    if (loaderBytes_(src) !== meta.bytes) throw new Error('Hämtad kod har fel storlek (' + loaderBytes_(src) + ' byte, väntade ' + meta.bytes + '). GitHub kan vara mitt i en uppdatering – försök igen om några minuter.');
    if (loaderSha_(src) !== meta.sha256) throw new Error('Hämtad kod har fel hashsumma. GitHub kan vara mitt i en uppdatering – försök igen om några minuter.');
    const vm = /const\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(src);
    if (!vm || vm[1] !== meta.version) throw new Error('Versionsraden i koden (' + (vm ? vm[1] : 'saknas') + ') stämmer inte med versionsfilen (' + meta.version + ').');
    if (src.replace(/\s+$/, '').slice(-LOADER_END_.length) !== LOADER_END_) throw new Error('Koden saknar slutmarkering – den är inte komplett.');

    // 2. Går den att starta?
    try { loaderInstantiate_(src); } catch (e) { throw new Error('Den nya versionen går inte att starta: ' + loaderMsg_(e)); }

    // 3. Komprimera och dela upp.
    const b64 = Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(src, 'text/plain')).getBytes());
    const cur = loaderMeta_('app_cur');
    const slot = cur && cur.slot === 'A' ? 'B' : 'A';
    const chunks = {};
    let n = 0;
    for (let i = 0; i < b64.length; i += LOADER_CHUNK_) chunks['app_' + slot + '_' + (n++)] = b64.slice(i, i + LOADER_CHUNK_);

    // 4. Får det plats? Räkna bort det som ligger på den lediga platsen i dag.
    const p = loaderProps_();
    const all = p.getProperties();
    const old = Object.keys(all).filter(function (k) { return k.indexOf('app_' + slot + '_') === 0; });
    let total = loaderTotalSize_(all);
    old.forEach(function (k) { total -= k.length + all[k].length; });
    Object.keys(chunks).forEach(function (k) { total += k.length + chunks[k].length; });
    total += 600; // metadata
    if (total > LOADER_MAX_TOTAL_) throw new Error('Inte plats i Script Properties (' + Math.round(total / 1024) + ' kB skulle behövas, gränsen är ' + Math.round(LOADER_MAX_TOTAL_ / 1024) + ' kB). Inget ändrades.');

    // 5. Skriv till den lediga platsen. Förra versionen låg där och skrivs över.
    const prev = loaderMeta_('app_prev');
    if (prev && prev.slot === slot) p.deleteProperty('app_prev');
    old.forEach(function (k) { if (!(k in chunks)) p.deleteProperty(k); });
    p.setProperties(chunks);

    // 6. Läs tillbaka och kontrollera innan den kopplas in.
    const newMeta = { v: meta.version, slot: slot, n: n, sha: meta.sha256, bytes: meta.bytes, at: Date.now(), by: who || '' };
    if (loaderRead_(newMeta) !== src) throw new Error('Kontrolläsningen misslyckades. Nuvarande version körs vidare.');

    // 7. Koppla in.
    const swap = { app_cur: JSON.stringify(newMeta) };
    if (cur) swap.app_prev = JSON.stringify(cur);
    swap.latest = JSON.stringify({ v: meta.version, at: Date.now() });
    p.setProperties(swap);
    p.deleteProperty('loader_err');
    LOADER_APP_ = null;
    return { from: cur ? cur.v : '', to: meta.version };
  } finally {
    lock.releaseLock();
  }
}

/** Byter plats på nuvarande och förra versionen. */
function loaderSwap_() {
  const cur = loaderMeta_('app_cur'), prev = loaderMeta_('app_prev');
  if (!cur || !prev) throw new Error('Det finns ingen förra version sparad.');
  loaderProps_().setProperties({ app_cur: JSON.stringify(prev), app_prev: JSON.stringify(cur) });
  LOADER_APP_ = null;
  return { from: cur.v, to: prev.v };
}

function loaderRestore_() {
  const prev = loaderMeta_('app_prev');
  if (!prev) throw new Error('Det finns ingen förra version sparad.');
  try { loaderInstantiate_(loaderRead_(prev)); }
  catch (e) { throw new Error('Förra versionen går inte att starta: ' + loaderMsg_(e)); }
  return loaderSwap_();
}

/* ---------------- Laddarens egna åtgärder (kräver administratör) ---------------- */

/** Samma sessionskontroll som appen: sess_ + sha256(token). */
function loaderAdmin_(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const s = loaderMeta_('sess_' + loaderSha_(token).slice(0, 40));
  if (!s || s.exp < Date.now()) return null;
  let users = {};
  try { users = JSON.parse(loaderProps_().getProperty('users') || '{}') || {}; } catch (e) {}
  const u = users[s.u];
  return u && u.a ? { id: s.u, n: u.n } : null;
}

function loaderApi_(token, action, payload) {
  try {
    const p = loaderProps_();
    const noUsers = !p.getProperty('users') || p.getProperty('users') === '{}';
    const first = !loaderMeta_('app_cur') && noUsers;   // ny installation: inget att skydda än
    const admin = loaderAdmin_(token);
    if (!admin && !(first && action === 'loader.update')) {
      return { ok: false, auth: true, error: 'Logga in som administratör.' };
    }
    const who = admin ? admin.n : 'installation';
    if (action === 'loader.info') return { ok: true, data: LOADER.info() };
    if (action === 'loader.check') {
      const v = LOADER.checkLatest();
      const cur = loaderMeta_('app_cur');
      const curV = cur ? cur.v : '';
      return { ok: true, data: { current: curV, remote: v, newer: !curV || loaderCmp_(v, curV) > 0, kb: Math.round(loaderTotalSize_() / 1024) } };
    }
    if (action === 'loader.update') return { ok: true, data: loaderInstall_(who) };
    if (action === 'loader.restore') return { ok: true, data: loaderRestore_() };
    throw new Error('Okänd åtgärd');
  } catch (e) {
    return { ok: false, error: loaderMsg_(e) };
  }
}

function loaderCmp_(a, b) {
  const x = String(a).split('.'), y = String(b).split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (parseInt(x[i], 10) || 0) - (parseInt(y[i], 10) || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/* ---------------- Reservsida när appen saknas eller inte startar ---------------- */

function loaderPage_(e, err) {
  const k = e && e.parameter && /^[0-9a-f]{64}$/.test(String(e.parameter.k || '')) ? String(e.parameter.k) : '';
  const cur = loaderMeta_('app_cur'), prev = loaderMeta_('app_prev');
  const users = loaderProps_().getProperty('users');
  const info = {
    k: k,
    installed: !!cur,
    first: !cur && (!users || users === '{}'),
    cur: cur ? cur.v : '',
    prev: prev ? prev.v : '',
    err: cur && err ? loaderMsg_(err) : '',
    url: ScriptApp.getService().getUrl() || ''
  };
  const html = String.raw`<!doctype html><html lang="sv"><head><meta charset="utf-8">
<style>
:root{color-scheme:light dark}
body{font:17px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;margin:0;background:#f3f5f7;color:#14202b}
@media (prefers-color-scheme:dark){body{background:#0e1419;color:#e8edf1}.card{background:#172028!important}}
main{max-width:520px;margin:0 auto;padding:20px 16px}
.card{background:#fff;border-radius:16px;padding:16px;margin:0 0 14px}
h1{font-size:28px;margin:6px 0 14px}
button{font:inherit;font-weight:650;border:0;border-radius:12px;padding:13px 18px;width:100%;margin-top:10px;background:#0f766e;color:#fff}
button.sec{background:#e6f4f2;color:#0f766e}
button:disabled{opacity:.6}
.err{color:#b91c1c;white-space:pre-wrap;overflow-wrap:anywhere}
.mut{color:#6b7782;font-size:15px}
</style></head><body><main><h1>Värmepumpen</h1><div class="card" id="box"></div></main>
<script>
var I = __INFO__;
var T = I.k || '';
try { if (!T) T = localStorage.getItem('vp_token') || ''; } catch (e) {}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function show() {
  var h = '';
  if (!I.installed) {
    h += '<h2>Hämta appen</h2><p>Appen är inte installerad än. Tryck på knappen så hämtas den senaste versionen från GitHub och sparas i ditt Google-konto.</p>';
    h += '<button onclick="act(this,\'loader.update\')">Hämta appen</button>';
    if (!I.first && !T) h += '<p class="mut">Det finns redan konton. Öppna redigeraren och kör funktionen <b>setup</b> i stället.</p>';
  } else {
    h += '<h2>Appen kunde inte starta</h2><p class="err">' + esc(I.err) + '</p><p class="mut">Sparad version: ' + esc(I.cur) + (I.prev ? ' · förra versionen: ' + esc(I.prev) : '') + '</p>';
    if (I.prev) h += '<button onclick="act(this,\'loader.restore\')">Återställ förra versionen (' + esc(I.prev) + ')</button>';
    h += '<button class="sec" onclick="act(this,\'loader.update\')">Hämta senaste versionen från GitHub</button>';
    if (!T) h += '<p class="mut">Du är inte inloggad här. Öppna redigeraren på script.google.com och kör funktionen <b>setup</b> – då återställs förra versionen automatiskt.</p>';
  }
  h += '<div id="msg"></div>';
  document.getElementById('box').innerHTML = h;
}
function act(btn, action) {
  btn.disabled = true; btn.textContent = 'Vänta …';
  google.script.run.withSuccessHandler(function (r) {
    if (r && r.ok) {
      document.getElementById('box').innerHTML = '<h2>Klart</h2><p>Version ' + esc(r.data.to) + ' körs nu.</p>' +
        '<a href="' + esc(I.url + (I.k ? '?k=' + I.k : '')) + '" target="_top"><button>Öppna appen</button></a>';
    } else { show(); document.getElementById('msg').innerHTML = '<p class="err">' + esc(r ? r.error : 'Okänt fel') + '</p>'; }
  }).withFailureHandler(function (e) { show(); document.getElementById('msg').innerHTML = '<p class="err">' + esc(e.message) + '</p>'; })
    .api(T, action, {});
}
show();
</script></body></html>`;
  return HtmlService.createHtmlOutput(html.replace('__INFO__', function () { return JSON.stringify(info).replace(/</g, '\\u003c'); }))
    .setTitle('Värmepumpen')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}
