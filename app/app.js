/**
 * Värmepumpen – styr luftvärmepumpar via Sensibo med elprisstyrning (elprisetjustnu.se).
 * Flera hus kan styras i samma app; varje hus har egen pump, egna inställningar och egen historik.
 * Det här är appens kod. Den klistras INTE in i Apps Script – laddaren (Code.gs) hämtar den
 * från GitHub när en administratör trycker på Uppdatera och kör den från Script Properties.
 * Laddaren skickar in objektet LOADER (version, info, kontroll av ny version).
 *
 * Säkerhet: alla interna funktioner slutar med "_" så att de inte kan anropas
 * från webbläsaren. Det enda webbläsaren kan anropa är api(), doGet() samt de
 * ofarliga trigger-funktionerna tick(), dailyCleanup() och setup().
 */

const APP_VERSION = '2.7.2';
const TZ = 'Europe/Stockholm';
const SENSIBO_URL = 'https://home.sensibo.com/api/v2';
const PRICE_URL = 'https://www.elprisetjustnu.se/api/v1/prices/';
const AREAS_ = ['SE1', 'SE2', 'SE3', 'SE4'];
const SESSION_DAYS = 360; // förlängs automatiskt varje dag appen används
const PBKDF2_ITER = 3000;
const MAX_LOG = 80;
const MAX_HOUSES_ = 6;

/** Gemensamma inställningar (egenskapen cfg). */
const DEFAULT_CFG = {
  alertEmails: '',         // mottagare av varningar, kommaseparerade
  githubRepo: 'n8j5zd9fds-droid/varmepump', // ägare/repo som uppdateringar hämtas från
  githubBranch: 'main'
};

/** Inställningar per hus (egenskapen h_<id>). Namnet ligger i listan houses. */
const HOUSE_DEFAULTS_ = {
  podId: '', podName: '',
  area: 'SE3',             // elområde SE1–SE4
  vat: true,               // visa pris inkl. moms
  markup: 0,               // påslag öre/kWh (läggs på före moms)
  mode: 'manual',          // smart | manual | away | off
  pumpMode: 'heat',        // heat | cool
  comfort: 21,             // grundtemperatur (används också när elpris saknas)
  boost: 1,                // höjning vid billigt elpris
  lower: 2,                // sänkning vid dyrt elpris
  minTemp: 17,             // aldrig lägre än detta vid dyrt (värme)
  roundDir: 'comfort',     // pumpen klarar inte exakt temperatur: comfort = närmast högre (värme), save = närmast lägre (värme)
  awayTemp: 16,            // borta-läge
  cheapHours: 4,           // antal billigaste timmar per dygn
  expHours: 4,             // antal dyraste timmar per dygn
  lowerOnlyAbove: 0,       // sänk bara om priset är över X öre/kWh
  minChangeMin: 60,        // minsta tid mellan automatiska ändringar (minuter)
  coldBoost: 2,            // "Jag fryser": så här många grader extra
  coldHours: 2,            // "Jag fryser": så här länge
  hotDrop: 2,              // "Jag svettas": så här många grader lägre
  hotHours: 2,             // "Jag svettas": så här länge
  respectExternal: true,   // fjärrkontrollen/Sensibo-appen tar över tills någon trycker i appen
  alertOffline: true,      // mejla om Sensibo är offline
  alertLowTemp: 15,        // mejla om det blir kallare än så här inne (0 = av)
  users: null              // null = alla användare ser huset, annars lista med användar-id
};
const HOUSE_KEYS_ = Object.keys(HOUSE_DEFAULTS_);

/* ============================================================
 *  Ingångar
 * ============================================================ */

function doGet(e) {
  // ?k=<token> i adressen: inloggningen följer med adressen (Safari raderar lagring i appens ram).
  const k = e && e.parameter && e.parameter.k;
  const boot = { k: (typeof k === 'string' && /^[0-9a-f]{64}$/.test(k)) ? k : '', url: ScriptApp.getService().getUrl() || '', v: APP_VERSION };
  const html = HTML_.replace('/*BOOT*/', function () { return 'BOOT = ' + JSON.stringify(boot).replace(/</g, '\\u003c') + ';'; });
  return HtmlService.createHtmlOutput(html)
    .setTitle('Värmepumpen')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
}

/** Körs en gång från redigeraren. Skapar triggers och visar installationskoden. */
function setup() {
  migrate_();
  ensureTriggers_();
  const users = getJson_('users', {});
  if (Object.keys(users).length === 0) {
    let code = props_().getProperty('setup_code');
    if (!code) {
      code = newToken_().slice(0, 8).toUpperCase();
      props_().setProperty('setup_code', code);
    }
    console.log('KLART! Din installationskod är: ' + code);
    console.log('Skriv in koden i appen när du skapar ditt konto.');
  } else {
    console.log('Triggers är skapade. Konton finns redan.');
  }
  const url = ScriptApp.getService().getUrl();
  console.log(url ? 'Appens adress: ' + url : 'Appen är inte implementerad ännu (Implementera → Ny implementering → Webbapp).');
}

/** Tidsstyrd trigger var 5:e minut. Kör automatiken för varje hus. */
function tick() {
  // Efter en uppdatering: skapa om triggers om schemat ändrats.
  if (props_().getProperty('ver') !== APP_VERSION) {
    try { ensureTriggers_(); props_().setProperty('ver', APP_VERSION); } catch (e) {}
  }
  try {
    migrate_();
    withLock_(function () {
      houses_().forEach(function (h) {
        const st = hstate_(h.id);
        if (st.lastTick && Date.now() - st.lastTick < 60 * 1000) return; // skydd mot spam
        runAutomation_(h.id, 'auto');
        try { monitor_(h.id); } catch (e) { log_('Fel i övervakningen: ' + cleanErr_(e), 'auto', h.id); }
      });
    });
  } catch (e) {
    log_('Fel i automatiken: ' + cleanErr_(e), 'auto');
  }
  // Prisgissningen räknas efter styrningen och kan aldrig påverka den.
  try { forecastTick_(); } catch (e) { /* visas i Elpris-fliken */ }
}

/** Daglig städning av utgångna sessioner och vakthund. */
function dailyCleanup() {
  migrate_();
  const all = props_().getProperties();
  const now = Date.now();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('sess_') !== 0) return;
    try {
      const s = JSON.parse(all[k]);
      if (!s || s.exp < now) props_().deleteProperty(k);
    } catch (e) { props_().deleteProperty(k); }
  });
  // Vakthund: har automatiken stannat? Återskapa triggers och varna.
  const ready = houses_().filter(function (h) { return isConfigured_(houseCfg_(h.id)); });
  const last = Math.max.apply(null, [0].concat(ready.map(function (h) { return hstate_(h.id).lastTick || 0; })));
  if (ready.length && (!last || now - last > 2 * 3600 * 1000)) {
    ensureTriggers_();
    log_('Automatiken hade stannat – triggers återskapade', 'auto');
    sendAlert_('Automatiken hade stannat', 'Automatiken hade inte körts sedan ' +
      (last ? Utilities.formatDate(new Date(last), TZ, 'd/M HH:mm') : 'start') +
      '. Triggers har återskapats automatiskt. Kontrollera att appen fungerar.');
  }
  if (cfg_().githubRepo && loader_()) { try { loader_().checkLatest(); } catch (e) { /* försök igen i morgon */ } }
}

/** Enda API:t som webbläsaren anropar. */
function api(token, action, payload) {
  try {
    payload = (payload && typeof payload === 'object') ? payload : {};
    action = String(action || '');
    migrate_();
    const pub = PUBLIC_ACTIONS_[action];
    if (pub) return { ok: true, data: pub(payload) };
    const user = auth_(token);
    if (!user) return { ok: false, auth: true, error: 'Du är utloggad. Logga in igen.' };
    const h = ACTIONS_[action];
    if (!h) throw new Error('Okänd åtgärd');
    if (h.admin && !user.a) throw new Error('Kräver administratör');
    return { ok: true, data: h.fn(payload, user) };
  } catch (e) {
    return { ok: false, error: cleanErr_(e) };
  }
}

const PUBLIC_ACTIONS_ = {
  bootstrap: function () {
    return { needsFirstUser: Object.keys(getJson_('users', {})).length === 0, version: APP_VERSION };
  },
  login: function (p) { return login_(p); },
  createFirstUser: function (p) { return createFirstUser_(p); }
};

const ACTIONS_ = {
  status:        { fn: function (p, u) { return status_(u, p); } },
  setMode:       { fn: function (p, u) { return setMode_(houseFor_(p, u), p, u); } },
  manual:        { fn: function (p, u) { return manual_(houseFor_(p, u), p, u); } },
  resume:        { fn: function (p, u) { return resume_(houseFor_(p, u), u); } },
  cold:          { fn: function (p, u) { return cold_(houseFor_(p, u), p, u); } },
  runNow:        { fn: function (p, u) { const H = houseFor_(p, u); return withLock_(function () { return runAutomation_(H.id, u.n); }); } },
  saveSettings:  { fn: function (p, u) { return saveSettings_(p, u); } },
  changePassword:{ fn: function (p, u) { return changePassword_(p, u); } },
  logout:        { fn: function (p, u) { props_().deleteProperty(u.key); return true; } },
  log:           { fn: function (p, u) { return logFor_(u); } },
  history:       { fn: function (p, u) { return getJson_('hh_' + houseFor_(p, u).id, []); } },

  setKey:        { admin: true, fn: function (p, u) { return setKey_(p, u); } },
  listPods:      { admin: true, fn: function () { return listPods_(); } },
  selectPod:     { admin: true, fn: function (p, u) { return selectPod_(houseFor_(p, u), p, u); } },
  finishSetup:   { admin: true, fn: function (p, u) { return finishSetup_(houseFor_(p, u), u); } },
  addHouse:      { admin: true, fn: function (p, u) { return addHouse_(p, u); } },
  renameHouse:   { admin: true, fn: function (p, u) { return renameHouse_(houseFor_(p, u), p, u); } },
  deleteHouse:   { admin: true, fn: function (p, u) { return deleteHouse_(houseFor_(p, u), u); } },
  setHouseUsers: { admin: true, fn: function (p, u) { return setHouseUsers_(houseFor_(p, u), p, u); } },
  users:         { admin: true, fn: function () { return listUsers_(); } },
  addUser:       { admin: true, fn: function (p, u) { return addUser_(p, u); } },
  deleteUser:    { admin: true, fn: function (p, u) { return deleteUser_(p, u); } },
  resetPassword: { admin: true, fn: function (p, u) { return resetPassword_(p, u); } },
  ensureTriggers:{ admin: true, fn: function () { ensureTriggers_(); return triggerInfo_(); } },
  testMail:      { admin: true, fn: function () { return testMail_(); } }
};

/* ============================================================
 *  Hjälpfunktioner: lagring, lås, logg
 * ============================================================ */

function props_() { return PropertiesService.getScriptProperties(); }

function getJson_(k, def) {
  const v = props_().getProperty(k);
  if (!v) return def;
  try { return JSON.parse(v); } catch (e) { return def; }
}

function setJson_(k, v) { props_().setProperty(k, JSON.stringify(v)); }

function cfg_() { return Object.assign({}, DEFAULT_CFG, getJson_('cfg', {})); }
/**
 * Bara de gemensamma inställningarna (mejl, repo, gren). Egenskapen cfg innehåller också gamla
 * enkelhus-värden (grundtemperatur, läge, pump …) som sparas för att en återställning till 2.0.x
 * ska fungera – de får aldrig blandas in i ett hus.
 */
function globalCfg_() {
  const c = cfg_(), out = {};
  Object.keys(DEFAULT_CFG).forEach(function (k) { out[k] = c[k]; });
  return out;
}

function updateCfg_(changes) {
  const c = Object.assign(getJson_('cfg', {}), changes);
  setJson_('cfg', c);
  return Object.assign({}, DEFAULT_CFG, c);
}

function hasProp_(k) { return !!props_().getProperty(k); }

function withLock_(fn) {
  const l = LockService.getScriptLock();
  l.waitLock(25000);
  try { return fn(); } finally { l.releaseLock(); }
}

/* ---------- Hus ---------- */

let CTX_ = null; // huset som bearbetas just nu (namnet sätts framför loggraderna)

function houses_() { return getJson_('houses', []); }

function houseCfg_(id) {
  const h = houses_().filter(function (x) { return x.id === id; })[0];
  if (!h) throw new Error('Huset finns inte längre');
  return Object.assign({}, HOUSE_DEFAULTS_, getJson_('h_' + id, {}), { id: id, name: h.name });
}

function updateHouse_(id, changes) {
  const c = Object.assign(getJson_('h_' + id, {}), changes);
  delete c.id; delete c.name;
  setJson_('h_' + id, c);
  return houseCfg_(id);
}

function hstate_(id) { return getJson_('hs_' + id, {}); }
function setHState_(id, st) { setJson_('hs_' + id, st); }
function hcaps_(id) { return getJson_('hc_' + id, {}); }

function canSee_(user, H) { return !!user.a || !H.users || H.users.indexOf(user.id) >= 0; }

function visibleHouses_(user) {
  return houses_().map(function (h) { return houseCfg_(h.id); }).filter(function (H) { return canSee_(user, H); });
}

/** Huset som en åtgärd gäller. Utan p.house: första huset användaren ser. */
function houseFor_(p, user, lenient) {
  const vis = visibleHouses_(user);
  if (!vis.length) throw new Error('Du har inte tillgång till något hus. Be en administratör.');
  const id = String((p && p.house) || '');
  let H = id ? vis.filter(function (x) { return x.id === id; })[0] : vis[0];
  if (!H) {
    if (!lenient) throw new Error('Du har inte tillgång till det huset');
    H = vis[0];
  }
  CTX_ = { id: H.id };
  return H;
}

/**
 * Engångsflytt från en version med ett hus: nuvarande pump och inställningar blir huset
 * "Hemma" (h1). Tibber-token och Tibber-hem tas bort. Övrigt i cfg lämnas kvar så att
 * "Återställ förra versionen" fortfarande hittar pumpen.
 */
function migrate_() {
  if (props_().getProperty('houses')) return;
  withLock_(function () {
    const p = props_();
    if (p.getProperty('houses')) return;
    const old = getJson_('cfg', {});
    const h = {};
    HOUSE_KEYS_.forEach(function (k) { if (old[k] !== undefined) h[k] = old[k]; });
    h.area = 'SE3'; h.vat = true; h.markup = 0; h.users = null; h.alertOffline = true;
    setJson_('h_h1', h);
    [['state', 'hs_h1', true], ['hist', 'hh_h1', true], ['caps', 'hc_h1', false]].forEach(function (x) {
      const v = p.getProperty(x[0]);
      if (v != null) { p.setProperty(x[1], v); if (x[2]) p.deleteProperty(x[0]); }
    });
    p.deleteProperty('TIBBER_TOKEN');
    p.deleteProperty('prices');
    if (old.homeId !== undefined || old.homeName !== undefined) {
      delete old.homeId; delete old.homeName; setJson_('cfg', old);
    }
    setJson_('houses', [{ id: 'h1', name: 'Hemma' }]);
    if (old.podId) log_('Nu med flera hus: din pump heter "Hemma". Tibber är borttaget – välj elområde under Inställningar.', 'auto');
  });
}

/* ---------- Logg ---------- */

function log_(msg, who, houseId) {
  const hid = houseId || (CTX_ && CTX_.id) || '';
  if (hid) {
    const hs = houses_();
    const h = hs.filter(function (x) { return x.id === hid; })[0];
    if (h && hs.length > 1) msg = h.name + ': ' + msg;
  }
  const log = getJson_('log', []);
  const now = Date.now();
  const last = log[0];
  if (last && last.m === msg && now - last.t < 12 * 3600 * 1000) {
    last.t = now; last.c = (last.c || 1) + 1;
  } else {
    const e = { t: now, m: msg, u: who || '' };
    if (hid) e.h = hid;
    log.unshift(e);
  }
  let out = log.slice(0, MAX_LOG), json = JSON.stringify(out);
  while (json.length > 8500 && out.length > 10) { out = out.slice(0, out.length - 5); json = JSON.stringify(out); }
  props_().setProperty('log', json);
}

/** Loggen, utan rader från hus som användaren inte ser. */
function logFor_(user) {
  const log = getJson_('log', []);
  if (user.a) return log;
  const ok = {};
  visibleHouses_(user).forEach(function (H) { ok[H.id] = true; });
  return log.filter(function (e) { return !e.h || ok[e.h]; });
}

function cleanErr_(e) {
  let m = String((e && e.message) || e || 'Okänt fel');
  m = m.replace(/apiKey=[^&\s"']+/gi, 'apiKey=***').replace(/Bearer\s+[\w.\-]+/gi, 'Bearer ***');
  return m.slice(0, 1500);
}

function fmtTime_(ms) { return Utilities.formatDate(new Date(ms), TZ, 'HH:mm'); }
/** "14:05" i dag, annars "12/12 14:05". */
function fmtWhen_(ms) {
  return dayKey_(ms) === dayKey_(Date.now()) ? fmtTime_(ms) : Utilities.formatDate(new Date(ms), TZ, 'd/M HH:mm');
}
function dayKey_(ms) { return Utilities.formatDate(new Date(ms), TZ, 'yyyy-MM-dd'); }

function num_(v, min, max, def, per) {
  const n = Number(String(v).replace(',', '.'));
  if (v === '' || v === null || !isFinite(n)) return def;
  per = per || 2;
  return Math.min(max, Math.max(min, Math.round(n * per) / per));
}

/* ============================================================
 *  Inloggning
 * ============================================================ */

function sha256hex_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}

function newToken_() { return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''); }

/** PBKDF2-HMAC-SHA256, ett block (32 byte). */
function hashPw_(password, salt, iter) {
  const key = Utilities.newBlob(String(password)).getBytes();
  const block = Utilities.newBlob(String(salt)).getBytes().concat([0, 0, 0, 1]);
  let u = Utilities.computeHmacSignature(Utilities.MacAlgorithm.HMAC_SHA_256, block, key);
  const out = u.slice();
  for (let i = 1; i < iter; i++) {
    u = Utilities.computeHmacSignature(Utilities.MacAlgorithm.HMAC_SHA_256, u, key);
    for (let j = 0; j < out.length; j++) out[j] ^= u[j];
  }
  return Utilities.base64Encode(out);
}

function safeEq_(a, b) {
  a = String(a); b = String(b);
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

function makeUserRecord_(name, password, admin) {
  const salt = newToken_();
  return { n: name, s: salt, i: PBKDF2_ITER, h: hashPw_(password, salt, PBKDF2_ITER), a: !!admin, c: Date.now() };
}

function validName_(name) {
  name = String(name || '').trim();
  if (name.length < 1 || name.length > 30) throw new Error('Namnet ska vara 1–30 tecken');
  return name;
}

function validPw_(pw) {
  pw = String(pw || '');
  if (pw.length < 8) throw new Error('Lösenordet måste ha minst 8 tecken');
  if (pw.length > 200) throw new Error('Lösenordet är för långt');
  return pw;
}

function sessionKey_(token) { return 'sess_' + sha256hex_(token).slice(0, 40); }

function newSession_(userId) {
  const token = newToken_();
  setJson_(sessionKey_(token), { u: userId, exp: Date.now() + SESSION_DAYS * 864e5 });
  return token;
}

function auth_(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const key = sessionKey_(token);
  const s = getJson_(key, null);
  if (!s) return null;
  const now = Date.now();
  if (s.exp < now) { props_().deleteProperty(key); return null; }
  const u = getJson_('users', {})[s.u];
  if (!u) { props_().deleteProperty(key); return null; }
  // Glidande utgång: används appen förlängs sessionen (högst en skrivning per dygn).
  if (s.exp - now < (SESSION_DAYS - 1) * 864e5) { s.exp = now + SESSION_DAYS * 864e5; setJson_(key, s); }
  return { id: s.u, n: u.n, a: !!u.a, key: key };
}

/** Räknar misslyckade försök. Spärr: 5 fel per namn → 15 min, 30 fel totalt → 1 h. */
function checkThrottle_(bucket) {
  const c = CacheService.getScriptCache();
  if (+(c.get('lf_' + bucket) || 0) >= 5) throw new Error('För många felaktiga försök. Vänta 15 minuter.');
  if (+(c.get('lf_all') || 0) >= 30) throw new Error('Inloggningen är tillfälligt spärrad. Försök igen om en timme.');
}

function registerFail_(bucket) {
  const c = CacheService.getScriptCache();
  c.put('lf_' + bucket, String(+(c.get('lf_' + bucket) || 0) + 1), 900);
  c.put('lf_all', String(+(c.get('lf_all') || 0) + 1), 3600);
  Utilities.sleep(700);
}

function login_(p) {
  const id = String(p.name || '').trim().toLowerCase();
  const pw = String(p.password || '');
  if (!id || !pw) throw new Error('Fyll i namn och lösenord');
  if (id.length > 30 || pw.length > 200) throw new Error('Fel namn eller lösenord');
  const bucket = sha256hex_(id).slice(0, 20);
  return withLock_(function () {
    checkThrottle_(bucket);
    const u = getJson_('users', {})[id];
    const ok = u ? safeEq_(hashPw_(pw, u.s, u.i), u.h) : (hashPw_(pw, 'x', PBKDF2_ITER), false);
    if (!ok) { registerFail_(bucket); throw new Error('Fel namn eller lösenord'); }
    CacheService.getScriptCache().remove('lf_' + bucket);
    return { token: newSession_(id), name: u.n, admin: !!u.a };
  });
}

function createFirstUser_(p) {
  return withLock_(function () {
    checkThrottle_('setup');
    if (Object.keys(getJson_('users', {})).length > 0) throw new Error('Det finns redan ett konto. Logga in.');
    const code = props_().getProperty('setup_code');
    if (!code) throw new Error('Kör funktionen setup i Apps Script-redigeraren först för att få en installationskod.');
    if (!safeEq_(String(p.code || '').trim().toUpperCase(), code)) { registerFail_('setup'); throw new Error('Fel installationskod'); }
    const name = validName_(p.name);
    const pw = validPw_(p.password);
    const users = {};
    users[name.toLowerCase()] = makeUserRecord_(name, pw, true);
    setJson_('users', users);
    props_().deleteProperty('setup_code');
    ensureTriggers_();
    log_('Första kontot skapat: ' + name, name);
    return { token: newSession_(name.toLowerCase()), name: name, admin: true };
  });
}

function changePassword_(p, user) {
  return withLock_(function () {
    checkThrottle_('pw_' + user.id);
    const users = getJson_('users', {});
    const u = users[user.id];
    if (!safeEq_(hashPw_(String(p.old || ''), u.s, u.i), u.h)) { registerFail_('pw_' + user.id); throw new Error('Nuvarande lösenord stämmer inte'); }
    users[user.id] = Object.assign(makeUserRecord_(u.n, validPw_(p.nw), u.a), { c: u.c });
    setJson_('users', users);
    killSessions_(user.id, user.key);
    return true;
  });
}

function killSessions_(userId, exceptKey) {
  const all = props_().getProperties();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('sess_') !== 0 || k === exceptKey) return;
    try { if (JSON.parse(all[k]).u === userId) props_().deleteProperty(k); } catch (e) {}
  });
}

function listUsers_() {
  const users = getJson_('users', {});
  return Object.keys(users).map(function (id) { return { id: id, n: users[id].n, a: !!users[id].a }; });
}

function addUser_(p, me) {
  return withLock_(function () {
    const name = validName_(p.name);
    const pw = validPw_(p.password);
    const users = getJson_('users', {});
    const id = name.toLowerCase();
    if (users[id]) throw new Error('Det finns redan en användare med det namnet');
    if (Object.keys(users).length >= 10) throw new Error('Max 10 användare');
    users[id] = makeUserRecord_(name, pw, !!p.admin);
    setJson_('users', users);
    log_('Användare tillagd: ' + name, me.n);
    return listUsers_();
  });
}

function deleteUser_(p, me) {
  return withLock_(function () {
    const users = getJson_('users', {});
    const id = String(p.id || '');
    if (!users[id]) throw new Error('Användaren finns inte');
    if (id === me.id) throw new Error('Du kan inte ta bort dig själv');
    const n = users[id].n;
    delete users[id];
    setJson_('users', users);
    killSessions_(id);
    houses_().forEach(function (h) {
      const H = houseCfg_(h.id);
      if (H.users && H.users.indexOf(id) >= 0) updateHouse_(h.id, { users: H.users.filter(function (x) { return x !== id; }) });
    });
    log_('Användare borttagen: ' + n, me.n);
    return listUsers_();
  });
}

function resetPassword_(p, me) {
  return withLock_(function () {
    const users = getJson_('users', {});
    const id = String(p.id || '');
    const u = users[id];
    if (!u) throw new Error('Användaren finns inte');
    users[id] = Object.assign(makeUserRecord_(u.n, validPw_(p.password), u.a), { c: u.c });
    setJson_('users', users);
    killSessions_(id, me.key);
    log_('Nytt lösenord satt för ' + u.n, me.n);
    return true;
  });
}

/* ============================================================
 *  Sensibo
 * ============================================================ */

function sensibo_(method, path, body, key) {
  key = key || props_().getProperty('SENSIBO_KEY');
  if (!key) throw new Error('Sensibo-nyckel saknas');
  const url = SENSIBO_URL + path + (path.indexOf('?') >= 0 ? '&' : '?') + 'apiKey=' + encodeURIComponent(key);
  const opt = { method: method, muteHttpExceptions: true, headers: { Accept: 'application/json' } };
  if (body) { opt.contentType = 'application/json'; opt.payload = JSON.stringify(body); }
  let r;
  try { r = UrlFetchApp.fetch(url, opt); }
  catch (e) { throw new Error('Kunde inte nå Sensibo: ' + cleanErr_(e)); }
  const code = r.getResponseCode();
  let j = null;
  try { j = JSON.parse(r.getContentText()); } catch (e) {}
  if (code === 401 || code === 403) throw new Error('Sensibo nekade nyckeln – kontrollera API-nyckeln');
  if (code >= 300 || !j || j.status !== 'success') {
    throw new Error('Sensibo svarade ' + code + (j && (j.reason || j.message) ? ': ' + (j.reason || j.message) : ''));
  }
  return j.result;
}

function compactCaps_(rc) {
  const out = {};
  const modes = (rc && rc.modes) || {};
  Object.keys(modes).forEach(function (m) {
    const md = modes[m] || {};
    const t = md.temperatures && md.temperatures.C && md.temperatures.C.values;
    out[m] = { t: Array.isArray(t) ? t : [], f: Array.isArray(md.fanLevels) ? md.fanLevels : [] };
  });
  return out;
}

function listPods_(key) {
  const res = sensibo_('get', '/users/me/pods?fields=id,room,acState,measurements,remoteCapabilities', null, key);
  return (res || []).map(function (p) {
    return {
      id: p.id,
      name: (p.room && p.room.name) || p.id,
      temp: p.measurements ? p.measurements.temperature : null,
      on: p.acState ? !!p.acState.on : null,
      caps: compactCaps_(p.remoteCapabilities)
    };
  });
}

function selectPod_(H, p, me) {
  const pods = listPods_();
  const pod = pods.filter(function (x) { return x.id === p.id; })[0];
  if (!pod) throw new Error('Hittade inte pumpen');
  const other = houses_().filter(function (h) { return h.id !== H.id && houseCfg_(h.id).podId === pod.id; })[0];
  if (other) throw new Error('Pumpen används redan av ' + other.name);
  setJson_('hc_' + H.id, pod.caps);
  const c = { podId: pod.id, podName: pod.name };
  if (!pod.caps[H.pumpMode]) {
    const m = pod.caps.heat ? 'heat' : Object.keys(pod.caps)[0];
    if (m) c.pumpMode = m === 'cool' ? 'cool' : 'heat';
  }
  updateHouse_(H.id, c);
  const st = hstate_(H.id); st.lastApplied = null; st.lastTick = 0; setHState_(H.id, st);
  log_('Vald pump: ' + pod.name, me.n);
  return { id: pod.id, name: pod.name };
}

/**
 * Läser pumpens status. maxAge: true = alltid färskt, ett tal = högst så många ms gammalt,
 * annars används senaste avläsningen (automatiken läser var 5:e minut).
 */
function getPod_(id, maxAge) {
  const cache = CacheService.getScriptCache();
  const ck = 'pod_' + id;
  const limit = maxAge === true ? 0 : (typeof maxAge === 'number' ? maxAge : 6 * 60 * 1000);
  if (limit > 0) {
    const c = cache.get(ck);
    if (c) {
      const cp = JSON.parse(c);
      if (Date.now() - (cp.at || 0) <= limit) return cp;
    }
  }
  const r = sensibo_('get', '/pods/' + encodeURIComponent(id) + '?fields=acState,measurements,room,connectionStatus');
  const pod = {
    room: (r.room && r.room.name) || '',
    acState: r.acState || {},
    temp: r.measurements ? r.measurements.temperature : null,
    hum: r.measurements ? r.measurements.humidity : null,
    alive: r.connectionStatus ? r.connectionStatus.isAlive !== false : true,
    at: Date.now()
  };
  cache.put(ck, JSON.stringify(pod), 15 * 60);
  return pod;
}

const AC_KEYS_ = ['on', 'mode', 'targetTemperature', 'temperatureUnit', 'fanLevel', 'swing', 'horizontalSwing', 'light'];

function applyAc_(podId, cur, target, caps) {
  caps = caps || {};
  const ac = {};
  AC_KEYS_.forEach(function (k) { if (cur[k] !== undefined && cur[k] !== null) ac[k] = cur[k]; });
  Object.keys(target).forEach(function (k) { if (target[k] !== undefined && AC_KEYS_.indexOf(k) >= 0) ac[k] = target[k]; });
  const mc = caps[ac.mode];
  if (mc) {
    if (mc.t.length) { ac.temperatureUnit = 'C'; ac.targetTemperature = clampTemp_(caps, ac.mode, ac.targetTemperature); }
    else delete ac.targetTemperature;
    if (mc.f.length && mc.f.indexOf(ac.fanLevel) < 0) ac.fanLevel = mc.f.indexOf('auto') >= 0 ? 'auto' : mc.f[0];
  }
  sensibo_('post', '/pods/' + encodeURIComponent(podId) + '/acStates', { acState: ac });
  CacheService.getScriptCache().remove('pod_' + podId);
  return ac;
}

function clampTemp_(caps, mode, t) {
  t = Number(t);
  const vals = caps[mode] && caps[mode].t;
  if (!vals || !vals.length) return isFinite(t) ? Math.round(t) : 21;
  if (!isFinite(t)) return vals[Math.floor(vals.length / 2)];
  let best = vals[0];
  vals.forEach(function (v) { if (Math.abs(v - t) < Math.abs(best - t)) best = v; });
  return best;
}

/**
 * Temperatur i läget Elpris: klarar pumpen inte exakt temperatur väljs steget enligt husets inställning
 * – "Närmast högre" (bekvämt) eller "Närmast lägre" (sparar mest; vid kyla tvärtom).
 * Vid värme aldrig under "Aldrig lägre än". dir 'near' = närmaste steg (används av Jag fryser/svettas).
 */
function smartTemp_(H, caps, t, dir) {
  const heat = H.pumpMode !== 'cool';
  const floor = heat ? Number(H.minTemp) || 0 : -Infinity;
  t = Math.max(Number(t), floor);
  if (!isFinite(t)) t = Number(H.comfort) || 21;
  const save = (dir || (H.roundDir === 'save' ? 'save' : 'comfort')) === 'save';
  const up = dir === 'near' ? null : (heat ? !save : save);   // true = uppåt, false = nedåt
  const vals = caps[H.pumpMode] && caps[H.pumpMode].t;
  const pick = function (list) {
    if (up === null) { let b = list[0]; list.forEach(function (v) { if (Math.abs(v - t) < Math.abs(b - t)) b = v; }); return b; }
    if (list.indexOf(t) >= 0) return t;
    const above = list.filter(function (v) { return v > t; }), below = list.filter(function (v) { return v < t; });
    if (up) return above.length ? Math.min.apply(null, above) : Math.max.apply(null, below);
    return below.length ? Math.max.apply(null, below) : Math.min.apply(null, above);
  };
  if (!vals || !vals.length) {
    const r = up === null ? Math.round(t) : up ? Math.ceil(t) : Math.floor(t);
    return heat ? Math.max(r, Math.ceil(floor)) : r;
  }
  const ok = vals.filter(function (v) { return v >= floor; });
  if (!ok.length) return Math.max.apply(null, vals);   // gränsen är högre än pumpen klarar
  return pick(ok);
}

/** Billig / normal / dyr temperatur för olika grundtemperaturer – exakt det som skickas till pumpen. */
function smartTable_(H, caps) {
  const out = {};
  for (let b = 10; b <= 30; b += 0.5) {
    const h = Object.assign({}, H, { comfort: b });
    // [billig, normal, dyr] som skickas, följt av [billig, normal, dyr] som räknades fram (före avrundning till pumpens steg).
    const want = ['c', 'n', 'e'].map(function (k) { return Math.round(targetFor_(h, k) * 2) / 2; });
    out[b] = want.map(function (t) { return smartTemp_(h, caps, t); }).concat(want);
  }
  return out;
}

function sameState_(a, b) {
  if (!a || !b) return false;
  if (!!a.on !== !!b.on) return false;
  if (!b.on) return true;
  if (b.mode && a.mode !== b.mode) return false;
  if (b.targetTemperature !== undefined && Number(a.targetTemperature) !== Number(b.targetTemperature)) return false;
  return true;
}

/* ============================================================
 *  Elpris (elprisetjustnu.se, spotpris per elområde)
 * ============================================================ */

const PRICE_TRY_FROM_ = '13:30';   // börja försöka hämta morgondagens priser
const PRICE_TRY_UNTIL_ = '23:00';  // sluta försöka (morgondagen); därefter grundtemperatur tills priser finns
const PRICE_LATE_FROM_ = '16:00';  // visa "försenade" på startsidan
const PRICE_ALERT_FROM_ = '23:00'; // mejla om morgondagens priser fortfarande saknas
const PRICE_RETRY_MIN_ = 15;       // minuter mellan försöken
const HOUR_ = 3600 * 1000;

function hm_(ms) { return Utilities.formatDate(new Date(ms), TZ, 'HH:mm'); }
function tomorrowKey_(now) { return dayKey_(now + 864e5); }
function hasDay_(pc, k) { return !!(pc && pc.days && pc.days[k]); }
function hasTomorrow_(pc, now) { return hasDay_(pc, tomorrowKey_(now)); }
/** Morgondagens priser saknas efter kl. 23 – då körs grundtemperaturen tills de finns. */
function pricesLate_(pc, now) { return hm_(now) >= PRICE_ALERT_FROM_ && !hasTomorrow_(pc, now); }

/** Rått svar för ett dygn från elprisetjustnu.se, eller null om dygnet inte är publicerat än. */
function fetchPriceDay_(area, dayK) {
  const url = PRICE_URL + dayK.slice(0, 4) + '/' + dayK.slice(5) + '_' + area + '.json';
  let r;
  try { r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { Accept: 'application/json' } }); }
  catch (e) { throw new Error('Kunde inte nå elprisetjustnu.se: ' + cleanErr_(e)); }
  const code = r.getResponseCode();
  if (code === 404) return null;
  if (code >= 300) throw new Error('elprisetjustnu.se svarade ' + code);
  let j = null;
  try { j = JSON.parse(r.getContentText()); } catch (e) {}
  if (!Array.isArray(j)) throw new Error('elprisetjustnu.se gav ett ogiltigt svar');
  if (!j.length) return null;
  return j;
}

/**
 * Godkänner ett dygns priser bara om allt stämmer: rätt datum, start kl. 00:00, jämna steg om
 * 15 eller 60 minuter utan luckor, och hela dygnet (96 kvartar, 92/100 när sommartid börjar/slutar;
 * 24/23/25 timmar). Returnerar timpriser [[start, öre exkl. moms], ...] eller kastar ett fel.
 */
function validDay_(raw, dayK) {
  const bad = function (why) { throw new Error('Ofullständiga priser för ' + dayK + ' (' + why + ')'); };
  const rows = raw.map(function (x) {
    return [new Date(x && x.time_start).getTime(), Number(x && x.SEK_per_kWh)];
  });
  if (rows.length < 23) bad(rows.length + ' st');
  const step = rows[1][0] - rows[0][0];
  if (step !== 15 * 60 * 1000 && step !== HOUR_) bad('oväntat intervall');
  const first = rows[0][0];
  if (!isFinite(first) || dayKey_(first) !== dayK || hm_(first) !== '00:00') bad('fel startdatum');
  for (let i = 0; i < rows.length; i++) {
    if (!isFinite(rows[i][0]) || rows[i][0] !== first + i * step) bad('lucka i tiderna');
    if (!isFinite(rows[i][1]) || Math.abs(rows[i][1]) > 100) bad('ogiltigt pris');
    if (dayKey_(rows[i][0]) !== dayK) bad('fel datum');
  }
  // Dygnets längd: nästa midnatt är 23, 24 eller 25 timmar efter denna.
  const hours = [24, 23, 25].filter(function (h) { const t = first + h * HOUR_; return hm_(t) === '00:00' && dayKey_(t) !== dayK; })[0];
  if (!hours) bad('kunde inte avgöra dygnets längd');
  if (rows.length * step !== hours * HOUR_) bad(rows.length + ' av ' + (hours * HOUR_ / step) + (step === HOUR_ ? ' timmar' : ' kvartar'));
  return toHourly_(rows.map(function (x) { return [x[0], Math.round(x[1] * 10000) / 100]; }));
}

/** Lägger in ett godkänt dygn i de sparade priserna. Gamla dygn (före i går) tas bort. */
function mergeDay_(pc, area, dayK, list, now) {
  pc = pc ? JSON.parse(JSON.stringify(pc)) : { area: area, len: HOUR_, list: [], days: {} };
  pc.days = pc.days || {};
  const keep = dayKey_(now - 864e5);
  pc.list = pc.list.filter(function (x) { const k = dayKey_(x[0]); return k !== dayK && k >= keep; }).concat(list)
    .sort(function (a, b) { return a[0] - b[0]; });
  pc.days[dayK] = true;
  Object.keys(pc.days).forEach(function (k) { if (k < keep) delete pc.days[k]; });
  pc.fetched = now; pc.len = HOUR_; pc.area = area;
  return pc;
}

/** Timpris = snittet av timmens kvartspriser (timpriser lämnas som de är). Sverige ligger på hel timme mot UTC. */
function toHourly_(list) {
  const sum = {}, cnt = {}, keys = [];
  list.forEach(function (x) {
    const h = Math.floor(x[0] / HOUR_) * HOUR_;
    if (!(h in sum)) { sum[h] = 0; cnt[h] = 0; keys.push(h); }
    sum[h] += x[1]; cnt[h]++;
  });
  return keys.sort(function (a, b) { return a - b; }).map(function (h) { return [h, Math.round(sum[h] / cnt[h] * 100) / 100]; });
}

/** Sparade priser för ett elområde, alltid per timme. Äldre sparade data räknas om. */
function readPrices_(area) {
  const pc = getJson_('pr_' + area, null);
  if (!pc) return null;
  let changed = false;
  if (pc.len < HOUR_) { pc.list = toHourly_(pc.list); pc.len = HOUR_; changed = true; }
  if (!pc.days) {   // från äldre version: ett dygn räknas som komplett om alla timmar finns
    const n = {}; pc.days = {};
    pc.list.forEach(function (x) { const k = dayKey_(x[0]); n[k] = (n[k] || 0) + 1; });
    Object.keys(n).forEach(function (k) { if (n[k] >= 23) pc.days[k] = true; });
    changed = true;
  }
  if (changed) setJson_('pr_' + area, pc);
  return pc;
}

/**
 * Elpriser för ett elområde. Dagens priser hämtas om de saknas. Morgondagens hämtas från 13:30
 * och sedan var 15:e minut tills de finns kompletta, som längst till 23:00. Bara kompletta och
 * kontrollerade dygn sparas – ett felaktigt svar skriver aldrig över giltiga priser.
 * Returnerar { pc, err } där err bara gäller om dagens priser saknas.
 */
function prices_(area, force) {
  const now = Date.now();
  let pc = readPrices_(area);
  const todayK = dayKey_(now), tomK = tomorrowKey_(now), t = hm_(now);
  const needToday = !hasDay_(pc, todayK);
  const needTom = t >= PRICE_TRY_FROM_ && t < PRICE_TRY_UNTIL_ && !hasDay_(pc, tomK);
  if (!needToday && !needTom) return { pc: pc, err: '' };
  const cache = CacheService.getScriptCache();
  const gate = cache.get('pa_' + area);   // senaste försöket, med felet för dagens priser
  if (gate !== null && !force) return { pc: pc, err: needToday ? (gate.slice(1) || 'väntar på nytt försök') : '' };
  let err = '', changed = false;
  const tries = [];
  if (needToday) tries.push(todayK);
  if (needTom) tries.push(tomK);
  tries.forEach(function (k) {
    try {
      const raw = fetchPriceDay_(area, k);
      if (!raw) { if (k === todayK) err = 'elprisetjustnu.se har inga priser för idag i ' + area; return; }
      pc = mergeDay_(pc, area, k, validDay_(raw, k), now);
      changed = true;
    } catch (e) {
      if (k === todayK) err = cleanErr_(e);
      else log_('Morgondagens elpris ' + area + ': ' + cleanErr_(e), 'auto');
    }
  });
  if (changed) setJson_('pr_' + area, pc);
  if (!hasDay_(pc, todayK) || (needTom && !hasDay_(pc, tomK))) cache.put('pa_' + area, 'x' + err, PRICE_RETRY_MIN_ * 60 - 30);
  return { pc: pc, err: hasDay_(pc, todayK) ? '' : err };
}

/** Priset som visas för huset: (spotpris + påslag) × moms. */
function shownPrice_(H, ore) {
  const v = (Number(ore) + (Number(H.markup) || 0)) * (H.vat ? 1.25 : 1);
  return Math.round(v * 100) / 100;
}

/**
 * Plan per kalenderdygn 00–24: de billigaste "cheapHours" timmarna blir billiga och de dyraste
 * "expHours" dyra, resten normalt. Bygger ENDAST på verkliga priser – gissningar används aldrig här.
 * Returnerar [start, öre (som visas), klass, måltemp]. klass: c = billigt, n = normalt, e = dyrt
 */
function plan_(H, pc) {
  if (!pc || !pc.list.length) return [];
  const list = pc.list.map(function (x) { return [x[0], shownPrice_(H, x[1])]; });
  const per = {};
  list.forEach(function (x, i) { const k = dayKey_(x[0]); (per[k] = per[k] || []).push(i); });
  const cls = list.map(function () { return 'n'; });
  Object.keys(per).forEach(function (k) {
    const idx = per[k].slice().sort(function (a, b) { return list[a][1] - list[b][1] || list[a][0] - list[b][0]; });
    const nC = Math.min(idx.length, Math.round(H.cheapHours));
    const nE = Math.min(idx.length - nC, Math.round(H.expHours));
    for (let i = 0; i < nC; i++) cls[idx[i]] = 'c';
    for (let i = 0; i < nE; i++) {
      const j = idx[idx.length - 1 - i];
      if (list[j][1] >= H.lowerOnlyAbove) cls[j] = 'e';
    }
  });
  const caps = hcaps_(H.id);
  return list.map(function (x, i) { return [x[0], x[1], cls[i], smartTemp_(H, caps, targetFor_(H, cls[i]))]; });
}

/** Planens timme just nu, eller null om pris saknas (eller morgondagens saknas efter kl. 23). */
function planCur_(H, pc, now) {
  if (!pc || pricesLate_(pc, now)) return null;
  return planNow_(plan_(H, pc), pc.len, now);
}

/* ============================================================
 *  Prisgissning 7 dygn (visas bara – styr ALDRIG pumpen)
 * ============================================================
 * Per elområde sparas:
 *   ph_<SE>  verkliga timpriser, 28 dygn  { d: { 'yyyy-MM-dd': [24 öre exkl. moms] } }
 *   wx_<SE>  väder från Open-Meteo        { at, d: { dag: [medeltemp °C, medelvind m/s] } }
 *   fm_<SE>  modellen                     { at, ym, Tm, Wm, bt, bw, n, bh[24], bT[6], sd[7], ev[] }
 *   fs_<SE>  sparade gissningar           [{ s: dag, p: [[24] för dag+1 … dag+6] }]
 *   fe_<SE>  fel per vecka                { 'yyyy-MM-dd' (måndag): [[summa, antal] ×3] }
 *   fc_<SE>  senaste gissningen           { at, from, p: { dag: [24] }, sd[7], wxAt, err }
 */
const FC_POINTS_ = {   // orter som väder hämtas för (medelvärde), per elområde
  SE1: [[65.58, 22.15], [67.86, 20.23]],
  SE2: [[62.39, 17.31], [63.18, 14.64]],
  SE3: [[59.33, 18.07], [57.71, 11.97], [59.38, 13.50]],
  SE4: [[55.60, 13.00], [56.66, 16.36]]
};
const FC_HIST_DAYS_ = 28;   // sparad prishistorik
const FC_SHAPE_DAYS_ = 14;  // dygnsform för vardagar räknas på 14 dygn (helg och röda dagar: 28)
const FC_DAYS_ = 7;         // idag + 6
const FC_HALF_SHAPE_ = 5;   // halveringstid (dygn) för dygnsformen
const FC_HALF_LEVEL_ = 8;   // halveringstid (dygn) för nivå, vind och temperatur
const FC_T_BUCKETS_ = [-10, -5, 0, 5, 10];   // temperaturklasser för systematiska fel
const WEATHER_URL_ = 'https://api.open-meteo.com/v1/forecast';

function dayAdd_(k, n) {
  return new Date(Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)) + n * 864e5).toISOString().slice(0, 10);
}
function dayDiff_(a, b) {   // b − a i dygn
  const u = function (k) { return Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)); };
  return Math.round((u(b) - u(a)) / 864e5);
}
function weekday_(k) { return new Date(Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10))).getUTCDay(); }   // 0 = söndag
function isWeekend_(k) { const w = weekday_(k); return w === 0 || w === 6; }
/** Påskdagen (gregoriansk, Meeus/Jones/Butcher) som 'yyyy-MM-dd'. */
function easter_(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mo = Math.floor((h + l - 7 * m + 114) / 31), da = ((h + l - 7 * m + 114) % 31) + 1;
  return y + '-' + String(mo).padStart(2, '0') + '-' + String(da).padStart(2, '0');
}
/** Svenska röda dagar samt julafton, midsommarafton och nyårsafton (låg förbrukning som en söndag). */
function holiday_(k) {
  const md = k.slice(5), y = +k.slice(0, 4), w = weekday_(k);
  if (['01-01', '01-06', '05-01', '06-06', '12-24', '12-25', '12-26', '12-31'].indexOf(md) >= 0) return true;
  const e = easter_(y), de = dayDiff_(e, k);
  if (de === -2 || de === 0 || de === 1 || de === 39 || de === 49) return true;   // långfredag, påsk, annandag, Kr. himmelsfärd, pingst
  if (md >= '06-19' && md <= '06-25' && w === 5) return true;   // midsommarafton
  if (md >= '06-20' && md <= '06-26' && w === 6) return true;   // midsommardagen
  if (md >= '10-31' && md <= '11-06' && w === 6) return true;   // alla helgons dag
  return false;
}
/** Helg eller röd dag: egen dygnsform och egen nivå i gissningen. */
function offDay_(k) { return isWeekend_(k) || holiday_(k); }
function weekKey_(k) { return dayAdd_(k, -((weekday_(k) + 6) % 7)); }
function tBucket_(t) { let b = 0; while (b < FC_T_BUCKETS_.length && t >= FC_T_BUCKETS_[b]) b++; return b; }

/** Lokal midnatt (ms) för ett datum, med rätt sommar-/vintertid. */
function localMid_(k) {
  const u = Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10));
  for (let off = 1; off <= 2; off++) { const t = u - off * HOUR_; if (dayKey_(t) === k && hm_(t) === '00:00') return t; }
  return u - HOUR_;
}
/** Timmarna (ms) i ett lokalt dygn: 23, 24 eller 25 st. */
function dayHours_(k) {
  const out = []; let t = localMid_(k);
  while (dayKey_(t) === k && out.length < 26) { out.push(t); t += HOUR_; }
  return out;
}
function hourOf_(ms) { return Number(Utilities.formatDate(new Date(ms), TZ, 'H')); }

/** Gör om ett dygns timpriser [[ms, öre]] till exakt 24 värden (timme 0–23). */
function to24_(list) {
  const sum = [], n = [];
  for (let h = 0; h < 24; h++) { sum[h] = 0; n[h] = 0; }
  list.forEach(function (x) { const h = hourOf_(x[0]); sum[h] += x[1]; n[h]++; });
  const out = sum.map(function (s, h) { return n[h] ? s / n[h] : null; });
  for (let h = 0; h < 24; h++) if (out[h] === null) {   // timmen som saknas när sommartid börjar
    const a = out[(h + 23) % 24], b = out[(h + 1) % 24];
    out[h] = a !== null && b !== null ? (a + b) / 2 : (a !== null ? a : b);
  }
  return out.map(function (v) { return Math.round(v * 10) / 10; });
}

/** Lägger in kompletta dygn från de sparade priserna i historiken och hämtar saknade dygn (högst 3 per gång). */
function syncPriceHist_(area, now) {
  const ph = getJson_('ph_' + area, { d: {} });
  const pc = readPrices_(area);
  const today = dayKey_(now);
  if (pc && pc.days) Object.keys(pc.days).forEach(function (k) {
    if (ph.d[k]) return;
    const l = pc.list.filter(function (x) { return dayKey_(x[0]) === k; });
    if (l.length >= 23) ph.d[k] = to24_(l);
  });
  let fetched = 0;
  for (let i = 1; i <= FC_HIST_DAYS_ && fetched < 3; i++) {
    const k = dayAdd_(today, -i);
    if (ph.d[k]) continue;
    fetched++;
    try { const raw = fetchPriceDay_(area, k); if (raw) ph.d[k] = to24_(validDay_(raw, k)); }
    catch (e) { /* försöker igen nästa timme */ }
  }
  const keep = dayAdd_(today, -FC_HIST_DAYS_);
  Object.keys(ph.d).forEach(function (k) { if (k < keep) delete ph.d[k]; });
  setJson_('ph_' + area, ph);
  return ph;
}

/**
 * Väder (dygnsmedel) för 28 dygn bakåt och 7 framåt. Vid fel används senast hämtade.
 * Snålt mot Open-Meteo (som räknar långa perioder som flera anrop och delar gräns per serveradress):
 * hämtas var 3:e timme, bara 2 dygn bakåt när historiken redan finns sparad, och efter ett nekat
 * anrop väntar appen minst en timme. Vid "för många anrop" (429) görs ett nytt försök efter några sekunder.
 */
const WX_EVERY_MS_ = 3 * 60 * 60 * 1000;
const WX_RETRY_MS_ = 60 * 60 * 1000;
function weather_(area, now) {
  const old = getJson_('wx_' + area, null);
  if (old && now - old.at < WX_EVERY_MS_ - 5 * 60 * 1000) return old;
  if (old && old.failAt && now - old.failAt < WX_RETRY_MS_) return old;
  const today = dayKey_(now);
  let have = 0;
  if (old && old.d) for (let i = 1; i <= FC_HIST_DAYS_; i++) if (old.d[dayAdd_(today, -i)]) have++;
  const past = old && have >= FC_HIST_DAYS_ - 2 ? 2 : FC_HIST_DAYS_;
  const pts = FC_POINTS_[area] || FC_POINTS_.SE3;
  const url = WEATHER_URL_ + '?latitude=' + pts.map(function (p) { return p[0]; }).join(',') +
    '&longitude=' + pts.map(function (p) { return p[1]; }).join(',') +
    '&hourly=temperature_2m,wind_speed_10m,wind_speed_80m&wind_speed_unit=ms&past_days=' + past +
    '&forecast_days=8&timezone=Europe%2FStockholm';
  try {
    const get = function () { return UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { Accept: 'application/json' } }); };
    let r = get();
    if (r.getResponseCode() === 429 || r.getResponseCode() >= 500) { Utilities.sleep(4000); r = get(); }
    if (r.getResponseCode() !== 200) throw new Error(r.getResponseCode() === 429 ? 'Open-Meteo är tillfälligt överbelastat' : 'Open-Meteo svarade ' + r.getResponseCode());
    let j = JSON.parse(r.getContentText());
    if (!Array.isArray(j)) j = [j];
    const acc = {};
    j.forEach(function (loc) {
      const hr = loc && loc.hourly;
      if (!hr || !Array.isArray(hr.time)) return;
      const wind = (hr.wind_speed_80m && hr.wind_speed_80m.some(function (v) { return v !== null; })) ? hr.wind_speed_80m : hr.wind_speed_10m;
      hr.time.forEach(function (t, i) {
        const k = String(t).slice(0, 10), T = hr.temperature_2m && hr.temperature_2m[i], W = wind && wind[i];
        if (T === null || T === undefined || W === null || W === undefined) return;
        const a = acc[k] = acc[k] || [0, 0, 0];
        a[0] += Number(T); a[1] += Number(W); a[2]++;
      });
    });
    const d = {};
    Object.keys(acc).forEach(function (k) {
      if (acc[k][2] >= 12 * j.length) d[k] = [Math.round(acc[k][0] / acc[k][2] * 10) / 10, Math.round(acc[k][1] / acc[k][2] * 10) / 10];
    });
    if (!Object.keys(d).length) throw new Error('Open-Meteo gav inga värden');
    // Slå ihop med sparad historik (nya värden vinner), behåll 28 dygn bakåt.
    const keep = dayAdd_(today, -FC_HIST_DAYS_);
    const all = {};
    if (old && old.d) Object.keys(old.d).forEach(function (k) { if (k >= keep && k < today) all[k] = old.d[k]; });
    Object.keys(d).forEach(function (k) { if (k >= keep) all[k] = d[k]; });
    const wx = { at: now, d: all };
    setJson_('wx_' + area, wx);
    return wx;
  } catch (e) {
    const err = cleanErr_(e);
    if (old) { old.failAt = now; old.err = err; setJson_('wx_' + area, old); return old; }
    setJson_('wx_' + area, { at: 0, d: {}, failAt: now, err: err });
    return { at: 0, d: {}, err: err };
  }
}

function emptyModel_() {
  const z = []; for (let h = 0; h < 24; h++) z.push(0);
  return { at: 0, ym: 0, Tm: 0, Wm: 0, bt: 0, bw: 0, n: 0, bh: z, bT: [0, 0, 0, 0, 0, 0], sd: [0, 0, 0, 0, 0, 0, 0], sdn: [0, 0, 0, 0, 0, 0, 0], ev: [] };
}

/**
 * Räknar om modellen från historiken: nivå (vägt snitt), hur mycket temperatur och vind påverkar
 * dygnets snittpris (vägd regression, nya dygn väger tyngre) och dygnsformen (vardag/helg).
 */
function calibrate_(m, ph, wx, today) {
  const days = Object.keys(ph.d).filter(function (k) { return k <= dayAdd_(today, 1); }).sort();
  const rows = [];
  days.forEach(function (k) {
    const p = ph.d[k], age = dayDiff_(k, today);
    const y = p.reduce(function (a, b) { return a + b; }, 0) / 24;
    rows.push({ k: k, y0: y, y: y, off: offDay_(k), w: Math.pow(0.5, Math.max(0, age) / FC_HALF_LEVEL_), x: wx.d[k] });
  });
  if (!rows.length) return null;
  // Nivå, temperatur och vind räknas för en vardag; helg/röd dag får en egen inlärd nivåskillnad (bo).
  // Några varv: anpassa, räkna skillnaden helg − vardag i det som blir kvar, anpassa igen.
  m.bo = 0;
  const wr = rows.filter(function (r) { return r.x; });
  for (let it = 0; it < 3; it++) {
    rows.forEach(function (r) { r.y = r.y0 - (r.off ? m.bo : 0); });
    let sw = 0, sy = 0;
    rows.forEach(function (r) { sw += r.w; sy += r.w * r.y; });
    m.ym = sy / sw;
    m.bt = 0; m.bw = 0; m.Tm = 0; m.Wm = 0;
    if (wr.length >= 5) {
      let s = 0, st = 0, sW = 0, sY = 0;
      wr.forEach(function (r) { s += r.w; st += r.w * r.x[0]; sW += r.w * r.x[1]; sY += r.w * r.y; });
      const Tm = st / s, Wm = sW / s, Ym = sY / s;
      let Stt = 0, Sww = 0, Stw = 0, Sty = 0, Swy = 0;
      wr.forEach(function (r) {
        const t = r.x[0] - Tm, w = r.x[1] - Wm, y = r.y - Ym;
        Stt += r.w * t * t; Sww += r.w * w * w; Stw += r.w * t * w; Sty += r.w * t * y; Swy += r.w * w * y;
      });
      // Ridge: lite dämpning så att få dygn inte ger orimliga samband.
      const a = Stt * 1.15 + s * 0.5, d = Sww * 1.15 + s * 0.5, det = a * d - Stw * Stw;
      if (det > 0) {
        m.bt = Math.max(-25, Math.min(8, (d * Sty - Stw * Swy) / det));
        m.bw = Math.max(-20, Math.min(5, (a * Swy - Stw * Sty) / det));
      }
      m.Tm = Tm; m.Wm = Wm; m.ym = Ym;
    }
    // Kvarvarande fel för helg/röda dagar jämfört med vardagar. Få dygn → dras mot 0 (pseudovikt 1).
    let so = 0, wo = 0, sv = 0, wv = 0;
    rows.forEach(function (r) {
      const pred = m.ym + (wr.length >= 5 && r.x ? m.bt * (r.x[0] - m.Tm) + m.bw * (r.x[1] - m.Wm) : 0);
      const res = r.y0 - pred;
      if (r.off) { so += r.w * res; wo += r.w; } else { sv += r.w * res; wv += r.w; }
    });
    m.bo = Math.max(-60, Math.min(15, so / (wo + 1) - sv / (wv + 1)));
  }
  m.bo = Math.round(m.bo * 10) / 10;
  // Dygnsform: avvikelse från dygnets snitt per timme, vardag och helg för sig.
  m.shape = {};
  [false, true].forEach(function (we) {
    const acc = [], ws = [];
    for (let h = 0; h < 24; h++) { acc[h] = 0; ws[h] = 0; }
    days.filter(function (k) { return offDay_(k) === we && dayDiff_(k, today) <= (we ? FC_HIST_DAYS_ : FC_SHAPE_DAYS_); }).forEach(function (k) {
      const p = ph.d[k], mean = p.reduce(function (a, b) { return a + b; }, 0) / 24;
      const w = Math.pow(0.5, Math.max(0, dayDiff_(k, today)) / FC_HALF_SHAPE_);
      p.forEach(function (v, h) { acc[h] += w * (v - mean); ws[h] += w; });
    });
    m.shape[we ? 'we' : 'wd'] = ws[0] ? acc.map(function (v, h) { return Math.round(v / ws[h] * 10) / 10; }) : null;
  });
  if (!m.shape.wd) m.shape.wd = m.shape.we;
  if (!m.shape.we) m.shape.we = m.shape.wd;
  m.n = rows.length; m.nw = wr.length; m.at = Date.now();
  return m;
}

/** Gissat pris (öre exkl. moms) per timme för ett dygn. */
function predictDay_(m, wx, k) {
  const x = wx.d[k];
  let lvl = m.ym;
  if (x && m.nw >= 5) lvl += m.bt * (x[0] - m.Tm) + m.bw * (x[1] - m.Wm);
  const off = offDay_(k);
  if (off) lvl += m.bo || 0;
  const shape = (off ? m.shape.we : m.shape.wd) || [];
  const tb = x ? m.bT[tBucket_(x[0])] || 0 : 0;
  const out = [];
  for (let h = 0; h < 24; h++) out.push(Math.round((lvl + (shape[h] || 0) + (m.bh[h] || 0) + tb) * 10) / 10);
  return out;
}

/** Förväntat fel (öre) för en gissning så här många dygn fram – lärt av tidigare fel, annars en försiktig start. */
function sdFor_(m, lead) {
  const prior = 6 + Math.abs(m.ym) * (0.12 + 0.05 * lead);
  const n = m.sdn[lead] || 0;
  if (!n) return prior;
  const w = Math.min(1, n / 5);
  return w * m.sd[lead] + (1 - w) * prior;
}

/**
 * Jämför sparade gissningar med verkliga priser för dygn som blivit kända. Uppdaterar
 * felstatistik per vecka, förväntat fel per antal dygn fram och de systematiska rättningarna
 * (per timme och per temperaturklass). Nya fel väger tyngre än gamla.
 */
function evaluate_(m, ph, wx, fs, fe) {
  Object.keys(ph.d).sort().forEach(function (k) {
    if (m.ev.indexOf(k) >= 0) return;
    const act = ph.d[k];
    const hits = fs.map(function (s) { return { lead: dayDiff_(s.s, k), s: s }; })
      .filter(function (x) { return x.lead >= 1 && x.lead <= 6 && x.s.p[x.lead - 1]; });
    if (!hits.length) return;
    const mean = []; for (let h = 0; h < 24; h++) mean[h] = 0;
    let wsum = 0;
    const wk = weekKey_(k);
    const row = fe[wk] = fe[wk] || [[0, 0], [0, 0], [0, 0]];
    hits.forEach(function (x) {
      const p = x.s.p[x.lead - 1];
      let abs = 0, sq = 0;
      for (let h = 0; h < 24; h++) { const e = act[h] - p[h]; abs += Math.abs(e); sq += e * e; }
      const g = Math.floor((x.lead - 1) / 2);
      row[g][0] = Math.round((row[g][0] + abs / 24) * 10) / 10; row[g][1]++;
      const rms = Math.sqrt(sq / 24), n = m.sdn[x.lead] || 0;
      m.sd[x.lead] = n ? m.sd[x.lead] * 0.8 + rms * 0.2 : rms;
      m.sdn[x.lead] = n + 1;
      const w = 1 / x.lead;   // närmare gissningar säger mest om systematiska fel
      for (let h = 0; h < 24; h++) mean[h] += w * (act[h] - p[h]);
      wsum += w;
    });
    const clamp = function (v) { return Math.max(-80, Math.min(80, v)); };
    let dayErr = 0;
    for (let h = 0; h < 24; h++) { mean[h] /= wsum; dayErr += mean[h] / 24; }
    // Timvis rättning tar formfelet, temperaturklassen tar nivåfelet.
    for (let h = 0; h < 24; h++) m.bh[h] = Math.round(clamp(m.bh[h] + 0.25 * (mean[h] - dayErr)) * 10) / 10;
    const x = wx.d[k];
    if (x) { const b = tBucket_(x[0]); m.bT[b] = Math.round(clamp((m.bT[b] || 0) + 0.2 * dayErr) * 10) / 10; }
    m.ev.push(k);
  });
  m.ev = m.ev.sort().slice(-40);
  const weeks = Object.keys(fe).sort();
  while (weeks.length > 26) delete fe[weeks.shift()];
}

/** Räknar om gissningen för ett elområde. Körs högst en gång i timmen. */
function updateForecast_(area, now) {
  const today = dayKey_(now);
  const ph = syncPriceHist_(area, now);
  let wx, wx2 = null;
  if (fc2Uses_(area)) { loadFcHistory_(now); const w = weatherSE3_(now); wx = w.wx; wx2 = w.wx2; }
  else wx = weather_(area, now);
  const m = Object.assign(emptyModel_(), getJson_('fm_' + area, {}));
  const fs = getJson_('fs_' + area, []);
  const fe = getJson_('fe_' + area, {});
  evaluate_(m, ph, wx, fs, fe);
  if (wx2) { try { updateForecast2_(now, ph, wx2); } catch (e) { setJson_('fc2_SE3', Object.assign(getJson_('fc2_SE3', { p: {} }), { at: now, err: cleanErr_(e) })); } }
  if (!calibrate_(m, ph, wx, today)) {
    setJson_('fc_' + area, { at: now, from: today, p: {}, err: 'Väntar på prishistorik', miss: 1, key: fcKey_(area, now) });
    return;
  }
  const p = {};
  for (let i = 0; i < FC_DAYS_; i++) { const k = dayAdd_(today, i); p[k] = predictDay_(m, wx, k); }
  // Spara dagens gissning (före kl. 13, innan morgondagens priser är kända) för att jämföra senare.
  if (!fs.some(function (s) { return s.s === today; }) && hourOf_(now) < 13) {
    const snap = { s: today, p: [] };
    for (let i = 1; i <= 6; i++) snap.p.push(p[dayAdd_(today, i)].map(Math.round));
    fs.push(snap);
  }
  while (fs.length > 7) fs.shift();
  const sd = [0]; for (let l = 1; l <= 6; l++) sd.push(Math.round(Math.max(sdFor_(m, l), sd[l - 1]) * 10) / 10);   // aldrig smalare längre fram
  setJson_('fm_' + area, m);
  setJson_('fs_' + area, fs);
  setJson_('fe_' + area, fe);
  // Saknas prishistorik (första timmarna efter installation) räknas det om vid nästa körning i stället för om en timme.
  let miss = 0; for (let i = 1; i <= FC_HIST_DAYS_; i++) if (!ph.d[dayAdd_(today, -i)]) miss++;
  const old = getJson_('fc_' + area, null);
  const miss2 = wx2 ? (getJson_('fc2_SE3', {}).miss || 0) : 0;
  const tries = (miss + miss2) && old && old.from === today ? (old.tries || 0) + 1 : 0;
  const wxOld = wx.err && (!wx.at || now - wx.at > 6 * 60 * 60 * 1000);   // ett enstaka nekat anrop syns inte
  const wxNote = !wxOld ? '' : wx.at ? wx.err + ' – väder från ' + fmtWhen_(wx.at) + ' används.' : wx.err;
  setJson_('fc_' + area, { at: now, from: today, p: p, sd: sd, wxAt: wx.at, err: wxNote, miss: miss + miss2, tries: tries, key: fcKey_(area, now) });
}

/** Det som avgör om gissningen behöver räknas om: senaste kända prisdygn, väderhämtning och datum. */
function fcKey_(area, now) {
  const pc = readPrices_(area);
  const last = pc && pc.days ? Object.keys(pc.days).sort().pop() : '';
  const wx = getJson_('wx_' + area, null);
  return dayKey_(now) + '|' + last + '|' + (wx ? wx.at : 0) + '|' + APP_VERSION;
}
function weatherDue_(area, now) {
  const wx = getJson_('wx_' + area, null);
  if (!wx) return true;
  if (fc2Uses_(area) && wx.failAt && wx.failAt > wx.at) return now >= (wx.next || wx.failAt + WX_RETRY_MS_);
  if (wx.failAt && wx.failAt > wx.at) return now - wx.failAt >= WX_RETRY_MS_;
  return now - wx.at >= WX_EVERY_MS_ - 5 * 60 * 1000;
}

/** Från triggern: uppdatera ett elområde per körning, högst en gång i timmen var. Fel stoppar aldrig automatiken. */
function forecastTick_() {
  const now = Date.now();
  const areas = [];
  houses_().forEach(function (h) { const a = houseCfg_(h.id).area; if (areas.indexOf(a) < 0) areas.push(a); });
  for (let i = 0; i < areas.length; i++) {
    const fc = getJson_('fc_' + areas[i], null);
    const filling = fc && fc.miss && (fc.tries || 0) < 30;   // fyller på historiken i små omgångar (högst 30 per dygn)
    const changed = !fc || fc.from !== dayKey_(now) || fc.key !== fcKey_(areas[i], now) || weatherDue_(areas[i], now);
    if (!changed && !(filling && now - fc.at >= 4 * 60 * 1000)) continue;
    try { updateForecast_(areas[i], now); }
    catch (e) { setJson_('fc_' + areas[i], Object.assign(fc || { p: {} }, { at: now, err: cleanErr_(e) })); }
    return;   // ett område per körning
  }
}

/* ---------- Prisgissning, modell 2 (ren funktion: samma kod i appen och i backtesten) ----------
 * hist: { 'yyyy-MM-dd': { y: dygnsmedel öre, h: [24 öre] (bara senaste 28 dygnen behövs), x: { variabel: värde } } } t.o.m. dag D
 * fut:  { dag: { x: {...} } } för D+1 … D+6, med väder och kraftdata som de är kända dag D
 * opt:  vilka delar som används (sätts fast i appen efter backtesten)
 * Returnerar { dag: [24 öre exkl. moms] }. Styr aldrig pumpen. */
function fc2Mid_(k) { return Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)); }
function fc2Add_(k, n) { return new Date(fc2Mid_(k) + n * 864e5).toISOString().slice(0, 10); }
function fc2Diff_(a, b) { return Math.round((fc2Mid_(b) - fc2Mid_(a)) / 864e5); }
/** Mellandagar (27–30 dec, vardagar) och klämdagar (vardag mellan röd dag och helg). */
function fc2Kind_(k) {
  const off = offDay_(k);
  if (off) return 'off';
  const md = k.slice(5);
  if (md >= '12-27' && md <= '12-30') return 'mellan';
  if (md >= '01-02' && md <= '01-05') return 'mellan';
  if ((holiday_(fc2Add_(k, -1)) && isWeekend_(fc2Add_(k, 1))) || (holiday_(fc2Add_(k, 1)) && isWeekend_(fc2Add_(k, -1)))) return 'klam';
  return 'wd';
}
/** Vägd ridge-regression. rows: [{ w, y, x: [..] }]. Returnerar { b0, b: [..], mu: [..], sd: [..] }. */
function fc2Ridge_(rows, nx, lambda) {
  let sw = 0; const mu = [], sd = [];
  for (let j = 0; j < nx; j++) { mu[j] = 0; sd[j] = 0; }
  let my = 0;
  rows.forEach(function (r) { sw += r.w; my += r.w * r.y; for (let j = 0; j < nx; j++) mu[j] += r.w * r.x[j]; });
  my /= sw; for (let j = 0; j < nx; j++) mu[j] /= sw;
  rows.forEach(function (r) { for (let j = 0; j < nx; j++) sd[j] += r.w * Math.pow(r.x[j] - mu[j], 2); });
  for (let j = 0; j < nx; j++) sd[j] = Math.sqrt(sd[j] / sw) || 1;
  // Normalekvationer (X'WX + λI) b = X'Wy på standardiserade variabler.
  const A = [], c = [];
  for (let i = 0; i < nx; i++) { A[i] = []; for (let j = 0; j < nx; j++) A[i][j] = 0; c[i] = 0; }
  rows.forEach(function (r) {
    const z = []; for (let j = 0; j < nx; j++) z[j] = (r.x[j] - mu[j]) / sd[j];
    for (let i = 0; i < nx; i++) { c[i] += r.w * z[i] * (r.y - my); for (let j = 0; j < nx; j++) A[i][j] += r.w * z[i] * z[j]; }
  });
  for (let i = 0; i < nx; i++) A[i][i] += lambda * sw;
  // Gauss-eliminering.
  const b = c.slice(), M = A.map(function (row) { return row.slice(); });
  for (let i = 0; i < nx; i++) {
    let p = i; for (let r = i + 1; r < nx; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    const t = M[i]; M[i] = M[p]; M[p] = t; const tb = b[i]; b[i] = b[p]; b[p] = tb;
    if (Math.abs(M[i][i]) < 1e-12) continue;
    for (let r = i + 1; r < nx; r++) { const f = M[r][i] / M[i][i]; for (let k = i; k < nx; k++) M[r][k] -= f * M[i][k]; b[r] -= f * b[i]; }
  }
  const x = []; for (let i = nx - 1; i >= 0; i--) { let s = b[i]; for (let k = i + 1; k < nx; k++) s -= M[i][k] * x[k]; x[i] = Math.abs(M[i][i]) < 1e-12 ? 0 : s / M[i][i]; }
  return { b0: my, b: x, mu: mu, sd: sd };
}
function fc2Lin_(fit, xs) { let v = fit.b0; for (let j = 0; j < xs.length; j++) v += fit.b[j] * (xs[j] - fit.mu[j]) / fit.sd[j]; return v; }
function fc2Feats_(rec, k, opt) {
  const x = rec.x || {}, kind = fc2Kind_(k), out = [];
  opt.vars.forEach(function (v) { out.push(x[v] === undefined || x[v] === null ? NaN : x[v]); });
  // Mellandagar räknas som en andel av helgavdraget (opt.mellanFrac, 0–1).
  out.push(kind === 'off' ? 1 : kind === 'mellan' && opt.mellanFrac ? opt.mellanFrac : 0);
  if (opt.mellan) { out.push(kind === 'mellan' ? 1 : 0); out.push(kind === 'klam' ? 1 : 0); }
  return out;
}
/** Nivåmodell tränad på dygn t.o.m. D: vägd ridge (väder + helg), vind ≤ 0, nivån med egen halveringstid. */
function fc2Fit_(hist, D, opt, info) {
  const days = Object.keys(hist).filter(function (k) { return k <= D && fc2Diff_(k, D) < opt.histDays; }).sort();
  let rows = [];
  days.forEach(function (k) {
    const f = fc2Feats_(hist[k], k, opt);
    if (f.some(function (v) { return !isFinite(v); })) return;
    rows.push({ k: k, y: hist[k].y, x: f, w0: Math.pow(0.5, fc2Diff_(k, D) / opt.half) });
  });
  if (rows.length < 7) return null;
  const nx = rows[0].x.length;
  rows.forEach(function (r) { r.w = r.w0; });
  let fit = fc2Ridge_(rows, nx, opt.lambda);
  // Vind får aldrig höja priset: ett positivt vindsamband sätts till 0 och de övriga räknas om.
  const nonPos = (opt.nonPos || []).map(function (v) { return opt.vars.indexOf(v); }).filter(function (j) { return j >= 0; });
  const zeroed = [];
  for (let it = 0; it < nonPos.length; it++) {
    const bad = nonPos.filter(function (j) { return zeroed.indexOf(j) < 0 && fit.b[j] > 0; });
    if (!bad.length) break;
    bad.forEach(function (j) { zeroed.push(j); });
    rows.forEach(function (r) { if (!r.x0) r.x0 = r.x; r.x = r.x0.map(function (v, j) { return zeroed.indexOf(j) >= 0 ? 0 : v; }); });
    fit = fc2Ridge_(rows, nx, opt.lambda);
  }
  if (opt.robust) {
    for (let it = 0; it < 2; it++) {
      const res = rows.map(function (r) { return Math.abs(r.y - fc2Lin_(fit, r.x)); }).sort(function (a, b) { return a - b; });
      const c = Math.max(5, 1.5 * res[Math.floor(res.length / 2)] / 0.6745);
      rows.forEach(function (r) { const e = Math.abs(r.y - fc2Lin_(fit, r.x)); r.w = r.w0 * (e <= c ? 1 : c / e); });
      fit = fc2Ridge_(rows, nx, opt.lambda);
    }
  }
  // Prisnivån kan följa senaste veckorna snabbare än vädersambanden (egen halveringstid).
  if (opt.halfLvl && opt.halfLvl !== opt.half) {
    let sw = 0, s = 0;
    rows.forEach(function (r) { const w = Math.pow(0.5, fc2Diff_(r.k, D) / opt.halfLvl); sw += w; s += w * (r.y - (fc2Lin_(fit, r.x) - fit.b0)); });
    fit.b0 = s / sw;
  }
  if (info) { info.fit = fit; info.n = rows.length; info.zeroed = zeroed.map(function (j) { return opt.vars[j]; }); }
  return { fit: fit, days: days, zeroed: zeroed };
}
/** Nivå för dygn k. Saknade variabler: senast kända värde (dygn D), annars medel. Returnerar [nivå, saknas väder]. */
function fc2Level_(m, rec, k, D, hist, opt) {
  const f = fc2Feats_(rec || { x: {} }, k, opt).map(function (v, j) { return m.zeroed.indexOf(j) >= 0 ? 0 : v; });
  let miss = false;
  for (let j = 0; j < opt.vars.length; j++) if (!isFinite(f[j])) {
    miss = true;
    const last = fc2Feats_(hist[D] || { x: {} }, D, opt)[j];
    f[j] = m.zeroed.indexOf(j) >= 0 ? 0 : isFinite(last) ? last : m.fit.mu[j];
  }
  return [fc2Lin_(m.fit, f), miss];
}
/** Fel (verkligt − gissat dygnsmedel) för dygn t, gissat med en modell tränad t.o.m. dygnet före. */
function fc2Hind_(hist, t, opt) {
  if (!hist[t]) return null;
  const m = fc2Fit_(hist, fc2Add_(t, -1), opt);
  if (!m) return null;
  const f = fc2Feats_(hist[t], t, opt);
  if (f.some(function (v) { return !isFinite(v); })) return null;
  return hist[t].y - fc2Level_(m, hist[t], t, fc2Add_(t, -1), hist, opt)[0];
}
function fc2Predict_(hist, fut, D, opt, info) {
  const m = fc2Fit_(hist, D, opt, info);
  if (!m) return null;
  const days = m.days;
  // Dygnsankare: senaste kända dygnets fel (modell tränad t.o.m. dygnet före) * a^dagar.
  let anchor = 0;
  if (opt.anchorA > 0) { const e = fc2Hind_(hist, D, opt); if (e !== null) anchor = e; }
  // Löpande rättning: andel av medelfelet för de senaste N dygnens gissningar.
  let bias = 0;
  if (opt.biasK > 0 && opt.biasN > 0) {
    let s = 0, n = 0;
    for (let j = 0; j < opt.biasN; j++) { const e = fc2Hind_(hist, fc2Add_(D, -j), opt); if (e !== null) { s += e; n++; } }
    if (n) bias = opt.biasK * s / n;
  }
  if (info) { info.anchor = anchor; info.bias = bias; }
  // Senaste kända dygnets fel med den gamla metoden (i urvalet; behålls avstängd).
  let lastErr = 0;
  if (opt.arF > 0 && hist[D]) lastErr = hist[D].y - fc2Level_(m, hist[D], D, D, hist, opt)[0];
  // Dygnsform: avvikelse från dygnets medel per timme, vardag och helg/röd dag för sig.
  const shape = { wd: null, off: null };
  ['wd', 'off'].forEach(function (cls) {
    const acc = [], ws = [];
    for (let h = 0; h < 24; h++) { acc[h] = 0; ws[h] = 0; }
    days.forEach(function (k) {
      const r = hist[k], age = fc2Diff_(k, D);
      if (!r.h || (offDay_(k) ? 'off' : 'wd') !== cls || age >= (cls === 'off' ? opt.shapeDaysOff : opt.shapeDays)) return;
      const w = Math.pow(0.5, age / opt.halfShape);
      const ref = opt.scaleShape ? Math.max(r.y, opt.floor) : 1;
      r.h.forEach(function (v, h) { acc[h] += w * (v - r.y) / ref; ws[h] += w; });
    });
    if (ws[0]) shape[cls] = acc.map(function (v, h) { return v / ws[h]; });
  });
  if (!shape.wd) shape.wd = shape.off; if (!shape.off) shape.off = shape.wd;
  if (!shape.wd) return null;
  const hrs = [], missing = [];
  for (let l = 1; l <= 6; l++) {
    const k = fc2Add_(D, l), lv = fc2Level_(m, fut[k], k, D, hist, opt);
    if (lv[1]) missing.push(k);
    const lvl = lv[0] + lastErr * Math.pow(opt.arF || 0, l) + anchor * Math.pow(opt.anchorA || 0, l) + bias;
    const s = offDay_(k) ? shape.off : shape.wd, ref = opt.scaleShape ? Math.max(lvl, opt.floor) : 1;
    for (let h = 0; h < 24; h++) hrs.push(lvl + s[h] * ref);
  }
  // Timankare: skillnaden mot sista kända timmen läggs på och klingar av över dygnsgränserna.
  const lastH = hist[D] && hist[D].h ? hist[D].h[23] : null;
  if (opt.hourG > 0 && lastH !== null) {
    let diff;
    if (opt.hourMode === 'resid') { const lvD = fc2Level_(m, hist[D], D, fc2Add_(D, -1), hist, opt)[0]; diff = lastH - (lvD + (offDay_(D) ? shape.off : shape.wd)[23]); }
    else diff = lastH - hrs[0];
    for (let t = 0; t < hrs.length; t++) hrs[t] += opt.hourG * diff * Math.exp(-(t + (opt.hourMode === 'resid' ? 1 : 0)) / opt.hourT);
  }
  // Inga språng 23→00 mellan gissade dygn som är större än vad som är vanligt i verkliga priser.
  if (opt.jumpCap) {
    const js = [];
    days.forEach(function (k) { const p = hist[fc2Add_(k, -1)]; if (hist[k].h && p && p.h) js.push(Math.abs(hist[k].h[0] - p.h[23])); });
    if (js.length >= 7) {
      js.sort(function (a, b) { return a - b; });
      const cap = js[Math.floor(js.length * 0.9)];
      for (let l = 1; l < 6; l++) {
        const i0 = l * 24, j = hrs[i0] - hrs[i0 - 1];
        if (Math.abs(j) <= cap) continue;
        const c = (j > 0 ? cap : -cap) - j;
        for (let h = 0; h < 24; h++) { const w = Math.exp(-h / 4) / 2; hrs[i0 + h] += c * w; hrs[i0 - 1 - h] -= c * w; }
      }
    }
  }
  const out = {};
  for (let l = 1; l <= 6; l++) out[fc2Add_(D, l)] = hrs.slice((l - 1) * 24, l * 24).map(function (v) { return Math.round(v * 10) / 10; });
  if (info) info.missing = missing;
  return out;
}

/* ---------- Modell 2 i drift (SE3) ----------
 * Testad bakåt på 20 veckor (se app/fc_se3.json). Används bara för SE3; andra elområden har den gamla modellen.
 * Den gamla modellen räknas vidare vid sidan om för jämförelse (och för att "Återställ förra versionen" ska fungera).
 * Nya egenskaper: py_SE3 (dygnsmedel 90 d), wx2_SE3 (väder 90 d + prognos), fc2_SE3 (gissning), fs2_SE3 (sparade
 * gissningar), fl_SE3 (skarp uppföljning), fv_SE3 (graf gissat/verkligt), bt_SE3 (resultat från testet bakåt), fh_SE3. */
const FC2_AREA_ = 'SE3';
const FC2_OPT_ = { vars: ['tS', 'wS', 'wN', 'wDE'], histDays: 90, half: 20, lambda: 0.15, robust: false, arF: 0,
  shapeDays: 14, shapeDaysOff: 28, halfShape: 5, scaleShape: false, floor: 20, mellan: false,
  // Vind får aldrig höja priset (2.7.1). Mellandagar = halva helgavdraget: jularna 2022–2025 gav andelen
  // 1,12 / 0,36 / 1,22 / 0,53 efter hänsyn till temperatur och vind – för spretigt, därför 0,5.
  nonPos: ['wS', 'wN', 'wDE'], mellanFrac: 0.5,
  // 2.7.2 (valt på de 16 veckorna före slutprovet): timankare g=1, T=12 timmar och spärr mot språng vid midnatt.
  // Testade utan att tas med (under 1 % skillnad ovanpå dessa): dygnsankare, löpande rättning, kortare halveringstid.
  hourG: 1, hourT: 12, hourMode: 'jump', jumpCap: true };
// Orter: Stockholm (temperatur), Göteborg och Karlstad (vind 80 m, och temperatur för gamla modellen),
// Sundsvall (vind 100 m), nordvästra Tyskland (vind 100 m). De tre första är också gamla modellens orter.
const FC2_LOCS_ = [[59.33, 18.07], [57.71, 11.97], [59.38, 13.50], [62.39, 17.31], [54.00, 9.00]];
const FC2_HIST_URL_ = 'app/fc_se3.json';

function fc2Uses_(area) { return area === FC2_AREA_; }

/** Väntetid efter nekade väderanrop (SE3): 10, 20, 40 minuter, sedan varje timme. */
function wxWait_(fails) { return ([10, 20, 40][fails - 1] || 60) * 60 * 1000; }

/** Hämtar Open-Meteo för SE3:s orter. range: { past, days } eller { start, end }. Returnerar { d, d2 } eller kastar. */
function fetchWxSE3_(range) {
  const url = WEATHER_URL_ + '?latitude=' + FC2_LOCS_.map(function (p) { return p[0]; }).join(',') +
    '&longitude=' + FC2_LOCS_.map(function (p) { return p[1]; }).join(',') +
    '&hourly=temperature_2m,wind_speed_10m,wind_speed_80m,wind_speed_100m&wind_speed_unit=ms' +
    (range.start ? '&start_date=' + range.start + '&end_date=' + range.end : '&past_days=' + range.past + '&forecast_days=' + range.days) +
    '&timezone=Europe%2FStockholm';
  const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { Accept: 'application/json' } });
  if (r.getResponseCode() !== 200) throw new Error(r.getResponseCode() === 429 ? 'Open-Meteo nekade anropet (för många anrop just nu)' : 'Open-Meteo svarade ' + r.getResponseCode());
  const j = JSON.parse(r.getContentText());
  if (!Array.isArray(j) || j.length !== FC2_LOCS_.length) throw new Error('Open-Meteo gav ett oväntat svar');
  const day = function (loc, v) {
    const hr = loc.hourly, acc = {};
    if (!hr || !Array.isArray(hr.time) || !hr[v]) return acc;
    hr.time.forEach(function (t, i) { const x = hr[v][i]; if (x === null || x === undefined) return; const k = String(t).slice(0, 10); const a = acc[k] = acc[k] || [0, 0]; a[0] += Number(x); a[1]++; });
    Object.keys(acc).forEach(function (k) { acc[k] = acc[k][1] >= 12 ? acc[k][0] / acc[k][1] : null; });
    return acc;
  };
  const r1 = function (v) { return v === null || v === undefined || !isFinite(v) ? null : Math.round(v * 10) / 10; };
  const T = [0, 1, 2].map(function (i) { return day(j[i], 'temperature_2m'); });
  const W80 = [0, 1, 2].map(function (i) { const a = day(j[i], 'wind_speed_80m'); return Object.keys(a).length ? a : day(j[i], 'wind_speed_10m'); });
  const wN = day(j[3], 'wind_speed_100m'), wDE = day(j[4], 'wind_speed_100m');
  const d = {}, d2 = {};
  Object.keys(T[0]).forEach(function (k) {
    const t3 = T.map(function (a) { return a[k]; }), w3 = W80.map(function (a) { return a[k]; });
    const ok = function (v) { return v !== null && v !== undefined; };
    if (t3.every(ok) && w3.every(ok)) d[k] = [r1((t3[0] + t3[1] + t3[2]) / 3), r1((w3[0] + w3[1] + w3[2]) / 3)];
    const x = [r1(T[0][k]), r1(ok(W80[1][k]) && ok(W80[2][k]) ? (W80[1][k] + W80[2][k]) / 2 : null), r1(wN[k]), r1(wDE[k])];
    if (x.every(function (v) { return v !== null; })) d2[k] = x;
  });
  if (!Object.keys(d2).length) throw new Error('Open-Meteo gav inga värden');
  return { d: d, d2: d2 };
}

/** Väder för SE3: först framtida väder i ett litet anrop, sedan bara saknade historiska dygn. */
function weatherSE3_(now) {
  const old = getJson_('wx_SE3', null), old2 = getJson_('wx2_SE3', { at: 0, d: {} });
  if (!weatherDue_('SE3', now)) return { wx: old, wx2: old2 };
  const today = dayKey_(now);
  const merge = function (prev, nw, days) {
    const keep = dayAdd_(today, -days), all = {};
    if (prev) Object.keys(prev).forEach(function (k) { if (k >= keep) all[k] = prev[k]; });
    Object.keys(nw).forEach(function (k) { if (k >= keep) all[k] = nw[k]; });
    return all;
  };
  let wx, wx2;
  try {
    const f = fetchWxSE3_({ past: 1, days: 8 });
    wx = { at: now, d: merge(old && old.d, f.d, FC_HIST_DAYS_) };
    wx2 = { at: now, d: merge(old2.d, f.d2, FC2_OPT_.histDays + 2) };
  } catch (e) {
    // Senast hämtade prognos behålls; nytt försök efter 10, 20, 40 minuter och sedan varje timme.
    const o = old || { at: 0, d: {} };
    o.fails = (o.failAt && o.failAt > o.at ? o.fails || 0 : 0) + 1;
    o.failAt = now; o.next = now + wxWait_(o.fails); o.err = cleanErr_(e);
    setJson_('wx_SE3', o);
    return { wx: o, wx2: old2 };
  }
  // Historik: bara dygn som saknas (det mesta finns i fc_se3.json).
  const miss = [];
  for (let i = 2; i <= FC2_OPT_.histDays; i++) { const k = dayAdd_(today, -i); if (!wx2.d[k] || (i <= FC_HIST_DAYS_ && !wx.d[k])) miss.push(k); }
  if (miss.length && !(old && old.histFailAt && now - old.histFailAt < WX_EVERY_MS_ - 5 * 60 * 1000)) {
    try {
      const h = fetchWxSE3_({ start: miss[miss.length - 1], end: miss[0] });
      Object.keys(h.d2).forEach(function (k) { if (!wx2.d[k] && k < dayAdd_(today, -1)) wx2.d[k] = h.d2[k]; });
      Object.keys(h.d).forEach(function (k) { if (!wx.d[k] && k < dayAdd_(today, -1) && k >= dayAdd_(today, -FC_HIST_DAYS_)) wx.d[k] = h.d[k]; });
    } catch (e) { wx.histFailAt = now; }
  }
  setJson_('wx_SE3', wx); wx2.at = now; setJson_('wx2_SE3', wx2);
  return { wx: wx, wx2: wx2 };
}

/** Historik och testresultat från repot – hämtas EN gång så att modellen är färdigtränad direkt. */
function loadFcHistory_(now) {
  const fh = getJson_('fh_SE3', null);
  if (fh && (fh.ok || now - fh.failAt < 6 * 60 * 60 * 1000)) return;
  const c = cfg_();
  const url = 'https://raw.githubusercontent.com/' + c.githubRepo + '/' + (c.githubBranch || 'main') + '/' + FC2_HIST_URL_;
  try {
    const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) throw new Error('GitHub svarade ' + r.getResponseCode());
    const j = JSON.parse(r.getContentText());
    if (!j || j.area !== 'SE3' || !j.days || !j.bt) throw new Error('Ogiltig historikfil');
    const today = dayKey_(now);
    const py = getJson_('py_SE3', { d: {} }), wx2 = getJson_('wx2_SE3', { at: 0, d: {} }), ph = getJson_('ph_SE3', { d: {} });
    Object.keys(j.days).forEach(function (k) {
      const r0 = j.days[k];
      if (dayDiff_(k, today) > FC2_OPT_.histDays || k > today) return;
      if (py.d[k] === undefined) py.d[k] = r0.y;
      if (!wx2.d[k] && r0.x) wx2.d[k] = r0.x;
      if (r0.h && !ph.d[k] && dayDiff_(k, today) <= FC_HIST_DAYS_) ph.d[k] = r0.h;
    });
    setJson_('py_SE3', py); setJson_('wx2_SE3', wx2); setJson_('ph_SE3', ph);
    setJson_('bt_SE3', j.bt);
    setJson_('fh_SE3', { ok: true, at: now, until: j.until });
  } catch (e) {
    setJson_('fh_SE3', { ok: false, failAt: now, err: cleanErr_(e) });
  }
}

/** Dygnsmedel 90 dygn bakåt: från timhistoriken, och saknade dygn hämtas några i taget. */
function syncPriceMeans_(ph, now, noFetch) {
  const py = getJson_('py_SE3', { d: {} }), today = dayKey_(now);
  Object.keys(ph.d).forEach(function (k) { const a = ph.d[k]; py.d[k] = Math.round(a.reduce(function (x, y) { return x + y; }, 0) / a.length * 10) / 10; });
  let fetched = 0, miss = 0;
  for (let i = 1; i <= FC2_OPT_.histDays; i++) {
    const k = dayAdd_(today, -i);
    if (py.d[k] !== undefined) continue;
    miss++;
    if (fetched >= 4 || noFetch) continue;
    fetched++;
    try { const raw = fetchPriceDay_('SE3', k); if (raw) { const l = validDay_(raw, k); py.d[k] = Math.round(l.reduce(function (x, y) { return x + y[1]; }, 0) / l.length * 10) / 10; miss--; } }
    catch (e) { /* nästa gång */ }
  }
  const keep = dayAdd_(today, -FC2_OPT_.histDays - 1);
  Object.keys(py.d).forEach(function (k) { if (k < keep) delete py.d[k]; });
  setJson_('py_SE3', py);
  return { py: py, miss: miss };
}

function cheap4_(a) { return a.map(function (v, h) { return [v, h]; }).sort(function (x, y) { return x[0] - y[0] || x[1] - y[1]; }).slice(0, 4).map(function (x) { return x[1]; }); }
function mean24_(a) { return a.reduce(function (x, y) { return x + y; }, 0) / a.length; }

/** Skarp uppföljning: när ett dygns verkliga pris finns jämförs ny modell, gamla modellen och 7-dygnssnittet. */
function evaluateLive_(ph, fs2, fsOld) {
  const fl = getJson_('fl_SE3', { ev: [], w: {} }), fv = getJson_('fv_SE3', {});
  Object.keys(ph.d).sort().forEach(function (k) {
    if (fl.ev.indexOf(k) >= 0) return;
    const act = ph.d[k];
    let any = false;
    fs2.forEach(function (s) {
      const lead = dayDiff_(s.s, k);
      if (lead < 1 || lead > 6 || !s.p[lead - 1]) return;
      const p = s.p[lead - 1];
      const o = (fsOld.filter(function (x) { return x.s === s.s; })[0] || {}).p;
      const op = o && o[lead - 1];
      // 7-dygnssnittet som det var vid prognostillfället.
      let m7 = null; const days7 = []; for (let i = 0; i < 7; i++) { const d = ph.d[dayAdd_(s.s, -i)]; if (d) days7.push(d); }
      if (days7.length === 7) { m7 = []; for (let h = 0; h < 24; h++) m7.push(days7.reduce(function (x, d) { return x + d[h]; }, 0) / 7); }
      const ca = cheap4_(act);
      const score = function (q) { if (!q) return null; let ae = 0; for (let h = 0; h < 24; h++) ae += Math.abs(q[h] - act[h]); return [ae / 24, cheap4_(q).filter(function (h) { return ca.indexOf(h) >= 0; }).length]; };
      const wk = weekKey_(k), W = fl.w[wk] = fl.w[wk] || { n: [0, 0, 0], o: [0, 0, 0], m: [0, 0, 0], g: [[0, 0], [0, 0], [0, 0]] };
      [['n', score(p)], ['o', score(op)], ['m', score(m7)]].forEach(function (x) {
        if (!x[1]) return; const a = W[x[0]]; a[0] = Math.round((a[0] + x[1][0]) * 10) / 10; a[1] += x[1][1]; a[2]++;
      });
      const sc = score(p), g = Math.floor((lead - 1) / 2);
      // Medelfel med tecken (gissat − verkligt) per dygn, alla horisonter.
      fl.s = fl.s || {}; const sg = fl.s[k] = fl.s[k] || [0, 0];
      sg[0] = Math.round((sg[0] + mean24_(p) - mean24_(act)) * 10) / 10; sg[1]++;
      W.g[g][0] = Math.round((W.g[g][0] + sc[0]) * 10) / 10; W.g[g][1]++;
      if (lead === 1 || lead === 3 || lead === 5) { const row = fv[k] = fv[k] || [null, null, null, null]; row[(lead + 1) / 2] = Math.round(mean24_(p) * 10) / 10; }
      any = true;
    });
    if (any) { const row = fv[k] = fv[k] || [null, null, null, null]; row[0] = Math.round(mean24_(act) * 10) / 10; }
    fl.ev.push(k);
  });
  fl.ev = fl.ev.sort().slice(-40);
  if (fl.s) { const sk = Object.keys(fl.s).sort(); while (sk.length > 20) delete fl.s[sk.shift()]; }
  const weeks = Object.keys(fl.w).sort(); while (weeks.length > 12) delete fl.w[weeks.shift()];
  const days = Object.keys(fv).sort(); while (days.length > 35) delete fv[days.shift()];
  setJson_('fl_SE3', fl); setJson_('fv_SE3', fv);
}

/** Räknar om modell 2. Körs när nya priser eller nytt väder kommit, eller när dygnet bytts. */
function updateForecast2_(now, ph, wx2, noFetch) {
  const today = dayKey_(now);
  const pm = syncPriceMeans_(ph, now, noFetch), py = pm.py;
  // Senaste kända dygn: idag, eller imorgon när morgondagens priser kommit (räknas om direkt).
  const pc = readPrices_('SE3');
  let D = today;
  if (pc && hasDay_(pc, dayAdd_(today, 1))) {
    D = dayAdd_(today, 1);
    if (!ph.d[D]) { const l = pc.list.filter(function (x) { return dayKey_(x[0]) === D; }); if (l.length >= 23) ph.d[D] = to24_(l); }
  }
  if (pc && hasDay_(pc, today) && !ph.d[today]) { const l = pc.list.filter(function (x) { return dayKey_(x[0]) === today; }); if (l.length >= 23) ph.d[today] = to24_(l); }
  Object.keys(ph.d).forEach(function (k) { py.d[k] = Math.round(mean24_(ph.d[k]) * 10) / 10; });
  const hist = {}, fut = {};
  for (let i = 0; i < FC2_OPT_.histDays; i++) {
    const k = dayAdd_(D, -i);
    if (py.d[k] === undefined) continue;
    hist[k] = { y: py.d[k], h: i < 28 ? ph.d[k] || null : null, x: wx2.d[k] ? { tS: wx2.d[k][0], wS: wx2.d[k][1], wN: wx2.d[k][2], wDE: wx2.d[k][3] } : {} };
  }
  for (let l = 1; l <= 6; l++) { const k = dayAdd_(D, l); fut[k] = { x: wx2.d[k] ? { tS: wx2.d[k][0], wS: wx2.d[k][1], wN: wx2.d[k][2], wDE: wx2.d[k][3] } : {} }; }
  const info = {};
  const p = fc2Predict_(hist, fut, D, FC2_OPT_, info);
  // Spara dagens gissning (gjord före kl. 13, med idag som senaste kända dygn) för skarp jämförelse.
  const fs2 = getJson_('fs2_SE3', []);
  if (p && D === today && hourOf_(now) < 13 && !fs2.some(function (s) { return s.s === today; })) {
    const snap = { s: today, p: [] };
    for (let l = 1; l <= 6; l++) snap.p.push(p[dayAdd_(today, l)].map(Math.round));
    fs2.push(snap);
  }
  while (fs2.length > 7) fs2.shift();
  setJson_('fs2_SE3', fs2);
  evaluateLive_(ph, fs2, getJson_('fs_SE3', []));
  const eff = {};   // inlärda samband i öre per enhet
  if (info.fit) FC2_OPT_.vars.forEach(function (v, j) { eff[v] = Math.round(info.fit.b[j] / info.fit.sd[j] * 10) / 10; });
  if (info.fit) eff.off = Math.round(info.fit.b[FC2_OPT_.vars.length] / info.fit.sd[FC2_OPT_.vars.length] * 10) / 10;
  // Gissar just nu för högt eller lågt? Dag-1-gissningar för de senaste 14 dygnen, räknade om med
  // samma modell och bara data som fanns dagen före (testat bakåt, räknas en gång per nytt dygn).
  const prev = getJson_('fc2_SE3', {});
  let hb = prev.hb && prev.hb.D === D && prev.ver === APP_VERSION ? prev.hb : null;
  if (!hb && p) {
    let s = 0, n = 0;
    for (let j = 0; j < 14; j++) {
      const t = dayAdd_(D, -j), t0 = dayAdd_(t, -1);
      if (!hist[t] || !hist[t].h || !hist[t0]) continue;
      const sub = {}; Object.keys(hist).forEach(function (k) { if (k <= t0) sub[k] = hist[k]; });
      const g = fc2Predict_(sub, { [t]: { x: hist[t].x } }, t0, FC2_OPT_);
      if (!g || !g[t]) continue;
      s += mean24_(g[t]) - mean24_(hist[t].h); n++;
    }
    hb = { D: D, v: n ? Math.round(s / n * 10) / 10 : null, n: n };
  }
  const wxs = getJson_('wx_SE3', {});
  setJson_('fc2_SE3', { at: now, D: D, p: p || {}, eff: eff, n: info.n || 0, miss: pm.miss, err: p ? '' : 'Väntar på prishistorik',
    ver: APP_VERSION, missWx: info.missing || [], wxErr: wxs.failAt && wxs.failAt > wxs.at ? wxs.err || '' : '', wxNext: wxs.failAt && wxs.failAt > wxs.at ? wxs.next || 0 : 0, hb: hb });
}

/** Elpris-fliken med modell 2: graf, troligen billigaste dygn och timmar, och uppföljning (testat bakåt / skarpt). */
function fc2View_(H, k, now, pts, knownEnd, byDay, fc, fc2, bt) {
  const today = dayKey_(now), r1 = function (v) { return v === null || v === undefined ? null : Math.round(v * k * 10) / 10; };
  const dayErr = bt && bt.dayErr || [], hourAbs = bt && bt.hourAbs || [];
  // Billigaste dygn bland kommande dygn (från imorgon), på hela dygnets snitt.
  const cand = Object.keys(byDay).filter(function (d) { return d > today && byDay[d].h.length >= 20; })
    .map(function (d) { return { d: d, m: byDay[d].h.reduce(function (s, x) { return s + x[1]; }, 0) / byDay[d].h.length, e: byDay[d].g ? (dayErr[byDay[d].lead] || 0) * k : 0 }; })
    .sort(function (a, b) { return a.m - b.m; });
  let cheapDay = null;
  // Saknas väderprognos för något gissat dygn visas inte "Troligen billigaste dygn".
  const noWx = Object.keys(byDay).filter(function (d) { return byDay[d].g && byDay[d].noWx; });
  if (cand.length && !noWx.length) {
    const a = cand[0], b = cand[1];
    cheapDay = { d: a.d, ms: localMid_(a.d), avg: Math.round(a.m * 10) / 10, sure: !b || (b.m - a.m) >= Math.max(a.e, b.e), alt: b ? localMid_(b.d) : 0 };
  }
  // Billigaste 4 timmar per dygn (idag: bara timmar som är kvar).
  const cur = Math.floor(now / HOUR_) * HOUR_;
  const cheapHours = Object.keys(byDay).sort().map(function (d) {
    const rows = byDay[d].h.filter(function (x) { return x[0] >= cur; });
    if (rows.length < 4) return null;
    const sorted = rows.slice().sort(function (a, b) { return a[1] - b[1] || a[0] - b[0]; });
    const four = sorted.slice(0, 4), rest = sorted.slice(4);
    const m4 = four.reduce(function (s, x) { return s + x[1]; }, 0) / 4, mr = rest.length ? rest.reduce(function (s, x) { return s + x[1]; }, 0) / rest.length : m4;
    const sure = !byDay[d].g || (mr - m4) >= (hourAbs[byDay[d].lead] || 0) * k;
    return { ms: localMid_(d), h: four.map(function (x) { return hourOf_(x[0]); }).sort(function (a, b) { return a - b; }), avg: Math.round(m4 * 10) / 10, sure: sure, g: byDay[d].g };
  }).filter(Boolean);
  // Uppföljning: testat bakåt (från repot) och skarpt (dag för dag sedan installationen) – aldrig blandat.
  const back = bt ? {
    period: bt.period, final: bt.final ? { n: bt.final.n.map(r1), o: bt.final.o.map(r1), m: bt.final.m.map(r1), hit: bt.final.hit, cover: bt.cover } : null,
    weeks: (bt.weeks || []).slice(-8).map(function (w) { return [w[0], r1(w[1]), r1(w[2]), r1(w[3]), w[4], w[5], w[6], w[7]]; })
  } : null;
  const fl = getJson_('fl_SE3', { w: {}, s: {} }), fv = getJson_('fv_SE3', {});
  const lw = Object.keys(fl.w).sort();
  const avg = function (a) { return a && a[2] ? [r1(a[0] / a[2]), Math.round(a[1] / a[2] * 100) / 100] : [null, null]; };
  const live = {
    weeks: lw.slice(-8).map(function (w) { const W = fl.w[w], n = avg(W.n), o = avg(W.o), m = avg(W.m); return [w, n[0], o[0], m[0], n[1], o[1], m[1]]; }),
    groups: [0, 1, 2].map(function (g) { let s = 0, c = 0; lw.slice(-4).forEach(function (w) { s += fl.w[w].g[g][0]; c += fl.w[w].g[g][1]; }); return c ? r1(s / c) : null; })
  };
  // Graf "Så bra har den gissat": dygnsmedel senaste 4 veckorna. Källa per dygn: b = testat bakåt, s = skarpt.
  const series = [], btS = bt && bt.series || {};
  for (let i = 28; i >= 1; i--) {
    const d = dayAdd_(today, -i), sv = fv[d], bv = btS[d];
    const pick = sv && sv[0] !== null && (sv[1] !== null || sv[2] !== null || sv[3] !== null) ? ['s', sv] : bv ? ['b', bv] : null;
    if (pick) series.push([localMid_(d), pick[0], r1(pick[1][0]), r1(pick[1][1]), r1(pick[1][2]), r1(pick[1][3])]);
  }
  // Gissar just nu för högt/lågt: skarpt (sparade gissningar) och testat bakåt (räknat om i appen) – var för sig.
  let liveBias = null; {
    const sk = Object.keys(fl.s || {}).filter(function (d) { return dayDiff_(d, today) <= 14; });
    let s = 0, n = 0; sk.forEach(function (d) { s += fl.s[d][0]; n += fl.s[d][1]; });
    if (sk.length >= 3) liveBias = { v: r1(s / n), days: sk.length };
  }
  const hb = fc2 && fc2.hb && fc2.hb.v !== null && fc2.hb.n >= 5 ? { v: r1(fc2.hb.v), n: fc2.hb.n } : null;
  let wxNote = '';
  if (noWx.length || (fc2 && fc2.wxErr && !Object.keys(fc2.p || {}).length)) wxNote = 'Väderprognos saknas – gissningen är bara ett snitt' + (fc2.wxErr ? ' (' + fc2.wxErr + ')' : '') +
    '. Nytt försök ' + (fc2.wxNext ? 'kl. ' + Utilities.formatDate(new Date(fc2.wxNext), TZ, 'HH:mm') : 'inom 5 minuter') + '.';
  const eff = fc2 && fc2.eff ? { tS: r1(fc2.eff.tS), wS: r1(fc2.eff.wS), wN: r1(fc2.eff.wN), wDE: r1(fc2.eff.wDE), off: r1(fc2.eff.off), n: fc2.n } : null;
  return {
    v2: true, pts: pts, knownEnd: knownEnd, at: fc2 ? fc2.at : 0,
    note: fc2 ? (fc2.err || (fc && fc.err) || '') : 'Gissningen räknas fram vid nästa automatiska körning (inom 5 minuter).',
    cheapDay: cheapDay, cheapHours: cheapHours, back: back, live: live, series: series, eff: eff, err: [null, null, null], weeks: [],
    wxNote: wxNote, liveBias: liveBias, backBias: hb
  };
}

/** Det som Elpris-fliken visar: 7 dygn verkligt + gissat pris, osäkerhet och fel – i husets visade pris. */
function forecastView_(H, pc, now) {
  const fc = getJson_('fc_' + H.area, null);
  const today = dayKey_(now);
  const k = H.vat ? 1.25 : 1;
  const show = function (o) { return Math.round(shownPrice_(H, o) * 10) / 10; };
  const pts = [];
  let knownEnd = 0;
  const use2 = fc2Uses_(H.area), bt = use2 ? getJson_('bt_SE3', null) : null;
  let fc2 = use2 ? getJson_('fc2_SE3', null) : null;
  // Efter en uppdatering: räkna om direkt med sparade priser och sparat väder (den gamla visas om det inte går).
  if (fc2 && fc2.ver !== APP_VERSION) {
    try { updateForecast2_(now, getJson_('ph_SE3', { d: {} }), getJson_('wx2_SE3', { at: 0, d: {} }), true); fc2 = getJson_('fc2_SE3', fc2); } catch (e) { /* den gamla gissningen visas */ }
  }
  const byDay = {};   // per dygn: [timpriser som visas], gissat?, dagar fram
  for (let i = 0; i < FC_DAYS_; i++) {
    const d = dayAdd_(today, i);
    if (hasDay_(pc, d)) {
      const row = [];
      pc.list.forEach(function (x) { if (dayKey_(x[0]) === d) { pts.push([x[0], show(x[1]), 0, 0]); row.push([x[0], show(x[1])]); knownEnd = Math.max(knownEnd, x[0] + HOUR_); } });
      byDay[d] = { h: row, g: false, lead: 0 };
    } else if (use2 && fc2 && fc2.p && fc2.p[d]) {
      // Modell 2: bandet innehöll verkligt pris i ca 80 % av timmarna i testet bakåt.
      // Bandet: smalt precis efter sista kända pris, bredare längre fram (80 % av timmarna i testet bakåt).
      const lead = Math.min(6, Math.max(1, dayDiff_(fc2.D, d)));
      const bandAt = function (h) { return bt && bt.band2 ? bt.band2[lead - 1][Math.floor(h / 4)] : bt && bt.band ? bt.band[lead] || 0 : 0; };
      const row = [];
      dayHours_(d).forEach(function (t) { const h = hourOf_(t), v = show(fc2.p[d][h]); pts.push([t, v, 1, Math.round(bandAt(h) * k * 10) / 10]); row.push([t, v]); });
      byDay[d] = { h: row, g: true, lead: lead, noWx: (fc2.missWx || []).indexOf(d) >= 0 };
    } else if (!use2 && fc && fc.p && fc.p[d]) {
      const lead = i, sd = (fc.sd && fc.sd[Math.max(1, lead)]) || 0;
      dayHours_(d).forEach(function (t) { pts.push([t, show(fc.p[d][hourOf_(t)]), 1, Math.round(sd * 1.28 * k * 10) / 10]); });
    }
  }
  // Bara framåt: timmar som redan passerat visas inte.
  const cur = Math.floor(now / HOUR_) * HOUR_;
  for (let i = pts.length - 1; i >= 0; i--) if (pts[i][0] < cur) pts.splice(i, 1);
  if (knownEnd && knownEnd <= cur) knownEnd = 0;
  const fe = getJson_('fe_' + H.area, {});
  const weeks = Object.keys(fe).sort();
  const last4 = weeks.slice(-4);
  const err = [0, 1, 2].map(function (g) {
    let s = 0, n = 0;
    last4.forEach(function (w) { s += fe[w][g][0]; n += fe[w][g][1]; });
    return n ? Math.round(s / n * k * 10) / 10 : null;
  });
  const m = getJson_('fm_' + H.area, null);
  if (use2) return fc2View_(H, k, now, pts, knownEnd, byDay, fc, fc2, bt);
  return {
    pts: pts, knownEnd: knownEnd, at: fc ? fc.at : 0, note: fc ? fc.err || '' : 'Gissningen räknas fram vid nästa automatiska körning (inom 5 minuter).',
    err: err,
    weeks: weeks.slice(-12).map(function (w) { return [w].concat(fe[w].map(function (x) { return x[1] ? Math.round(x[0] / x[1] * k * 10) / 10 : null; })); }),
    model: m && m.nw >= 5 ? { bt: Math.round(m.bt * k * 10) / 10, bw: Math.round(m.bw * k * 10) / 10, bo: Math.round((m.bo || 0) * k * 10) / 10, n: m.n, at: m.at } : null
  };
}

function targetFor_(H, c) {
  const heat = H.pumpMode !== 'cool';
  if (c === 'c') return heat ? H.comfort + H.boost : H.comfort - H.boost;
  if (c === 'e') return heat ? Math.max(H.minTemp, H.comfort - H.lower) : H.comfort + H.lower;
  return H.comfort;
}

function planNow_(plan, len, now) {
  for (let i = 0; i < plan.length; i++) if (plan[i][0] <= now && now < plan[i][0] + len) return plan[i];
  return null;
}

/* ============================================================
 *  Automatik (per hus)
 * ============================================================ */

function isConfigured_(H) { return !!(H.podId && hasProp_('SENSIBO_KEY')); }

const CLS_TXT_ = { c: 'Billigt elpris', n: 'Normalt elpris', e: 'Dyrt elpris' };

/** Vad pumpen borde göra just nu, eller null i manuellt läge. */
function desired_(H, pc, now) {
  const caps = hcaps_(H.id);
  if (H.mode === 'off') return { ac: { on: false }, why: 'Läge Av' };
  if (H.mode === 'away') {
    return { ac: { on: true, mode: H.pumpMode, targetTemperature: clampTemp_(caps, H.pumpMode, H.awayTemp) }, why: 'Borta-läge' };
  }
  if (H.mode === 'smart') {
    const cur = planCur_(H, pc, now);
    const t = cur ? targetFor_(H, cur[2]) : H.comfort;
    const sent = smartTemp_(H, caps, t);
    return {
      want: Math.round(t * 2) / 2 !== sent ? Math.round(t * 2) / 2 : undefined,
      ac: { on: true, mode: H.pumpMode, targetTemperature: sent },
      why: cur ? CLS_TXT_[cur[2]] : (pc && pricesLate_(pc, now) ? 'Morgondagens elpris saknas – grundtemperatur' : 'Elpris saknas – grundtemperatur')
    };
  }
  return null;
}

function describeAc_(ac) {
  if (!ac || !ac.on) return 'Av';
  const m = { heat: 'Värme', cool: 'Kyla', fan: 'Fläkt', dry: 'Avfuktning', auto: 'Auto' }[ac.mode] || ac.mode;
  return m + (ac.targetTemperature !== undefined ? ' ' + ac.targetTemperature + '°' : '');
}

function lastOf_(sent) {
  return sent.on ? { on: true, mode: sent.mode, targetTemperature: sent.targetTemperature } : { on: false };
}

/** Körs av triggern och efter ändringar, för ett hus. Anropas inom lås. Returnerar statustext. */
function runAutomation_(id, who) {
  const H = houseCfg_(id);
  CTX_ = { id: id };
  const st = hstate_(id);
  const now = Date.now();
  st.lastTick = now;
  let msg = '';
  try {
    if (!isConfigured_(H)) { msg = 'Ingen pump vald'; return msg; }
    let pc = null;
    if (H.mode === 'smart' || (st.coldUntil && now < st.coldUntil)) {
      const pr = prices_(H.area, false);
      pc = pr.pc;
      if (pr.err) log_('Kunde inte hämta elpris: ' + pr.err, 'auto');
    }
    const caps = hcaps_(id);

    const cold = !!(st.coldUntil && now < st.coldUntil);
    if (st.coldUntil && !cold) {
      st.coldUntil = 0;
      const prev = st.coldPrev; st.coldPrev = null; st.lastApplied = null;
      if (H.mode === 'manual' && prev) {
        const p0 = getPod_(H.podId, true);
        const sent = applyAc_(H.podId, p0.acState || {}, prev, caps);
        st.lastApplied = lastOf_(sent);
        msg = '"' + QUICK_TXT_[st.coldDir || 'cold'] + '" är slut – tillbaka till ' + describeAc_(sent);
        log_(msg, who);
        return msg;
      }
      log_('"' + QUICK_TXT_[st.coldDir || 'cold'] + '" är slut – automatiken tar över igen', who);
    }

    if (!cold && H.mode === 'manual') { msg = 'Manuellt läge – automatiken väntar'; return msg; }
    if (st.overrideUntil !== undefined) {   // tidsbegränsad paus från äldre versioner
      if (st.overrideUntil > now) st.remoteSince = now;
      delete st.overrideUntil;
    }
    if (st.remoteSince) {
      if (H.respectExternal) { msg = 'Fjärrkontrollen styr sedan ' + fmtWhen_(st.remoteSince) + ' – appen väntar'; return msg; }
      st.remoteSince = 0; st.lastApplied = null;   // kryssrutan avstängd: appen styr igen
    }

    const d = cold ? coldDesired_(H, pc, st, now) : desired_(H, pc, now);
    const pod = getPod_(H.podId, true);
    const cur = pod.acState || {};

    if (H.respectExternal && st.lastApplied && !sameState_(cur, st.lastApplied)) {
      // Någon har ändrat med fjärrkontrollen eller Sensibo-appen: den ändringen gäller tills någon trycker i appen.
      st.remoteSince = now;
      st.lastApplied = null;
      if (cold) { st.coldUntil = 0; st.coldPrev = null; }
      msg = 'Fjärrkontrollen tog över (' + describeAc_(cur) + ') – appen skickar inget förrän någon trycker i appen';
      log_(msg, 'auto');
      return msg;
    }

    if (sameState_(cur, d.ac)) {
      st.lastApplied = d.ac;
      msg = d.why + ' → ' + describeAc_(d.ac) + ' (redan inställt)';
    } else if (who === 'auto' && !cold && H.mode === 'smart' && H.minChangeMin > 0 && st.lastApplied &&
               sameState_(cur, st.lastApplied) && st.lastChangeAt && now < holdUntil_(H, st)) {
      // Elprisplanen vill ändra, men förra ändringen är för färsk – vänta så att pumpen inte pendlar.
      msg = d.why + ' → ' + describeAc_(d.ac) + ' från ' + fmtTime_(holdUntil_(H, st)) + ' (minsta tid mellan ändringar)';
    } else {
      const sent = applyAc_(H.podId, cur, d.ac, caps);
      st.lastChangeAt = now;
      st.lastApplied = d.ac.on ? lastOf_(sent) : { on: false };
      msg = d.why + ' → ' + describeAc_(d.ac);
      log_(msg, who);
    }
    return msg;
  } catch (e) {
    msg = 'Fel: ' + cleanErr_(e);
    log_(msg, who);
    return msg;
  } finally {
    st.lastTickMsg = msg;
    setHState_(id, st);
  }
}

/** Tidigast nästa automatiska ändring. 5 minuters marginal för att körningarna inte sker exakt på minuten. */
function holdUntil_(H, st) {
  const ms = H.minChangeMin * 60 * 1000;
  return st.lastChangeAt + (ms >= 10 * 60 * 1000 ? ms - 5 * 60 * 1000 : ms);
}

const QUICK_TXT_ = { cold: 'Jag fryser', hot: 'Jag svettas' };

/**
 * "Jag fryser" höjer och "Jag svettas" sänker temperaturen tillfälligt, oavsett elpris.
 * Utgår från grundtemperaturen, eller från elprisplanen om den redan ligger åt rätt håll.
 */
function coldDesired_(H, pc, st, now) {
  const caps = hcaps_(H.id);
  const hot = st.coldDir === 'hot';
  const base = desired_(H, pc, now);
  const bt = H.mode === 'smart' && base && base.ac.targetTemperature !== undefined ? base.ac.targetTemperature : H.comfort;
  const t = hot ? Math.min(H.comfort, bt) - H.hotDrop : Math.max(H.comfort, bt) + H.coldBoost;
  return {
    ac: { on: true, mode: H.pumpMode, targetTemperature: H.mode === 'smart' ? smartTemp_(H, caps, t, 'near') : clampTemp_(caps, H.pumpMode, t) },
    why: QUICK_TXT_[hot ? 'hot' : 'cold'] + ' (till ' + fmtTime_(st.coldUntil) + ')'
  };
}

function cold_(H, p, user) {
  return withLock_(function () {
    if (!isConfigured_(H)) throw new Error('Ingen pump vald för ' + H.name);
    const st = hstate_(H.id);
    const now = Date.now();
    const dir = p.dir === 'hot' ? 'hot' : 'cold';
    const active = st.coldUntil > now;
    if (p.on) {
      const heat = H.pumpMode !== 'cool';
      if (dir === 'hot' && heat && !active) {
        const ac0 = getPod_(H.podId, true).acState || {};
        if (H.mode === 'off' || (H.mode === 'manual' && !ac0.on)) throw new Error('Pumpen är redan avstängd – den värmer inte.');
      }
      if (H.mode === 'manual' && !active) {
        const ac = getPod_(H.podId, true).acState || {};
        st.coldPrev = ac.on ? { on: true, mode: ac.mode, targetTemperature: ac.targetTemperature, fanLevel: ac.fanLevel } : { on: false };
      }
      const hours = dir === 'hot' ? H.hotHours : H.coldHours;
      // Samma knapp igen förlänger; byte av riktning startar om tiden.
      const from = active && st.coldDir === dir ? st.coldUntil : now;
      st.coldUntil = Math.min(from + hours * 3600 * 1000, now + 12 * 3600 * 1000);
      st.coldDir = dir;
      st.remoteSince = 0; delete st.overrideUntil;
      log_(QUICK_TXT_[dir] + '! ' + (dir === 'hot' ? '−' + H.hotDrop : '+' + H.coldBoost) + '° till ' + fmtTime_(st.coldUntil), user.n);
    } else {
      if (!active) return 'Inte aktivt';
      st.coldUntil = 1; // räknas som slut vid nästa körning
      log_('"' + QUICK_TXT_[st.coldDir || 'cold'] + '" avbrutet', user.n);
    }
    st.lastApplied = null;
    setHState_(H.id, st);
    return runAutomation_(H.id, user.n);
  });
}

function setMode_(H, p, user) {
  const mode = String(p.mode || '');
  if (['smart', 'manual', 'away', 'off'].indexOf(mode) < 0) throw new Error('Okänt läge');
  return withLock_(function () {
    updateHouse_(H.id, { mode: mode });
    const st = hstate_(H.id);
    st.remoteSince = 0; delete st.overrideUntil; st.lastApplied = null; st.lastTick = 0; st.coldUntil = 0; st.coldPrev = null;
    setHState_(H.id, st);
    log_('Läge: ' + { smart: 'Elpris', manual: 'Manuell', away: 'Borta', off: 'Av' }[mode], user.n);
    return runAutomation_(H.id, user.n);
  });
}

function resume_(H, user) {
  return withLock_(function () {
    const st = hstate_(H.id);
    st.remoteSince = 0; delete st.overrideUntil; st.lastApplied = null;
    setHState_(H.id, st);
    log_('Appen styr igen', user.n);
    return runAutomation_(H.id, user.n);
  });
}

function manual_(H, p, user) {
  return withLock_(function () {
    if (!isConfigured_(H)) throw new Error('Ingen pump vald för ' + H.name);
    const caps = hcaps_(H.id);
    const target = { on: !!p.on };
    if (p.mode !== undefined) {
      if (!caps[p.mode]) throw new Error('Pumpen stöder inte det läget');
      target.mode = p.mode;
    }
    if (p.t !== undefined && p.t !== null && p.t !== '') target.targetTemperature = Number(p.t);
    if (p.fan) {
      const m = target.mode || '';
      if (caps[m] && caps[m].f.indexOf(p.fan) < 0) throw new Error('Ogiltig fläktnivå');
      target.fanLevel = p.fan;
    }
    const pod = getPod_(H.podId, true);
    const sent = applyAc_(H.podId, pod.acState || {}, target, caps);
    const st = hstate_(H.id);
    st.coldUntil = 0; st.coldPrev = null;
    let extra = '';
    st.remoteSince = 0; delete st.overrideUntil;
    if (H.mode !== 'manual') { updateHouse_(H.id, { mode: 'manual' }); extra = ' – läge Manuell'; }
    st.lastApplied = lastOf_(sent);
    setHState_(H.id, st);
    log_('Manuellt: ' + describeAc_(sent) + extra, user.n);
    return true;
  });
}

/* ============================================================
 *  Övervakning: historik och mejlvarningar (per hus)
 * ============================================================ */

/** Körs efter varje automatikkörning: sparar historik och skickar varningar. */
function monitor_(id) {
  const H = houseCfg_(id);
  CTX_ = { id: id };
  if (!isConfigured_(H)) return;
  const now = Date.now();
  let pod = null, podErr = '';
  try { pod = getPod_(H.podId, 60 * 1000); } catch (e) { podErr = cleanErr_(e); }
  const pc = readPrices_(H.area);
  const cur = planCur_(H, pc, now);
  const st = hstate_(id);

  if (pod) addHistory_(id, now, pod, cur ? cur[1] : null);

  const al = st.alerts || {};
  checkAlert_(al, 'sensibo', H.alertOffline && (!!podErr || !!(pod && !pod.alive)), 30,
    H.name + ': Sensibo svarar inte',
    podErr ? 'Appen får inte kontakt med Sensibo för ' + H.name + ': ' + podErr
           : 'Sensibo-enheten i ' + H.name + ' är offline. Kontrollera ström och wifi.');
  const late = pricesLate_(pc, now);
  checkAlert_(al, 'price', H.mode === 'smart' && !cur, 0,
    H.name + ': Elpris saknas',
    (late ? 'Morgondagens elpris för ' + H.area + ' har inte kommit från elprisetjustnu.se (försökt var 15:e minut sedan kl. ' + PRICE_TRY_FROM_ + ').'
          : 'Det finns inget elpris för just nu i ' + H.area + '.') +
    ' Pumpen går på grundtemperaturen ' + H.comfort + '° i läget Elpris tills priser finns.');
  const t = pod && pod.temp;
  checkAlert_(al, 'lowtemp', H.alertLowTemp > 0 && t != null && t < H.alertLowTemp, 30,
    H.name + ': Kallt inne (' + (t != null ? String(Math.round(t * 10) / 10).replace('.', ',') : '?') + '°)',
    'Innetemperaturen i ' + H.name + ' har legat under ' + H.alertLowTemp + '° i minst en halvtimme. Pumpen står på: ' +
    (pod ? describeAc_(pod.acState) : 'okänt') + '.');
  st.alerts = al;
  setHState_(id, st);
}

/** Historik: [minut, inne*10, inställt*10 (0 = av), öre]. Max 3 dygn, ryms i en egenskap (9 kB). */
function addHistory_(id, now, pod, ore) {
  const key = 'hh_' + id;
  const h = getJson_(key, []);
  const m = Math.round(now / 60000);
  if (h.length && m - h[h.length - 1][0] < 14) return; // en punkt per kvart räcker
  const ac = pod.acState || {};
  h.push([
    m,
    pod.temp != null ? Math.round(pod.temp * 10) : null,
    ac.on && ac.targetTemperature != null ? Math.round(ac.targetTemperature * 10) : 0,
    ore != null ? Math.round(ore) : null
  ]);
  const from = m - 3 * 24 * 60;
  while (h.length && h[0][0] < from) h.shift();
  let json = JSON.stringify(h);
  while (json.length > 8500 && h.length) { h.splice(0, 10); json = JSON.stringify(h); }
  props_().setProperty(key, json);
}

function checkAlert_(al, key, active, graceMin, subject, body) {
  const now = Date.now();
  let r = al[key];
  if (active) {
    if (!r) r = al[key] = { since: now };
    if (!r.sent && now - r.since >= graceMin * 60000) {
      if (sendAlert_(subject, body)) { r.sent = now; r.subj = subject; }
      else r.sent = -1; // ingen mottagare/misslyckades – försök inte varje kvart
    }
  } else if (r) {
    if (r.sent > 0) sendAlert_('Löst: ' + r.subj, 'Det fungerar som vanligt igen.');
    delete al[key];
  }
}

function alertRecipients_() {
  return String(cfg_().alertEmails || '').split(/\s*,\s*/).filter(String);
}

function sendAlert_(subject, body) {
  const to = alertRecipients_();
  if (!to.length) return false;
  try {
    const url = ScriptApp.getService().getUrl();
    MailApp.sendEmail({
      to: to.join(','), name: 'Värmepumpen', subject: 'Värmepumpen: ' + subject,
      body: body + (url ? '\n\nÖppna appen: ' + url : '') + '\n\nDu får detta mejl eftersom adressen är angiven under Inställningar → Varningar.'
    });
    log_('Varning mejlad: ' + subject, 'auto');
    return true;
  } catch (e) {
    log_('Kunde inte skicka mejl: ' + cleanErr_(e), 'auto');
    return false;
  }
}

function testMail_() {
  const to = alertRecipients_();
  if (!to.length) throw new Error('Spara minst en mejladress först');
  if (MailApp.getRemainingDailyQuota() < 1) throw new Error('Dagens mejlkvot är slut, försök i morgon');
  MailApp.sendEmail({ to: to.join(','), name: 'Värmepumpen', subject: 'Värmepumpen: testmejl',
    body: 'Det här är ett test. Varningar från värmepumpsappen kommer till den här adressen.' });
  return to.join(', ');
}

/* ============================================================
 *  Status och inställningar
 * ============================================================ */

function status_(user, p) {
  p = p || {};
  const g = globalCfg_();
  const now = Date.now();
  const vis = visibleHouses_(user);
  const out = {
    version: APP_VERSION,
    me: { n: user.n, a: user.a },
    keys: { sensibo: hasProp_('SENSIBO_KEY'), github: hasProp_('GITHUB_TOKEN') },
    houses: vis.map(function (H) { return { id: H.id, name: H.name }; }),
    needsSetup: !hasProp_('SENSIBO_KEY') || !houses_().some(function (h) { return isConfigured_(houseCfg_(h.id)); }),
    house: '', configured: false, cfg: Object.assign({}, g), caps: {},
    state: {}, pod: null, podErr: '', plan: [], len: 3600000, priceErr: '', now: null, desired: null
  };
  if (user.a) {
    out.triggers = triggerInfo_();
    const latest = getJson_('latest', null);
    if (latest && cmpVer_(latest.v, APP_VERSION) > 0) out.newVersion = latest.v;
    out.loader = loader_() ? loader_().info() : null;
    out.allHouses = houses_().map(function (h) {
      const H = houseCfg_(h.id);
      return { id: H.id, name: H.name, podName: H.podId ? H.podName : '', users: H.users };
    });
  }
  if (!vis.length) { out.noAccess = true; return out; }
  const H = houseFor_(p, user, true);
  const st = hstate_(H.id);
  out.house = H.id;
  out.configured = isConfigured_(H);
  out.cfg = Object.assign({}, g, H);   // husets värden gäller alltid
  if (!user.a) delete out.cfg.users;
  out.caps = hcaps_(H.id);
  out.smartTable = smartTable_(H, out.caps);
  out.state = { remoteSince: st.remoteSince || (st.overrideUntil > now ? now : 0), coldUntil: st.coldUntil > now ? st.coldUntil : 0, coldDir: st.coldDir || 'cold', lastTick: st.lastTick || 0, msg: st.lastTickMsg || '' };
  if (out.configured) {
    try { out.pod = getPod_(H.podId, p.fresh ? true : undefined); } catch (e) { out.podErr = cleanErr_(e); }
  }
  const pr = prices_(H.area, false);
  const pc = pr.pc;
  if (pc) {
    out.len = pc.len;
    out.priceFetched = pc.fetched;
    const todayKey = dayKey_(now);
    const plan = plan_(H, pc);
    out.plan = plan.filter(function (x) { return dayKey_(x[0]) >= todayKey; });
    out.now = planCur_(H, pc, now);
  }
  try { out.fc = forecastView_(H, pc, now); } catch (e) { out.fc = { pts: [], err: [null, null, null], weeks: [], note: cleanErr_(e) }; }
  const late = pricesLate_(pc, now);
  if (!out.now) {
    out.priceErr = (late ? 'Morgondagens elpris saknas – i läget Elpris går pumpen på grundtemperaturen ' + String(H.comfort).replace('.', ',') + '° tills priserna kommer.'
                         : 'Elpris saknas just nu – i läget Elpris går pumpen på grundtemperaturen ' + String(H.comfort).replace('.', ',') + '°.') +
      (pr.err ? ' (' + pr.err + ')' : '');
  } else if (hm_(now) >= PRICE_LATE_FROM_ && !hasTomorrow_(pc, now)) {
    out.priceLate = 'Morgondagens priser är försenade. Appen försöker var 15:e minut till kl. 23.';
  }
  const d = !out.configured ? null : (st.coldUntil > now ? coldDesired_(H, pc, st, now) : desired_(H, pc, now));
  if (d) out.desired = { text: describeAc_(d.ac), why: d.why, want: d.want };
  return out;
}

const HOUSE_NUM_ = {
  comfort: [10, 30], boost: [0, 5], lower: [0, 10], minTemp: [8, 30], awayTemp: [8, 30],
  cheapHours: [0, 12], expHours: [0, 12], lowerOnlyAbove: [0, 2000], coldBoost: [0.5, 5], coldHours: [0.5, 8],
  hotDrop: [0.5, 5], hotHours: [0.5, 8], markup: [0, 300], minChangeMin: [0, 240]
};

function saveSettings_(p, user) {
  return withLock_(function () {
    // Gemensamt (administratör): mejlmottagare och uppdateringsrepo.
    const g = {};
    if (user.a && p.alertEmails !== undefined) {
      const list = String(p.alertEmails).split(/[,;\s]+/).map(function (x) { return x.trim(); }).filter(String);
      if (list.length > 3) throw new Error('Högst 3 mejladresser');
      list.forEach(function (x) { if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x)) throw new Error('Ogiltig mejladress: ' + x); });
      g.alertEmails = list.join(', ');
    }
    if (user.a && p.githubRepo !== undefined) {
      const repo = String(p.githubRepo).trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, '');
      if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Repo ska skrivas som ägare/repo');
      g.githubRepo = repo || DEFAULT_CFG.githubRepo;
    }
    if (user.a && p.githubBranch !== undefined) {
      const b = String(p.githubBranch).trim() || 'main';
      if (!/^[\w.\/-]+$/.test(b)) throw new Error('Ogiltigt grennamn');
      g.githubBranch = b;
    }
    if (Object.keys(g).length) updateCfg_(g);

    // Per hus.
    const c = {};
    Object.keys(HOUSE_NUM_).forEach(function (k) {
      if (p[k] !== undefined) c[k] = num_(p[k], HOUSE_NUM_[k][0], HOUSE_NUM_[k][1], HOUSE_DEFAULTS_[k], k === 'markup' ? 100 : 2);
    });
    if (p.respectExternal !== undefined) c.respectExternal = !!p.respectExternal;
    if (p.vat !== undefined) c.vat = !!p.vat;
    if (p.area !== undefined) {
      if (AREAS_.indexOf(String(p.area)) < 0) throw new Error('Välj elområde SE1–SE4');
      c.area = String(p.area);
    }
    if (p.roundDir !== undefined) {
      if (['comfort', 'save'].indexOf(p.roundDir) < 0) throw new Error('Ogiltigt val för avrundning');
      c.roundDir = p.roundDir;
    }
    if (p.pumpMode !== undefined) {
      if (['heat', 'cool'].indexOf(p.pumpMode) < 0) throw new Error('Ogiltigt pumpläge');
      c.pumpMode = p.pumpMode;
    }
    if (user.a && p.alertOffline !== undefined) c.alertOffline = !!p.alertOffline;
    if (user.a && p.alertLowTemp !== undefined) c.alertLowTemp = num_(p.alertLowTemp, 0, 25, HOUSE_DEFAULTS_.alertLowTemp);
    if (!Object.keys(c).length) { log_('Inställningar sparade', user.n); return 'Sparat'; }
    const H = houseFor_(p, user);
    updateHouse_(H.id, c);
    log_('Inställningar sparade', user.n);
    const st = hstate_(H.id); st.lastTick = 0;
    if (p.resume) { st.remoteSince = 0; delete st.overrideUntil; st.lastApplied = null; }   // − och + på startsidan
    setHState_(H.id, st);
    return runAutomation_(H.id, user.n);
  });
}

function setKey_(p, user) {
  const which = String(p.which || '');
  const value = String(p.value || '').trim();
  if (which === 'github' && !value) { props_().deleteProperty('GITHUB_TOKEN'); return { ok: true }; }
  if (!value || value.length > 2000) throw new Error('Klistra in nyckeln');
  if (which === 'sensibo') {
    const pods = listPods_(value);
    props_().setProperty('SENSIBO_KEY', value);
    log_('Sensibo-nyckel sparad', user.n);
    return { pods: pods.map(function (x) { return { id: x.id, name: x.name, temp: x.temp }; }) };
  }
  if (which === 'github') {
    props_().setProperty('GITHUB_TOKEN', value);
    return { ok: true };
  }
  throw new Error('Okänd nyckel');
}

function finishSetup_(H, user) {
  if (!isConfigured_(H)) throw new Error('Välj en pump först');
  ensureTriggers_();
  return setMode_(H, { mode: 'smart' }, user);
}

/* ---------- Hantera hus (administratör) ---------- */

function validHouseName_(name, exceptId) {
  name = String(name || '').trim();
  if (name.length < 1 || name.length > 24) throw new Error('Namnet ska vara 1–24 tecken');
  if (houses_().some(function (h) { return h.id !== exceptId && h.name.toLowerCase() === name.toLowerCase(); })) throw new Error('Det finns redan ett hus med det namnet');
  return name;
}

function addHouse_(p, me) {
  return withLock_(function () {
    const hs = houses_();
    if (hs.length >= MAX_HOUSES_) throw new Error('Högst ' + MAX_HOUSES_ + ' hus');
    const name = validHouseName_(p.name);
    let n = 1;
    hs.forEach(function (h) { const k = parseInt(String(h.id).slice(1), 10); if (k >= n) n = k + 1; });
    const id = 'h' + n;
    const first = hs.length ? houseCfg_(hs[0].id) : HOUSE_DEFAULTS_;
    setJson_('h_' + id, { area: first.area, vat: first.vat, markup: first.markup });
    hs.push({ id: id, name: name });
    setJson_('houses', hs);
    log_('Nytt hus: ' + name, me.n);
    return { id: id, name: name };
  });
}

function renameHouse_(H, p, me) {
  return withLock_(function () {
    const name = validHouseName_(p.name, H.id);
    const hs = houses_().map(function (h) { return h.id === H.id ? { id: h.id, name: name } : h; });
    setJson_('houses', hs);
    log_('Huset "' + H.name + '" heter nu "' + name + '"', me.n, '-');
    return { id: H.id, name: name };
  });
}

function deleteHouse_(H, me) {
  return withLock_(function () {
    const hs = houses_();
    if (hs.length <= 1) throw new Error('Det sista huset kan inte tas bort');
    ['h_', 'hs_', 'hc_', 'hh_'].forEach(function (k) { props_().deleteProperty(k + H.id); });
    setJson_('houses', hs.filter(function (h) { return h.id !== H.id; }));
    CTX_ = null;
    log_('Huset "' + H.name + '" är borttaget', me.n, '-');
    return true;
  });
}

/** users: null = alla användare ser huset, annars lista med användar-id. Administratörer ser alltid alla hus. */
function setHouseUsers_(H, p, me) {
  return withLock_(function () {
    let list = null;
    if (Array.isArray(p.users)) {
      const all = getJson_('users', {});
      list = p.users.map(String).filter(function (id) { return !!all[id]; });
    }
    updateHouse_(H.id, { users: list });
    log_('Åtkomst ändrad: ' + (list ? (list.length ? list.map(function (id) { return getJson_('users', {})[id].n; }).join(', ') : 'bara administratörer') : 'alla användare'), me.n);
    return true;
  });
}

/* ============================================================
 *  Triggers
 * ============================================================ */

function ensureTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    const f = t.getHandlerFunction();
    if (f === 'tick' || f === 'dailyCleanup') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('dailyCleanup').timeBased().atHour(3).everyDays(1).inTimezone(TZ).create();
}

function triggerInfo_() {
  const t = ScriptApp.getProjectTriggers().map(function (x) { return x.getHandlerFunction(); });
  return { tick: t.indexOf('tick') >= 0, cleanup: t.indexOf('dailyCleanup') >= 0 };
}

/* ============================================================
 *  Uppdatering – sköts av laddaren (Code.gs)
 * ============================================================ */

/** Laddarens gränssnitt, eller null om koden körs utan laddare. */
function loader_() { return (typeof LOADER !== 'undefined' && LOADER) ? LOADER : null; }

/** 1 om a är nyare än b, -1 om äldre, 0 om samma. */
function cmpVer_(a, b) {
  const x = String(a).split('.'), y = String(b).split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (parseInt(x[i], 10) || 0) - (parseInt(y[i], 10) || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/* ============================================================
 *  Webbappen (HTML, CSS och JS)
 * ============================================================ */

const HTML_ = String.raw`<!DOCTYPE html>
<html lang="sv">
<head>
<base target="_top">
<meta charset="utf-8">
<meta name="theme-color" content="#0f766e">
<style>
:root{--bg:#f3f5f7;--card:#fff;--fg:#14202b;--mut:#5f6b76;--line:#e2e6ea;--acc:#0f766e;--acc2:#e6f4f2;
--cheap:#16a34a;--norm:#94a3b8;--exp:#dc2626;--warn:#b45309;--warnbg:#fff7e6;--err:#b91c1c;--r:16px}
@media (prefers-color-scheme:dark){:root{--bg:#0e1419;--card:#172028;--fg:#e8edf1;--mut:#97a3ad;--line:#26323c;
--acc:#2dd4bf;--acc2:#12332f;--norm:#64748b;--warnbg:#33260f;--warn:#f0b35a;--err:#f87171}}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-text-size-adjust:100%}
#app{max-width:560px;margin:0 auto;padding:16px 16px 96px}
h1{font-size:22px;margin:4px 0 12px}h2{font-size:17px;margin:0 0 10px}
.card{background:var(--card);border-radius:var(--r);padding:16px;margin:0 0 14px;box-shadow:0 1px 2px rgba(0,0,0,.06)}
.mut{color:var(--mut);font-size:14px}.small{font-size:13px}
.row{display:flex;gap:10px;align-items:center}.row>*{flex:1}.between{justify-content:space-between}
label{display:block;font-size:14px;color:var(--mut);margin:10px 0 4px}
input,select,textarea{width:100%;font:inherit;padding:12px;border:1px solid var(--line);border-radius:12px;background:var(--bg);color:var(--fg)}
textarea{min-height:80px;font-size:14px;font-family:ui-monospace,monospace}
button{font:inherit;font-weight:600;border:0;border-radius:12px;padding:12px 16px;background:var(--acc);color:#fff;cursor:pointer;min-height:46px}
@media (prefers-color-scheme:dark){button{color:#06201d}}
button.sec{background:var(--acc2);color:var(--acc)}button.ghost{background:transparent;color:var(--acc);padding:8px}
button.danger{background:transparent;color:var(--err);border:1px solid var(--line)}
button:disabled{opacity:.5}
.full{width:100%;margin-top:14px}
.big{font-size:44px;font-weight:700;letter-spacing:-1px;line-height:1}
.seg{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;background:var(--bg);padding:4px;border-radius:14px}
.seg button{background:transparent;color:var(--fg);padding:10px 4px;font-size:14px;min-height:44px}
.seg button.on{background:var(--acc);color:#fff}
@media (prefers-color-scheme:dark){.seg button.on{color:#06201d}}
.pill{display:inline-block;padding:3px 10px;border-radius:99px;font-size:13px;font-weight:600}
.pc{background:rgba(22,163,74,.15);color:var(--cheap)}.pn{background:rgba(148,163,184,.2);color:var(--mut)}.pe{background:rgba(220,38,38,.13);color:var(--exp)}
.banner{background:var(--warnbg);color:var(--warn);border-radius:12px;padding:12px;margin:0 0 14px;font-size:15px}
.banner.upd a{color:inherit;font-weight:600}
.banner.ok{background:var(--acc2,#e6f4f2);color:inherit}
.fctip{font-size:14px;min-height:1.5em;margin:0 0 4px}
.legend i.dash{background:none;border-top:2px dashed #ea580c;height:0;border-radius:0;width:14px;align-self:center}
.tbl{width:100%;border-collapse:collapse;font-size:14px;font-variant-numeric:tabular-nums}.tbl th{font-weight:600;color:var(--mut);font-size:12px;text-align:right;padding:4px 2px}.tbl td{text-align:right;padding:5px 2px;border-top:1px solid var(--line)}.tbl th:first-child,.tbl td:first-child{text-align:left}
h3.tag{font-size:13px;margin:16px 0 6px;display:inline-block;padding:3px 9px;border-radius:999px;background:var(--bg);color:var(--mut);text-transform:uppercase;letter-spacing:.04em}h3.tag.skarp{background:#ea580c22;color:#ea580c}
.cheaph li{padding:8px 0}.cheaph li span:first-child{min-width:5.5em}
.errrow{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.errrow div{display:flex;flex-direction:column}.errrow b{font-size:17px}
.housebar{margin:0 0 14px}.housebar button{font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.updguide ol{padding-left:22px;margin:6px 0 12px}.updguide li{margin:6px 0}
.copysrc{height:70px;margin-top:10px;font:12px ui-monospace,Menlo,monospace}
.err{color:var(--err);font-size:14px;margin-top:8px}
.stepper{display:flex;align-items:center;gap:12px}.stepper button{width:56px;font-size:24px;padding:6px}
.stepper .val{flex:1;text-align:center;font-size:32px;font-weight:700}
.chart{display:flex;align-items:flex-end;gap:1px;height:130px;margin-top:8px;position:relative}
.chart div{flex:1;border-radius:3px 3px 0 0;min-height:2px}
.chart .c{background:var(--cheap)}.chart .n{background:var(--norm)}.chart .e{background:var(--exp)}
.chart .now{outline:2px solid var(--fg);outline-offset:1px}
.axis{display:flex;justify-content:space-between;font-size:12px;color:var(--mut);margin-top:4px}
.legend{display:flex;gap:14px;font-size:13px;color:var(--mut);margin-top:8px}
.legend i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:4px;vertical-align:-1px}
nav{position:fixed;left:0;right:0;bottom:0;background:var(--card);border-top:1px solid var(--line);display:flex;padding:6px 6px calc(6px + env(safe-area-inset-bottom))}
nav button{flex:1;min-width:0;background:transparent;color:var(--mut);font-size:13px;padding:6px;min-height:52px;font-weight:600}
nav button.on{color:var(--acc)}
nav svg{display:block;margin:0 auto 2px;width:22px;height:22px}
.list{margin:0;padding:0;list-style:none}.list li{padding:10px 0;border-top:1px solid var(--line)}.list li:first-child{border-top:0}
.toast{position:fixed;left:50%;bottom:90px;transform:translateX(-50%);background:var(--fg);color:var(--bg);padding:10px 16px;border-radius:12px;font-size:14px;max-width:90%;z-index:9;box-shadow:0 4px 12px rgba(0,0,0,.2)}
.steps{display:flex;gap:6px;margin:0 0 14px}.steps span{flex:1;height:5px;border-radius:5px;background:var(--line)}.steps span.on{background:var(--acc)}
.chk{display:flex;gap:10px;align-items:center;margin-top:12px}.chk input{width:22px;height:22px}
.pick{display:block;width:100%;text-align:left;background:var(--bg);color:var(--fg);border:1px solid var(--line);margin-top:8px;font-weight:500}
.pick.on{border-color:var(--acc);background:var(--acc2)}
a{color:var(--acc)}
.spin{display:inline-block;width:18px;height:18px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:s .7s linear infinite;vertical-align:-3px}
@keyframes s{to{transform:rotate(360deg)}}
.center{text-align:center;padding:60px 0;color:var(--mut)}
.htip{position:absolute;top:4px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:6px 10px;font-size:14px;line-height:1.5;box-shadow:0 4px 14px rgba(0,0,0,.15);pointer-events:none;white-space:nowrap}
.htip i{display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:6px}
.quick{display:flex;gap:10px;margin:0 0 14px}.quick>*{flex:1}
.qbtn{display:flex;flex-direction:column;align-items:flex-start;gap:2px;text-align:left;color:#fff;font-size:17px;min-height:76px;border-radius:var(--r);padding:12px 14px}
.qbtn svg{width:24px;height:24px}.qbtn span{font-size:13px;font-weight:500;opacity:.9}
.qbtn.cold,.card.qcold{background:#2563eb}.qbtn.hot,.card.qhot{background:#ea580c}
.card.qcold,.card.qhot{color:#fff}.card.qcold button,.card.qhot button{white-space:nowrap;padding:10px 14px;color:#fff}
.card.qcold .mut,.card.qhot .mut{color:rgba(255,255,255,.85)}
.card.qcold button.sec,.card.qhot button.sec{background:rgba(255,255,255,.2)}
.card.qcold button.danger,.card.qhot button.danger{border-color:rgba(255,255,255,.5)}
@media (prefers-color-scheme:dark){.qbtn.cold,.card.qcold{background:#1d4ed8}.qbtn.hot,.card.qhot{background:#c2410c}}
</style>
</head>
<body>
<div id="app"><div class="center"><span class="spin"></span></div></div>
<div id="nav"></div>
<script>
var BOOT = { k: '', url: '', v: '' };
/*BOOT*/
var T = null;
try { T = localStorage.getItem('vp_token'); } catch (e) {}
if (BOOT.k) T = BOOT.k;
var S = { tab: 'home', st: null, draft: null, guide: null, timer: null, house: '' };
try { S.house = localStorage.getItem('vp_house') || ''; } catch (e) {}

function store(t) { T = t; try { if (t) localStorage.setItem('vp_token', t); else localStorage.removeItem('vp_token'); } catch (e) {} }
function $(id) { return document.getElementById(id); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function val(id) { var el = $(id); return el ? el.value : ''; }
function toast(m) { var d = document.createElement('div'); d.className = 'toast'; d.textContent = m; document.body.appendChild(d); setTimeout(function () { d.remove(); }, 3500); }
function fmtT(ms) { return new Date(ms).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Stockholm' }); }
function fmtDT(ms) { return new Date(ms).toLocaleString('sv-SE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Stockholm' }); }
function dayK(ms) { return new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' }); }
function kr(ore) { return (ore / 100).toFixed(2).replace('.', ','); }
function deg(t) { return t == null ? '–' : String(Math.round(t * 10) / 10).replace('.', ','); }

var MODES = { heat: 'Värme', cool: 'Kyla', fan: 'Fläkt', dry: 'Avfukta', auto: 'Auto' };
var FANS = { auto: 'Auto', quiet: 'Tyst', low: 'Låg', medium_low: 'Låg-medel', medium: 'Medel', medium_high: 'Medel-hög', high: 'Hög', strong: 'Max' };
var CLS = { c: ['Billigt', 'pc'], n: ['Normalt', 'pn'], e: ['Dyrt', 'pe'] };

/* Åtgärder gäller det valda huset om inget annat anges. */
function withHouse(p) { p = p || {}; if (S.house && p.house === undefined) p.house = S.house; return p; }
function call(action, payload) {
  return new Promise(function (res, rej) {
    google.script.run
      .withSuccessHandler(function (r) {
        if (!r) return rej(new Error('Tomt svar från servern'));
        if (r.ok) return res(r.data);
        if (r.auth) { store(null); viewLogin(r.error); }
        rej(new Error(r.error));
      })
      .withFailureHandler(function (e) { rej(new Error((e && e.message) || String(e))); })
      .api(T, action, withHouse(payload));
  });
}

/* Kör en åtgärd med laddindikator på knappen */
function busy(btn, promise, okMsg) {
  var txt = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spin"></span>'; }
  return promise.then(function (r) { if (okMsg) toast(okMsg); return r; })
    .catch(function (e) { toast(e.message); throw e; })
    .finally(function () { if (btn && btn.isConnected) { btn.disabled = false; btn.innerHTML = txt; } });
}

function render(html, showNav) {
  // Samma vy som förut (t.ex. efter + eller −): behåll scrollpositionen.
  var key = (T ? S.tab : 'out') + (S.guide ? 'g' + S.guide.step : '');
  var y = window.scrollY;
  if (S.newVer && S.st) html = '<div class="banner upd">Ny version ' + esc(S.st.version) + ' är installerad. ' +
    (reloadUrl() ? '<a href="' + esc(reloadUrl()) + '" target="_top">Tryck här för att ladda om</a>' : 'Ladda om sidan') + '.</div>' + html;
  $('app').innerHTML = html;
  $('nav').innerHTML = showNav ? navHtml() : '';
  window.scrollTo(0, key === S.viewKey ? y : 0);
  S.viewKey = key;
}

var ICONS = {
  home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 11l9-8 9 8v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z"/></svg>',
  history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 15l4-5 3 3 5-7"/></svg>',
  prices: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 20V10M10 20V4M16 20v-8M22 20H2"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>'
};
function navHtml() {
  var t = [['home', 'Hem'], ['prices', 'Elpris'], ['history', 'Historik'], ['settings', 'Inställningar']];
  return '<nav>' + t.map(function (x) {
    return '<button class="' + (S.tab === x[0] ? 'on' : '') + '" onclick="go(\'' + x[0] + '\')">' + ICONS[x[0]] + x[1] + '</button>';
  }).join('') + '</nav>';
}
function go(tab) { S.tab = tab; if (tab === 'home') refresh(); else draw(); }

/* ---------- Start ---------- */
function boot() {
  call('bootstrap').then(function (b) {
    if (b.needsFirstUser) return viewFirst();
    if (T) return refresh();
    viewLogin();
  }).catch(function (e) {
    render('<div class="card"><h2>Kunde inte starta</h2><p class="err">' + esc(e.message) + '</p><button onclick="boot()">Försök igen</button></div>');
  });
}

function viewLogin(msg) {
  render('<h1>Värmepumpen</h1><div class="card"><h2>Logga in</h2>' +
    '<form onsubmit="doLogin(event)"><label>Namn</label><input id="ln" autocomplete="username" autocapitalize="none">' +
    '<label>Lösenord</label><input id="lp" type="password" autocomplete="current-password">' +
    '<div id="lerr" class="err">' + esc(msg || '') + '</div>' +
    '<button class="full" id="lbtn">Logga in</button></form></div>');
}
function doLogin(ev) {
  ev.preventDefault();
  busy($('lbtn'), call('login', { name: val('ln'), password: val('lp') })).then(function (r) {
    store(r.token); S.tab = 'home'; keepLogin(refresh);
  }).catch(function (e) { $('lerr').textContent = e.message; });
}

/* Adress med inloggningen i, så att den överlever att Safari rensar lagringen. */
function keepUrl() { return BOOT.url ? BOOT.url + '?k=' + encodeURIComponent(T) : ''; }
function keepLogin(next) {
  if (!BOOT.url || BOOT.k === T) return next();
  render('<h1>Du är inloggad</h1><div class="card"><h2>Förbli inloggad</h2>' +
    '<p>Tryck <b>Fortsätt</b> så sparas inloggningen i appens adress. Då är du inloggad tills du loggar ut – även när Safari stängts eller telefonen startats om.</p>' +
    '<p class="mut">Lägg sedan till appen på hemskärmen: <b>Dela → Lägg till på hemskärmen</b>.</p>' +
    '<a href="' + esc(keepUrl()) + '" target="_top"><button class="full">Fortsätt</button></a>' +
    '<button class="ghost full" onclick="keepSkip()">Inte nu</button>' +
    '<p class="mut small">Dela inte den här adressen – den loggar in som dig. Ge andra appens vanliga adress så loggar de in med eget lösenord.</p></div>');
  S.keepNext = next;
}
function keepSkip() { var n = S.keepNext; S.keepNext = null; if (n) n(); }

function viewFirst() {
  render('<h1>Välkommen!</h1><div class="card"><h2>Skapa ditt konto</h2>' +
    '<p class="mut">Installationskoden visades i körningsloggen när du körde funktionen <b>setup</b> i Apps Script-redigeraren.</p>' +
    '<form onsubmit="doFirst(event)"><label>Installationskod</label><input id="fc" autocapitalize="characters">' +
    '<label>Ditt namn</label><input id="fn" autocomplete="username">' +
    '<label>Lösenord (minst 8 tecken)</label><input id="fp" type="password" autocomplete="new-password">' +
    '<label>Lösenord igen</label><input id="fp2" type="password" autocomplete="new-password">' +
    '<div id="ferr" class="err"></div><button class="full" id="fbtn">Skapa konto</button></form></div>');
}
function doFirst(ev) {
  ev.preventDefault();
  if (val('fp') !== val('fp2')) { $('ferr').textContent = 'Lösenorden matchar inte'; return; }
  busy($('fbtn'), call('createFirstUser', { code: val('fc'), name: val('fn'), password: val('fp') })).then(function (r) {
    store(r.token); S.guide = { step: 1 }; keepLogin(refresh);
  }).catch(function (e) { $('ferr').textContent = e.message; });
}

/* ---------- Data ---------- */
function refresh(btn) {
  var p = call('status', btn ? { fresh: true } : {});
  if (btn) busy(btn, p);
  return p.then(function (st) {
    // Servern har en nyare version än sidan: ladda om sidan automatiskt (en gång).
    if (BOOT.v && st.version && st.version !== BOOT.v && !S.reloading) { S.reloading = true; autoReload(); }
    S.st = st;
    if (st.house && st.house !== S.house) { S.house = st.house; try { localStorage.setItem('vp_house', st.house); } catch (e) {} }
    if (!S.draftDirty) { S.draft = null; S.tdraft = null; }
    if (st.me.a && st.needsSetup && !S.guide) S.guide = { step: 1 };
    draw();
  }).catch(function (e) {
    if (T && !S.st) render('<div class="card"><p class="err">' + esc(e.message) + '</p><button onclick="refresh()">Försök igen</button></div>');
  });
}

function draw() {
  if (!S.st) return refresh();
  if (S.guide) return viewGuide();
  if (S.tab === 'prices') return viewPrices();
  if (S.tab === 'history') return viewHistory();
  if (S.tab === 'settings') return viewSettings();
  viewHome();
}

/* ---------- Husväljare ---------- */
function houseBar() {
  var hs = (S.st && S.st.houses) || [];
  if (hs.length < 2) return '';
  return '<div class="seg housebar" style="grid-template-columns:repeat(' + hs.length + ',1fr)">' + hs.map(function (x) {
    return '<button class="' + (x.id === S.st.house ? 'on' : '') + '" onclick="pickHouse(\'' + esc(x.id) + '\')">' + esc(x.name) + '</button>';
  }).join('') + '</div>';
}
function pickHouse(id) {
  if (id === S.house) return;
  S.house = id; try { localStorage.setItem('vp_house', id); } catch (e) {}
  S.draft = null; S.tdraft = null; S.draftDirty = false; S.sendMsg = ''; clearTimeout(S.sendT);
  HIST.data = null; S.pods = null;
  refresh();
}
function houseName() { var st = S.st; return st && st.cfg && st.cfg.name ? st.cfg.name : ''; }

/* ---------- Hem ---------- */
function viewHome() {
  var st = S.st, c = st.cfg, pod = st.pod, h = houseBar();
  if (st.noAccess) {
    render('<h1>Värmepumpen</h1><div class="card"><p>Du har inte tillgång till något hus än. Be en administratör.</p></div>', true);
    return;
  }
  if (!st.configured) {
    render(h + '<h1>' + esc(c.name || 'Värmepumpen') + '</h1><div class="card"><p>Ingen pump är vald för ' + esc(c.name) + ' än.</p>' +
      (st.me.a ? '<button class="full" onclick="go(\'settings\')">Välj pump under Inställningar</button>' : '<p class="mut">Be en administratör välja pump.</p>') + '</div>', true);
    return;
  }
  var ac = pod ? pod.acState : {};
  h += '<div class="row between"><div><h1 style="margin-bottom:0">' + esc(st.houses.length > 1 ? c.name : ((pod && pod.room) || c.podName)) + '</h1>' +
    (st.houses.length > 1 ? '<div class="mut small" style="margin-bottom:12px">' + esc((pod && pod.room) || c.podName) + '</div>' : '<div style="height:12px"></div>') + '</div>' +
    '<button class="ghost" style="flex:0" onclick="refresh(this)">Uppdatera</button></div>';
  if (st.newVersion) h += '<div class="banner upd">Version ' + esc(st.newVersion) + ' finns. ' +
    '<a href="#" onclick="showUpd();return false">Uppdatera</a></div>';
  if (st.podErr) h += '<div class="banner">' + esc(st.podErr) + '</div>';
  if (st.priceErr && c.mode === 'smart') h += '<div class="banner">' + esc(st.priceErr) + '</div>';
  else if (st.priceLate && c.mode === 'smart') h += '<div class="banner">' + esc(st.priceLate) + '</div>';
  if (pod && !pod.alive) h += '<div class="banner">Sensibo-enheten verkar vara offline.</div>';
  h += '<div class="card"><div class="row between"><div><div class="big">' + deg(pod && pod.temp) + '°</div>' +
    '<div class="mut">Inne' + (pod && pod.hum != null ? ' · ' + Math.round(pod.hum) + ' %' : '') + (pod && pod.at ? ' · ' + fmtT(pod.at) : '') + '</div></div>' +
    '<div style="text-align:right"><div style="font-size:20px;font-weight:700">' + (ac.on ? esc(MODES[ac.mode] || ac.mode) + ' ' + deg(ac.targetTemperature) + '°' : 'Av') + '</div>' +
    '<div class="mut">Pumpen just nu</div></div></div></div>';

  var qa = st.state.coldUntil > Date.now(), qd = st.state.coldDir;
  if (qa) {
    var hot = qd === 'hot';
    h += '<div class="card ' + (hot ? 'qhot' : 'qcold') + '"><div class="row between"><div><b>' + (hot ? 'Jag svettas' : 'Jag fryser') + '</b><div class="mut">' + esc(st.desired ? st.desired.text : '') + ' till ' + fmtT(st.state.coldUntil) + '</div></div>' +
      '<button class="sec" style="flex:0" onclick="quick(\'' + qd + '\', true, this)">+' + deg(hot ? c.hotHours : c.coldHours) + ' h</button>' +
      '<button class="danger" style="flex:0;margin:0" onclick="quick(\'' + qd + '\', false, this)">Avbryt</button></div></div>';
  }
  h += '<div class="quick">' +
    (qa && qd === 'cold' ? '' : '<button class="qbtn cold" onclick="quick(\'cold\', true, this)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 2v20M4.9 6l14.2 12M19.1 6L4.9 18M9 3.5l3 2.5 3-2.5M9 20.5l3-2.5 3 2.5"/></svg>Jag fryser<span>+' + deg(c.coldBoost) + '° i ' + deg(c.coldHours) + ' h</span></button>') +
    (qa && qd === 'hot' ? '' : '<button class="qbtn hot" onclick="quick(\'hot\', true, this)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>Jag svettas<span>−' + deg(c.hotDrop) + '° i ' + deg(c.hotHours) + ' h</span></button>') +
    '</div>';

  if (st.state.remoteSince && c.mode !== 'manual' && c.respectExternal && !(st.state.coldUntil > Date.now())) {
    var mn = { smart: 'Elpris', away: 'Borta', off: 'Av' }[c.mode] || 'Elpris';
    var rs = st.state.remoteSince, when = dayK(rs) === dayK(Date.now()) ? fmtT(rs) : fmtDT(rs);
    h += '<div class="banner">Fjärrkontrollen styr sedan ' + when + ' – tryck ' + mn + ' för att återuppta.' +
      '<button class="sec full" onclick="setMode(\'' + c.mode + '\', this)">' + mn + '</button></div>';
  }

  var modes = [['smart', 'Elpris'], ['manual', 'Manuell'], ['away', 'Borta'], ['off', 'Av']];
  h += '<div class="card"><h2>Läge</h2><div class="seg">' + modes.map(function (m) {
    return '<button class="' + (c.mode === m[0] ? 'on' : '') + '" onclick="setMode(\'' + m[0] + '\', this)">' + m[1] + '</button>';
  }).join('') + '</div>' + modeControl(st) + '</div>';
  if (c.mode === 'manual') h += manualCard();

  if (st.now) {
    h += '<div class="card"><div class="row between"><div><div class="mut">Elpris nu · ' + esc(c.area) + '</div><div style="font-size:26px;font-weight:700">' + kr(st.now[1]) + ' kr/kWh</div></div>' +
      '<div style="text-align:right"><span class="pill ' + CLS[st.now[2]][1] + '">' + CLS[st.now[2]][0] + '</span></div></div>' +
      chartHtml(st.plan.filter(function (x) { return dayK(x[0]) === dayK(Date.now()); }), st.len) + '</div>';
  } else if (c.mode !== 'smart' && st.priceErr) {
    h += '<div class="card"><p class="mut">' + esc(st.priceErr) + '</p></div>';
  }

  if (st.state.msg) h += '<p class="mut small">Senaste körning ' + (st.state.lastTick ? fmtT(st.state.lastTick) : '') + ': ' + esc(st.state.msg) + '</p>';
  render(h, true);
}

/* Samma avrundning som servern: närmaste temperatur i pumpens lista. */
function clampT(st, t) {
  var m = st.cfg.pumpMode, v = st.caps && st.caps[m] && st.caps[m].t;
  if (!v || !v.length) return Math.round(t);
  var best = v[0];
  v.forEach(function (x) { if (Math.abs(x - t) < Math.abs(best - t)) best = x; });
  return best;
}

/* Läget styr vilken temperatur − och + ändrar:
   Elpris = grundtemperaturen, Borta = borta-temperaturen, Manuell = pumpen direkt. */
function modeControl(st) {
  var c = st.cfg, h = '';
  if (c.mode === 'smart' || c.mode === 'away') {
    var key = c.mode === 'smart' ? 'comfort' : 'awayTemp';
    if (S.tdraft == null || S.tdraftKey !== key) { S.tdraft = c[key]; S.tdraftKey = key; }
    var b = S.tdraft;
    h += '<label>' + (c.mode === 'smart' ? 'Grundtemperatur' : 'Temperatur medan ni är borta') + '</label>' +
      '<div class="stepper"><button class="sec" onclick="stepBase(-1)" aria-label="Sänk">−</button><div class="val">' + deg(b) + '°</div>' +
      '<button class="sec" onclick="stepBase(1)" aria-label="Höj">+</button></div>';
    if (c.mode === 'smart') {
      var heat = c.pumpMode !== 'cool';
      var cheap = heat ? b + c.boost : b - c.boost, dear = heat ? Math.max(c.minTemp, b - c.lower) : b + c.lower;
      // Visa det pumpen faktiskt får: närmaste temperatur som pumpen klarar.
      // Exakt det servern skickar till pumpen för den här grundtemperaturen (gränsen "Aldrig lägre än" ingår).
      var row = st.smartTable && st.smartTable[String(b)];
      if (row) { cheap = row[0]; dear = row[2]; } else { cheap = clampT(st, cheap); dear = clampT(st, dear); }
      var norm = row ? row[1] : clampT(st, b);
      // Har värdet avrundats till ett steg pumpen klarar visas det framräknade inom parentes.
      var note = function (sent, i) { var w = row && row[i + 3]; return w != null && w !== sent ? ' (pumpen klarar inte ' + deg(w) + '°)' : ''; };
      h += '<p class="mut small" style="margin:10px 0 0;text-align:center">Billig el ' + deg(cheap) + '°' + note(cheap, 0) + ' · normal ' + deg(norm) + '°' + note(norm, 1) +
        ' · dyr el ' + deg(dear) + '°' + note(dear, 2) + '</p>';
    }
    h += '<p id="sendst" class="small" style="margin:6px 0 0;text-align:center;min-height:1.4em;color:var(--acc)">' + esc(S.sendMsg || '') + '</p>';
  } else if (c.mode === 'manual') {
    h += '<p class="mut" style="margin:10px 0 0">Appen styr inte pumpen automatiskt. Ställ in den här nedanför.</p>';
  } else {
    h += '<p class="mut" style="margin:10px 0 0">Pumpen hålls avstängd.</p>';
  }
  if (st.desired && c.mode !== 'manual') h += '<p style="margin:8px 0 0"><b>' + esc(st.desired.why) + '</b> → ' + esc(st.desired.text) +
    (st.desired.want != null ? ' <span class="mut">(pumpen klarar inte ' + deg(st.desired.want) + '°)</span>' : '') + '</p>';
  return h;
}

/* Skickar ändringen en sekund efter sista trycket, så att flera tryck blir ett anrop. */
function later(fn) {
  S.draftDirty = true;
  clearTimeout(S.sendT);
  S.sendT = setTimeout(fn, 1000);
}
function done(msg) {
  S.draftDirty = false; S.sendMsg = msg;
  return refresh().then(function () {
    setTimeout(function () { S.sendMsg = ''; var el = $('sendst'); if (el) el.textContent = ''; }, 3000);
  });
}
function failed(e) { S.draftDirty = false; S.sendMsg = ''; toast(e.message); refresh(); }

function stepBase(dir) {
  var v = Math.min(30, Math.max(10, S.tdraft + dir));
  if (v === S.tdraft) return;
  S.tdraft = v; S.sendMsg = 'Sparas…'; viewHome();
  later(sendBase);
}
/* Skickar grundtemperaturen. Bara ett anrop i taget: trycker man igen medan det sparas skickas
   det senaste värdet direkt efteråt, så att sista trycket alltid vinner och värdet inte hoppar tillbaka. */
function sendBase() {
  if (S.baseBusy) { S.baseAgain = true; return; }
  S.baseBusy = true; S.baseAgain = false;
  var p = { resume: true, house: S.house }; p[S.tdraftKey] = S.tdraft;
  call('saveSettings', p).then(function () {
    S.baseBusy = false;
    if (S.baseAgain || S.sendT && S.tdraft !== p[S.tdraftKey]) { if (S.baseAgain) sendBase(); return; }
    return done('Sparat ✓ Pumpen är uppdaterad');
  }).catch(function (e) { S.baseBusy = false; S.baseAgain = false; failed(e); });
}

function quick(dir, on, btn) {
  busy(btn, call('cold', { dir: dir, on: on }), on ? (dir === 'hot' ? 'Temperaturen sänks' : 'Temperaturen höjs') : 'Avbrutet').then(function () { refresh(); });
}

function setMode(m, btn) {
  busy(btn, call('setMode', { mode: m })).then(function (msg) { toast(msg || 'Klart'); refresh(); });
}

function manualCard() {
  var st = S.st, caps = st.caps || {}, ac = (st.pod && st.pod.acState) || {};
  if (!S.draft) S.draft = { on: !!ac.on, mode: ac.mode || st.cfg.pumpMode, t: ac.targetTemperature, fan: ac.fanLevel };
  var d = S.draft, mc = caps[d.mode] || { t: [], f: [] };
  if (mc.t.length && (d.t == null || mc.t.indexOf(d.t) < 0)) d.t = nearest(mc.t, d.t == null ? 21 : d.t);
  if (mc.f.length && mc.f.indexOf(d.fan) < 0) d.fan = mc.f.indexOf('auto') >= 0 ? 'auto' : mc.f[0];
  var h = '<div class="card"><h2>Styr pumpen</h2>';
  h += '<div class="seg" style="grid-template-columns:1fr 1fr"><button class="' + (d.on ? 'on' : '') + '" onclick="S.draft.on=true;manualChanged()">På</button>' +
    '<button class="' + (!d.on ? 'on' : '') + '" onclick="S.draft.on=false;manualChanged()">Av</button></div>';
  if (d.on) {
    h += '<label>Driftläge</label><select onchange="S.draft.mode=this.value;manualChanged()">' + Object.keys(caps).map(function (m) {
      return '<option value="' + esc(m) + '"' + (m === d.mode ? ' selected' : '') + '>' + esc(MODES[m] || m) + '</option>';
    }).join('') + '</select>';
    if (mc.t.length) {
      h += '<label>Temperatur</label><div class="stepper"><button class="sec" onclick="stepT(-1)">−</button><div class="val">' + deg(d.t) + '°</div><button class="sec" onclick="stepT(1)">+</button></div>';
    }
    if (mc.f.length) {
      h += '<label>Fläkt</label><select onchange="S.draft.fan=this.value;manualChanged()">' + mc.f.map(function (f) {
        return '<option value="' + esc(f) + '"' + (f === d.fan ? ' selected' : '') + '>' + esc(FANS[f] || f) + '</option>';
      }).join('') + '</select>';
    }
  }
  h += '<p id="sendst" class="small" style="margin:12px 0 0;text-align:center;min-height:1.4em;color:var(--acc)">' + esc(S.sendMsg || 'Ändringar skickas till pumpen direkt.') + '</p>';
  return h + '</div>';
}
function nearest(arr, t) { var b = arr[0]; arr.forEach(function (v) { if (Math.abs(v - t) < Math.abs(b - t)) b = v; }); return b; }
function stepT(dir) {
  var mc = (S.st.caps || {})[S.draft.mode]; if (!mc || !mc.t.length) return;
  var i = mc.t.indexOf(S.draft.t) + dir; if (i < 0 || i >= mc.t.length) return;
  S.draft.t = mc.t[i]; manualChanged();
}
function manualChanged() {
  S.sendMsg = 'Skickas…'; viewHome();
  later(sendManual);
}
function sendManual() {
  var d = S.draft;
  var p = d.on ? { on: true, mode: d.mode, t: d.t, fan: d.fan } : { on: false };
  call('manual', p).then(function () { S.draft = null; return done('Skickat till pumpen ✓'); }).catch(failed);
}

/* ---------- Elpris ---------- */
function chartHtml(plan, len) {
  if (!plan.length) return '';
  var max = Math.max.apply(null, plan.map(function (x) { return x[1]; }).concat([1]));
  var now = Date.now();
  var bars = plan.map(function (x) {
    var on = x[0] <= now && now < x[0] + len;
    return '<div class="' + x[2] + (on ? ' now' : '') + '" style="height:' + Math.max(2, Math.round(Math.max(0, x[1]) / max * 100)) + '%" title="' + fmtT(x[0]) + ' ' + kr(x[1]) + ' kr"></div>';
  }).join('');
  var mid = plan[Math.floor(plan.length / 2)][0];
  return '<div class="chart">' + bars + '</div><div class="axis"><span>' + fmtT(plan[0][0]) + '</span><span>' + fmtT(mid) + '</span><span>' + fmtT(plan[plan.length - 1][0] + len) + '</span></div>' +
    '<div class="legend"><span><i style="background:var(--cheap)"></i>Billigt</span><span><i style="background:var(--norm)"></i>Normalt</span><span><i style="background:var(--exp)"></i>Dyrt</span></div>';
}

/* ---------- Historik ---------- */
var HIST = { data: null, hours: 24 };
function viewHistory() {
  var h = houseBar() + '<h1>Historik' + (S.st.houses.length > 1 ? ' – ' + esc(houseName()) : '') + '</h1><div class="card"><div class="seg histseg" style="grid-template-columns:1fr 1fr;margin-bottom:12px">' +
    '<button class="' + (HIST.hours === 24 ? 'on' : '') + '" onclick="HIST.hours=24;drawHist()">Senaste dygnet</button>' +
    '<button class="' + (HIST.hours === 72 ? 'on' : '') + '" onclick="HIST.hours=72;drawHist()">3 dygn</button></div>' +
    '<div id="hc" style="height:240px"><div class="center" style="padding:90px 0"><span class="spin"></span></div></div>' +
    '<div class="legend"><span><i style="background:var(--acc)"></i>Inne</span><span><i style="background:#ea580c"></i>Inställt</span><span><i style="background:var(--norm);opacity:.5"></i>Elpris</span></div></div>' +
    '<div id="hstats"></div>' +
    '<p class="mut small">En mätpunkt sparas var 15:e minut. Historiken sparas i 3 dygn.</p>';
  render(h, true);
  call('history').then(function (d) { HIST.data = d; drawHist(); }).catch(function (e) { $('hc').innerHTML = '<p class="err">' + esc(e.message) + '</p>'; });
}
function drawHist() {
  if (S.tab !== 'history') return;
  if (!$('hc') || !document.querySelector('.histseg')) return viewHistory();
  var segs = document.querySelectorAll('.histseg button');
  if (segs.length === 2) { segs[0].className = HIST.hours === 24 ? 'on' : ''; segs[1].className = HIST.hours === 72 ? 'on' : ''; }
  var el = $('hc'), d = HIST.data || [], now = Date.now() / 60000, from = now - HIST.hours * 60;
  var pts = d.filter(function (x) { return x[0] >= from; });
  if (pts.length < 2) { el.innerHTML = '<p class="mut" style="padding-top:80px;text-align:center">Ingen historik än. Den fylls på var 15:e minut.</p>'; $('hstats').innerHTML = ''; return; }
  var W = el.clientWidth, H = 240, L = 30, Rm = 34, T = 10, B = 24, iw = W - L - Rm, ih = H - T - B;
  var temps = [];
  pts.forEach(function (x) { if (x[1] != null) temps.push(x[1] / 10); if (x[2]) temps.push(x[2] / 10); });
  var lo = Math.floor(Math.min.apply(null, temps) - 0.5), hi = Math.ceil(Math.max.apply(null, temps) + 0.5);
  var pmax = Math.max.apply(null, pts.map(function (x) { return x[3] || 0; }).concat([50]));
  function X(m) { return L + (m - from) / (now - from) * iw; }
  function Y(t) { return T + (hi - t) / (hi - lo) * ih; }
  var g = '';
  var step = hi - lo > 8 ? 2 : 1;
  for (var t = lo; t <= hi; t += step) g += '<line x1="' + L + '" x2="' + (L + iw) + '" y1="' + Y(t) + '" y2="' + Y(t) + '" stroke="var(--line)"/><text x="' + (L - 6) + '" y="' + (Y(t) + 4) + '" text-anchor="end">' + t + '°</text>';
  var pk = Math.ceil(pmax / 100);
  g += '<text x="' + (L + iw + 4) + '" y="' + (T + 10) + '">' + pk + ' kr</text><text x="' + (L + iw + 4) + '" y="' + (T + ih) + '">0</text>';
  var bw = Math.max(1, iw / (HIST.hours * 4) - 0.5);
  pts.forEach(function (x) { if (x[3] == null) return; var bh = Math.max(0, x[3]) / (pk * 100) * ih; g += '<rect x="' + (X(x[0]) - bw / 2) + '" y="' + (T + ih - bh) + '" width="' + bw + '" height="' + bh + '" fill="var(--norm)" opacity=".28"/>'; });
  var tgt = '', inn = '', prev = null;
  pts.forEach(function (x) {
    if (x[2]) { tgt += (prev && prev[2] ? ' L' + X(x[0]) + ' ' + Y(prev[2] / 10) + ' L' : ' M') + X(x[0]) + ' ' + Y(x[2] / 10); }
    prev = x;
  });
  prev = null;
  pts.forEach(function (x) { if (x[1] != null) { inn += (prev && prev[1] != null && x[0] - prev[0] < 45 ? ' L' : ' M') + X(x[0]) + ' ' + Y(x[1] / 10); } prev = x; });
  g += '<path d="' + tgt + '" fill="none" stroke="#ea580c" stroke-width="2" stroke-dasharray="5 4"/>';
  g += '<path d="' + inn + '" fill="none" stroke="var(--acc)" stroke-width="2.5" stroke-linejoin="round"/>';
  var stepH = HIST.hours === 24 ? 6 : 24;
  var first = Math.ceil(from / (stepH * 60)) * stepH * 60;
  for (var m = first; m <= now; m += stepH * 60) {
    var lbl = HIST.hours === 24 ? fmtT(m * 60000) : new Date(m * 60000).toLocaleDateString('sv-SE', { weekday: 'short', timeZone: 'Europe/Stockholm' });
    g += '<line x1="' + X(m) + '" x2="' + X(m) + '" y1="' + T + '" y2="' + (T + ih) + '" stroke="var(--line)"/><text x="' + X(m) + '" y="' + (H - 6) + '" text-anchor="middle">' + lbl + '</text>';
  }
  g += '<g id="hcur" style="display:none"><line id="hcl" y1="' + T + '" y2="' + (T + ih) + '" stroke="var(--fg)" stroke-width="1"/>' +
    '<circle id="hct" r="4" fill="#ea580c" stroke="var(--card)" stroke-width="2"/><circle id="hci" r="5.5" fill="var(--acc)" stroke="var(--card)" stroke-width="2"/></g>';
  el.innerHTML = '<svg width="' + W + '" height="' + H + '" style="display:block;font-size:12px;fill:var(--mut)">' + g + '</svg><div id="htip" class="htip" hidden></div>';
  el.style.position = 'relative';
  el.style.touchAction = 'pan-y';
  el.style.userSelect = 'none';
  HIST.geo = { pts: pts, X: X, Y: Y, L: L, iw: iw, W: W, from: from, now: now };
  el.onpointerdown = el.onpointermove = histCursor;
  el.onpointerup = el.onpointerleave = el.onpointercancel = function () { clearTimeout(HIST.ht); HIST.ht = setTimeout(hideCursor, 2500); };
  var ins = pts.filter(function (x) { return x[1] != null; }).map(function (x) { return x[1] / 10; });
  var avg = ins.reduce(function (a, b) { return a + b; }, 0) / ins.length;
  var onShare = pts.filter(function (x) { return x[2]; }).length / pts.length;
  $('hstats').innerHTML = '<div class="card"><div class="row between" style="text-align:center">' +
    '<div><div class="mut small">Snitt inne</div><b style="font-size:20px">' + deg(avg) + '°</b></div>' +
    '<div><div class="mut small">Lägst</div><b style="font-size:20px">' + deg(Math.min.apply(null, ins)) + '°</b></div>' +
    '<div><div class="mut small">Högst</div><b style="font-size:20px">' + deg(Math.max.apply(null, ins)) + '°</b></div>' +
    '<div><div class="mut small">Pumpen på</div><b style="font-size:20px">' + Math.round(onShare * 100) + ' %</b></div></div></div>';
}
window.addEventListener('resize', function () { if (S.tab === 'history' && HIST.data) drawHist(); });

/* Dra fingret (eller musen) över grafen för att se exakta värden */
function histCursor(e) {
  var g = HIST.geo, el = $('hc'); if (!g || !el) return;
  var x = e.clientX - el.getBoundingClientRect().left;
  if (x < g.L - 12 || x > g.L + g.iw + 12) return;
  clearTimeout(HIST.ht);
  var m = g.from + (x - g.L) / g.iw * (g.now - g.from), p = g.pts[0];
  g.pts.forEach(function (q) { if (Math.abs(q[0] - m) < Math.abs(p[0] - m)) p = q; });
  var px = g.X(p[0]);
  $('hcur').style.display = '';
  $('hcl').setAttribute('x1', px); $('hcl').setAttribute('x2', px);
  var ci = $('hci'), ct = $('hct');
  if (p[1] != null) { ci.style.display = ''; ci.setAttribute('cx', px); ci.setAttribute('cy', g.Y(p[1] / 10)); } else ci.style.display = 'none';
  if (p[2]) { ct.style.display = ''; ct.setAttribute('cx', px); ct.setAttribute('cy', g.Y(p[2] / 10)); } else ct.style.display = 'none';
  var ms = p[0] * 60000;
  var day = dayK(ms) === dayK(Date.now()) ? 'Idag' : new Date(ms).toLocaleDateString('sv-SE', { weekday: 'long', timeZone: 'Europe/Stockholm' });
  var tip = $('htip');
  tip.innerHTML = '<div class="mut small">' + esc(day.charAt(0).toUpperCase() + day.slice(1)) + ' ' + fmtT(ms) + '</div>' +
    '<div><i style="background:var(--acc)"></i>Inne <b>' + (p[1] != null ? deg(p[1] / 10) + '°' : '–') + '</b></div>' +
    '<div><i style="background:#ea580c"></i>Inställt <b>' + (p[2] ? deg(p[2] / 10) + '°' : 'Av') + '</b></div>' +
    '<div><i style="background:var(--norm)"></i>Elpris <b>' + (p[3] != null ? kr(p[3]) + ' kr' : '–') + '</b></div>';
  tip.hidden = false;
  var tw = tip.offsetWidth;
  var left = px < g.W / 2 ? px + 12 : px - tw - 12;
  tip.style.left = Math.max(0, Math.min(g.W - tw, left)) + 'px';
}
function hideCursor() {
  if ($('hcur')) $('hcur').style.display = 'none';
  if ($('htip')) $('htip').hidden = true;
}

function viewPrices() {
  var st = S.st, c = st.cfg, h = houseBar() + '<h1>Elpris' + (st.houses.length > 1 ? ' – ' + esc(houseName()) : '') + '</h1>';
  if (st.noAccess) { render(h + '<div class="card"><p>Du har inte tillgång till något hus än.</p></div>', true); return; }
  h += '<p class="mut" style="margin-top:-6px">Elområde <b>' + esc(c.area) + '</b> · spotpris från elprisetjustnu.se' +
    (Number(c.markup) ? ' + påslag ' + esc(String(c.markup).replace('.', ',')) + ' öre' : '') + (c.vat ? ', inkl. moms' : ', exkl. moms') + '</p>';
  if (st.priceErr) h += '<div class="banner">' + esc(st.priceErr) + '</div>';
  else if (st.priceLate) h += '<div class="banner">' + esc(st.priceLate) + '</div>';
  var groups = {};
  st.plan.forEach(function (x) { var k = dayK(x[0]); (groups[k] = groups[k] || []).push(x); });
  var today = dayK(Date.now());
  Object.keys(groups).forEach(function (k) {
    var g = groups[k];
    var prices = g.map(function (x) { return x[1]; });
    var avg = prices.reduce(function (a, b) { return a + b; }, 0) / prices.length;
    h += '<div class="card"><h2>' + (k === today ? 'Idag' : 'Imorgon') + '</h2>' +
      '<p class="mut" style="margin:0">Snitt ' + kr(avg) + ' · lägst ' + kr(Math.min.apply(null, prices)) + ' · högst ' + kr(Math.max.apply(null, prices)) + ' kr/kWh</p>' +
      chartHtml(g, st.len) + '</div>';
  });
  if (!Object.keys(groups).some(function (k) { return k !== today; })) h += '<p class="mut">Morgondagens priser visas när de finns, från kl. 13:30.</p>';
  h += fcCard(st);
  if (st.priceFetched) h += '<p class="mut small">Elpriset hämtades senast ' + fmtDT(st.priceFetched) + '. Morgondagens priser hämtas från kl. 13:30 (nytt försök var 15:e minut tills de finns).</p>';
  var now = Date.now();
  var rows = st.plan.filter(function (x) { return x[0] + st.len > now; }).slice(0, st.len < 3600000 ? 96 : 30);
  h += '<div class="card"><h2>Plan</h2><ul class="list">' + rows.map(function (x) {
    return '<li class="row between"><span>' + (dayK(x[0]) === today ? '' : 'imorgon ') + fmtT(x[0]) + '</span><span>' + kr(x[1]) + ' kr</span>' +
      '<span><span class="pill ' + CLS[x[2]][1] + '">' + CLS[x[2]][0] + '</span></span><span style="text-align:right">' + deg(x[3]) + '°</span></li>';
  }).join('') + '</ul><p class="mut small">Måltemperatur gäller i läget Elpris.</p></div>';
  render(h, true);
}

/* ---------- Prisgissning 7 dygn (visas bara, styr aldrig pumpen) ---------- */
var FCV = null;
var WD = ['sön', 'mån', 'tis', 'ons', 'tors', 'fre', 'lör'];
function wdName(ms) { var d = new Date(ms).toLocaleDateString('sv-SE', { weekday: 'short', timeZone: 'Europe/Stockholm' }); return d.replace('.', ''); }
function krs(ore) { return (ore / 100).toFixed(2).replace('.', ','); }
function isoWeek(k) {
  var d = new Date(Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)));
  var day = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - day + 3);
  var y0 = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((d - y0) / 864e5 - 3 + ((y0.getUTCDay() + 6) % 7)) / 7);
}
function fcCard(st) {
  var fc = st.fc || { pts: [] }, h = '<div class="card"><h2>Kommande 7 dygn</h2>';
  if (fc.v2) return fc2Card(fc);
  if (!fc.pts.length) return h + '<p class="mut">' + esc(fc.note || 'Gissningen räknas fram inom 5 minuter.') + '</p></div>';
  FCV = fc;
  h += '<div class="fctip" id="fctip">Tryck på grafen för pris och tid.</div>' + fcSvg(fc) +
    '<div class="legend"><span><i style="background:var(--acc)"></i>Verkligt pris</span>' +
    '<span><i class="dash"></i>Gissning</span><span><i style="background:#ea580c;opacity:.2"></i>Osäkerhet</span></div>';
  var e = fc.err || [];
  var ef = function (v) { return v == null ? '–' : krs(v) + ' kr'; };
  h += '<p class="small" style="margin:12px 0 4px"><b>Genomsnittligt fel</b> <span class="mut">(senaste 4 veckorna, per kWh)</span></p>' +
    '<div class="errrow"><div><span class="mut small">1–2 dagar fram</span><b>' + ef(e[0]) + '</b></div><div><span class="mut small">3–4 dagar</span><b>' + ef(e[1]) + '</b></div><div><span class="mut small">5–6 dagar</span><b>' + ef(e[2]) + '</b></div></div>';
  if (fc.weeks && fc.weeks.some(function (w) { return w[1] != null || w[2] != null || w[3] != null; })) {
    h += '<p class="small" style="margin:14px 0 2px"><b>Felet vecka för vecka</b></p>' + errSvg(fc.weeks) +
      '<div class="legend"><span><i style="background:var(--acc)"></i>1–2 d</span><span><i style="background:#ea580c"></i>3–4 d</span><span><i style="background:#7c3aed"></i>5–6 d</span></div>';
  } else {
    h += '<p class="mut small">Felet visas när gissningarna har kunnat jämföras med verkliga priser (efter några dygn). Gissningen lär sig och blir bättre över tid.</p>';
  }
  if (fc.model) {
    var ore = function (v) { return String(Math.round(Math.abs(v) * 10) / 10).replace('.', ','); };
    h += '<p class="mut small">Inlärt just nu: 1 m/s mer vind ≈ ' + (fc.model.bw <= 0 ? '−' : '+') + ore(fc.model.bw) + ' öre/kWh och 1° kallare ≈ ' +
      (fc.model.bt <= 0 ? '+' : '−') + ore(fc.model.bt) + ' öre/kWh i dygnets snitt' +
      (fc.model.bo ? ', helg och röda dagar ≈ ' + (fc.model.bo < 0 ? '−' : '+') + ore(fc.model.bo) + ' öre/kWh mot vardag' : '') +
      ' (räknat på ' + fc.model.n + ' dygn, nyare dygn väger tyngre).</p>';
  }
  h += '<p class="mut small">Gissningen bygger på dygnsformen för vardagar (senaste 14 dagarna) och för helger och röda dagar (senaste 28 dagarna) och väderprognos från Open-Meteo, och räknas om varje timme' +
    (fc.at ? ' (senast ' + fmtT(fc.at) + ')' : '') + '. Den styr aldrig pumpen.' + (fc.note ? ' ' + esc(fc.note) : '') + '</p>';
  return h + '</div>';
}
/* ---------- Modell 2 (SE3): graf, billigaste dygn/timmar och "Så bra har den gissat" ---------- */
function dayName(ms) {
  var k = dayK(ms), t = dayK(Date.now()), tm = dayK(Date.now() + 864e5);
  if (k === t) return 'Idag'; if (k === tm) return 'Imorgon';
  var d = new Date(ms + 12 * 3600e3).toLocaleDateString('sv-SE', { weekday: 'long', timeZone: 'Europe/Stockholm' });
  return d.charAt(0).toUpperCase() + d.slice(1);
}
function hoursTxt(hs) {   // [1,2,3,14] -> "01–04, 14"
  var out = [], i = 0;
  while (i < hs.length) { var j = i; while (j + 1 < hs.length && hs[j + 1] === hs[j] + 1) j++; out.push(pad2(hs[i]) + (j > i ? '–' + pad2(hs[j] + 1) : '')); i = j + 1; }
  return out.join(', ');
}
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function oreTxt(v) { return v == null ? '–' : String(Math.round(v)).replace('-', '−'); }
function fc2Card(fc) {
 var h = '<div class="card"><h2>Kommande 7 dygn</h2>';
  if (fc.wxNote) h += '<div class="banner warn" style="margin-bottom:10px">' + esc(fc.wxNote) + '</div>';
  if (!fc.pts.length) h += '<p class="mut">' + esc(fc.note || 'Gissningen räknas fram inom 5 minuter.') + '</p>';
  else {
    FCV = fc;
    h += '<div class="fctip" id="fctip">Tryck på grafen för pris och tid.</div>' + fcSvg(fc) +
      '<div class="legend" style="flex-wrap:wrap"><span><i style="background:var(--acc)"></i>Verkligt pris</span>' +
      '<span><i class="dash"></i>Gissning</span><span><i style="background:#ea580c;opacity:.2"></i>Osäkerhet (80 %)</span></div>';
  }
  if (fc.cheapDay) {
    var cd = fc.cheapDay;
    h += '<p style="margin:14px 0 2px"><b>Troligen billigaste dygn</b></p><p style="margin:0">' +
      (cd.sure ? esc(dayName(cd.ms)) + ' <span class="mut">· snitt ' + krs(cd.avg) + ' kr/kWh</span>'
               : 'Osäkert <span class="mut">– ' + esc(dayName(cd.ms)) + ' eller ' + esc(dayName(cd.alt).toLowerCase()) + ', skillnaden är mindre än det normala felet</span>') + '</p>';
  }
  if (fc.cheapHours && fc.cheapHours.length) {
    h += '<p style="margin:14px 0 4px"><b>Billigaste 4 timmar</b></p><ul class="list cheaph">' + fc.cheapHours.map(function (c) {
      return '<li class="row between"><span>' + esc(dayName(c.ms)) + '</span><span><b>' + hoursTxt(c.h) + '</b></span><span class="mut small" style="text-align:right">' +
        (c.sure ? krs(c.avg) + ' kr' + (c.g ? ' · gissning' : '') : 'Osäkert') + '</span></li>';
    }).join('') + '</ul>';
  }
  if (fc.eff) {
    var sg = function (v, inv) { if (v == null) return '–'; var x = inv ? -v : v; return (x < 0 ? '−' : '+') + String(Math.abs(Math.round(x * 10) / 10)).replace('.', ','); };
    h += '<p class="mut small" style="margin-top:12px">Inlärt just nu (öre/kWh i dygnets snitt): 1° kallare i Stockholm ' + sg(fc.eff.tS, true) +
      ', 1 m/s mer vind i Göteborg/Karlstad ' + sg(fc.eff.wS) + ', i Sundsvall ' + sg(fc.eff.wN) + ', i Nordtyskland ' + sg(fc.eff.wDE) +
      ', helg eller röd dag ' + sg(fc.eff.off) + ', mellandag hälften av det (räknat på ' + fc.eff.n + ' dygn, nyare väger tyngre).</p>';
  }
  h += '<p class="mut small">Gissningen bygger på dygnsmedel senaste 90 dygnen, dygnsformen (vardag/helg) och väderprognos från Open-Meteo (CC BY 4.0). Mer vind får aldrig höja gissat pris. Första gissade timmen börjar vid sista kända timpriset och glider sedan över mot modellens nivå (halva vägen efter ca 8 timmar), utan orimliga språng vid midnatt. ' +
    'Elpriser från elprisetjustnu.se. Räknas om när nya priser eller nytt väder kommer' + (fc.at ? ' (senast ' + fmtT(fc.at) + ')' : '') +
    '. Den styr aldrig pumpen.' + (fc.note ? ' ' + esc(fc.note) : '') + '</p></div>';
  return h + perfCard(fc);
}
function perfCard(fc) {
  var L = S.fcLead || 1, col = { 1: 3, 3: 4, 5: 5 }[L];
  var h = '<div class="card"><h2>Så bra har den gissat</h2>' +
    '<div class="seg" style="grid-template-columns:repeat(3,1fr);margin-bottom:10px">' + [1, 3, 5].map(function (l) {
      return '<button class="' + (l === L ? 'on' : '') + '" onclick="S.fcLead=' + l + ';viewPrices()">' + l + ' dag' + (l > 1 ? 'ar' : '') + ' före</button>';
    }).join('') + '</div>';
  var ser = (fc.series || []).filter(function (r) { return r[2] != null && r[col] != null; });
  if (ser.length >= 2) {
    h += perfSvg(ser, col) + '<div class="legend" style="flex-wrap:wrap"><span><i style="background:var(--acc)"></i>Verkligt</span>' +
      '<span><i class="dash" style="border-top-color:#94a3b8"></i>Gissat · testat bakåt</span><span><i style="background:#ea580c"></i>Gissat · skarpt</span></div>' +
      '<p class="mut small" style="margin:6px 0 0">Dygnets snittpris senaste 4 veckorna, gissat ' + L + ' dag' + (L > 1 ? 'ar' : '') + ' i förväg.</p>';
  } else h += '<p class="mut">Inga jämförelser än.</p>';
  // Testat bakåt – slutprovet (4 veckor som inte användes för att välja modellen)
  var b = fc.back;
  if (b && b.final) {
    var f = b.final;
    h += '<h3 class="tag">Testat bakåt</h3><p class="mut small" style="margin:0 0 6px">' + esc(b.period) + '. Fel i öre/kWh i slutprovet (de 4 sista veckorna). Ny = nuvarande modell, Gamla = modellen före 2.7.0:</p>' +
      '<table class="tbl"><tr><th></th><th>1–2 d</th><th>3–4 d</th><th>5–6 d</th><th>Alla</th></tr>' +
      [['Ny modell', f.n], ['Gamla', f.o], ['Snitt 7 dygn', f.m]].map(function (r) { return '<tr><td>' + r[0] + '</td>' + r[1].map(function (v) { return '<td>' + oreTxt(v) + '</td>'; }).join('') + '</tr>'; }).join('') + '</table>' +
      '<p class="small" style="margin:6px 0 0">Träff på dygnets 4 billigaste timmar: ny <b>' + String(f.hit.n).replace('.', ',') + '</b>, gamla ' + String(f.hit.o).replace('.', ',') + ', snitt 7 dygn ' + String(f.hit.m).replace('.', ',') + ' av 4.' +
      (f.cover ? ' Osäkerhetsbandet innehöll verkligt pris i ' + Math.round(f.cover.final * 100) + ' % av timmarna i slutprovet.' : '') + '</p>';
    h += weekTable('Fel per vecka, testat bakåt (öre/kWh)', b.weeks, true);
  }
  // Skarpt – gissningar sparade dag för dag sedan uppdateringen
  if (fc.backBias) h += biasTxt(fc.backBias.v, 'dag 1, räknat om för de senaste ' + fc.backBias.n + ' dygnen');
  var lv = fc.live || { weeks: [] };
  h += '<h3 class="tag skarp">Skarpt</h3>';
  if (fc.liveBias) h += biasTxt(fc.liveBias.v, 'sparade gissningar, ' + fc.liveBias.days + ' dygn');
  if (lv.weeks && lv.weeks.length) {
    var gr = lv.groups || [];
    h += '<div class="errrow"><div><span class="mut small">1–2 dagar fram</span><b>' + oreTxt(gr[0]) + ' öre</b></div><div><span class="mut small">3–4 dagar</span><b>' + oreTxt(gr[1]) + ' öre</b></div><div><span class="mut small">5–6 dagar</span><b>' + oreTxt(gr[2]) + ' öre</b></div></div>' +
      weekTable('Fel per vecka, skarpt (öre/kWh)', lv.weeks, false);
  } else h += '<p class="mut small" style="margin:0">Inga skarpa jämförelser än. Varje dag sparas gissningen före kl. 13 och jämförs när det verkliga priset kommer – första siffran kommer efter ett par dygn.</p>';
  return h + '</div>';
}
function biasTxt(v, what) {
  var r = Math.round(v);
  return '<p style="margin:6px 0"><b>Gissar just nu i snitt ' + (r === 0 ? 'rätt nivå' : Math.abs(r) + ' öre för ' + (r > 0 ? 'högt' : 'lågt')) + '</b> <span class="mut small">(senaste 14 dygnen, ' + esc(what) + ')</span></p>';
}
function weekTable(title, weeks, back) {
  if (!weeks || !weeks.length) return '';
  return '<p class="small" style="margin:12px 0 4px"><b>' + title + '</b></p><table class="tbl"><tr><th>Vecka</th><th>Ny</th><th>Gamla</th><th>Snitt 7</th><th>Träff</th></tr>' +
    weeks.map(function (w) { return '<tr><td>v.' + isoWeek(w[0]) + (back && w[7] ? '*' : '') + '</td><td><b>' + oreTxt(w[1]) + '</b></td><td>' + oreTxt(w[2]) + '</td><td>' + oreTxt(w[3]) + '</td><td>' + (w[4] == null ? '–' : String(w[4]).replace('.', ',')) + '</td></tr>'; }).join('') +
    '</table><p class="mut small" style="margin:4px 0 0">Träff = hur många av dygnets 4 billigaste timmar den nya modellen pekade ut (av 4).' + (back ? ' * = slutprov.' : '') + '</p>';
}
function perfSvg(ser, col) {
  var W = 340, H = 170, Lm = 34, R = 6, T = 10, B = 22;
  var x0 = ser[0][0], x1 = ser[ser.length - 1][0]; if (x1 === x0) x1 = x0 + 864e5;
  var lo = Infinity, hi = -Infinity; ser.forEach(function (r) { lo = Math.min(lo, r[2], r[col]); hi = Math.max(hi, r[2], r[col]); });
  var step = [5, 10, 20, 25, 50, 100, 200, 500].filter(function (s) { return (hi - lo) / s <= 5; })[0] || 1000;
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step; if (hi <= lo) hi = lo + step;
  var X = function (t) { return Lm + (t - x0) / (x1 - x0) * (W - Lm - R); }, Y = function (v) { return T + (hi - v) / (hi - lo) * (H - T - B); };
  var s = '';
  for (var v = lo; v <= hi + 0.01; v += step) s += '<line x1="' + Lm + '" x2="' + (W - R) + '" y1="' + Y(v) + '" y2="' + Y(v) + '" stroke="var(--line)"/><text x="' + (Lm - 4) + '" y="' + (Y(v) + 3.5) + '" text-anchor="end" font-size="10" fill="var(--mut)">' + krs(v) + '</text>';
  ser.forEach(function (r, i) { if (i % 7 === 0) s += '<text x="' + X(r[0]) + '" y="' + (H - 6) + '" text-anchor="middle" font-size="10" fill="var(--mut)">' + new Date(r[0] + 12 * 3600e3).toLocaleDateString('sv-SE', { day: 'numeric', month: 'numeric', timeZone: 'Europe/Stockholm' }) + '</text>'; });
  var path = function (arr, c) { return arr.map(function (r, i) { return (i ? 'L' : 'M') + X(r[0]).toFixed(1) + ' ' + Y(r[c]).toFixed(1); }).join(' '); };
  s += '<path d="' + path(ser, 2) + '" fill="none" stroke="var(--acc)" stroke-width="2"/>';
  var bk = ser.filter(function (r) { return r[1] === 'b'; }), sk = ser.filter(function (r) { return r[1] === 's'; });
  if (bk.length) s += '<path d="' + path(bk, col) + '" fill="none" stroke="#94a3b8" stroke-width="2" stroke-dasharray="4 3"/>';
  if (sk.length) s += '<path d="' + path(sk, col) + '" fill="none" stroke="#ea580c" stroke-width="2"/>' + sk.map(function (r) { return '<circle cx="' + X(r[0]) + '" cy="' + Y(r[col]) + '" r="2.5" fill="#ea580c"/>'; }).join('');
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block">' + s + '</svg>';
}
function fcGeo(fc) {
  var W = 340, H = 190, L = 34, R = 6, T = 10, B = 22, p = fc.pts;
  var x0 = p[0][0], x1 = p[p.length - 1][0] + 3600000;
  var lo = Infinity, hi = -Infinity;
  p.forEach(function (x) { lo = Math.min(lo, x[1] - x[3]); hi = Math.max(hi, x[1] + x[3]); });
  var step = [5, 10, 20, 25, 50, 100, 200, 500].filter(function (s) { return (hi - lo) / s <= 6; })[0] || 1000;
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step; if (hi <= lo) hi = lo + step;
  return { W: W, H: H, L: L, R: R, T: T, B: B, step: step, lo: lo, hi: hi,
    X: function (t) { return L + (t - x0) / (x1 - x0) * (W - L - R); }, Y: function (v) { return T + (hi - v) / (hi - lo) * (H - T - B); }, x0: x0, x1: x1 };
}
function fcSvg(fc) {
  var g = fcGeo(fc), p = fc.pts, s = '', mid = function (x) { return x[0] + 1800000; };
  for (var v = g.lo; v <= g.hi + 0.01; v += g.step) {
    s += '<line x1="' + g.L + '" x2="' + (g.W - g.R) + '" y1="' + g.Y(v) + '" y2="' + g.Y(v) + '" stroke="var(--line)" stroke-width="1"/>' +
      '<text x="' + (g.L - 4) + '" y="' + (g.Y(v) + 3.5) + '" text-anchor="end" font-size="10" fill="var(--mut)">' + krs(v) + '</text>';
  }
  var prev = '', segs = [];
  p.forEach(function (x) {
    var k = dayK(x[0]);
    if (k !== prev) {
      prev = k;
      if (x !== p[0]) s += '<line x1="' + g.X(x[0]) + '" x2="' + g.X(x[0]) + '" y1="' + g.T + '" y2="' + (g.H - g.B) + '" stroke="var(--line)" stroke-width="1"/>';
      segs.push([x[0], x[0]]);
    }
    segs[segs.length - 1][1] = x[0] + 3600000;
  });
  segs.forEach(function (d, i) {   // dagnamnet mitt i den del av dygnet som syns; för kort bit får inget namn
    if (d[1] - d[0] < 5 * 3600000) return;
    s += '<text x="' + g.X((d[0] + d[1]) / 2) + '" y="' + (g.H - 6) + '" text-anchor="middle" font-size="10" fill="var(--mut)">' + (i === 0 && dayK(d[0]) === dayK(Date.now()) ? 'idag' : wdName(d[0])) + '</text>';
  });
  var act = p.filter(function (x) { return !x[2]; }), gu = p.filter(function (x) { return x[2]; });
  var line = function (arr) { return arr.map(function (x, i) { return (i ? 'L' : 'M') + g.X(mid(x)).toFixed(1) + ' ' + g.Y(x[1]).toFixed(1); }).join(' '); };
  if (gu.length) {
    var start = act.length ? [act[act.length - 1]] : [];
    var band = start.concat(gu);
    s += '<path d="' + band.map(function (x, i) { return (i ? 'L' : 'M') + g.X(mid(x)).toFixed(1) + ' ' + g.Y(x[1] + x[3]).toFixed(1); }).join(' ') + ' ' +
      band.slice().reverse().map(function (x) { return 'L' + g.X(mid(x)).toFixed(1) + ' ' + g.Y(x[1] - x[3]).toFixed(1); }).join(' ') + ' Z" fill="#ea580c" opacity=".15"/>';
    s += '<path d="' + line(start.concat(gu)) + '" fill="none" stroke="#ea580c" stroke-width="1.8" stroke-dasharray="4 3"/>';
  }
  if (act.length) s += '<path d="' + line(act) + '" fill="none" stroke="var(--acc)" stroke-width="2"/>';
  if (gu.length && fc.knownEnd) s += '<line x1="' + g.X(fc.knownEnd) + '" x2="' + g.X(fc.knownEnd) + '" y1="' + g.T + '" y2="' + (g.H - g.B) + '" stroke="var(--fg)" stroke-width="1.2" stroke-dasharray="2 2"/>' +
    '<text x="' + (g.X(fc.knownEnd) + 3) + '" y="' + (g.T + 9) + '" font-size="9" fill="var(--mut)">gissning →</text>';
  var nowP = p.filter(function (x) { return x[0] <= Date.now() && Date.now() < x[0] + 3600000; })[0];
  if (nowP) s += '<circle cx="' + g.X(mid(nowP)) + '" cy="' + g.Y(nowP[1]) + '" r="4" fill="var(--card)" stroke="var(--acc)" stroke-width="2"/>';
  s += '<line id="fcx" x1="0" x2="0" y1="' + g.T + '" y2="' + (g.H - g.B) + '" stroke="var(--fg)" stroke-width="1" style="display:none"/><circle id="fcd" r="4" fill="var(--fg)" style="display:none"/>';
  return '<svg id="fcsvg" viewBox="0 0 ' + g.W + ' ' + g.H + '" style="width:100%;height:auto;touch-action:pan-y;display:block;cursor:crosshair" onpointerdown="fcTouch(event)" onpointermove="if(event.buttons||event.pointerType!==\'mouse\')fcTouch(event)" onclick="fcTouch(event)" ontouchstart="fcTouch(event.touches[0])" ontouchmove="fcTouch(event.touches[0])">' + s +
    '<rect x="' + g.L + '" y="0" width="' + (g.W - g.L - g.R) + '" height="' + g.H + '" fill="transparent"/></svg>';
}
function fcTouch(ev) {
  if (!FCV || !FCV.pts.length) return;
  var svg = $('fcsvg'), r = svg.getBoundingClientRect(), g = fcGeo(FCV);
  var px = (ev.clientX - r.left) / r.width * g.W;
  var t = g.x0 + (px - g.L) / (g.W - g.L - g.R) * (g.x1 - g.x0);
  var best = FCV.pts[0];
  FCV.pts.forEach(function (x) { if (Math.abs(x[0] + 1800000 - t) < Math.abs(best[0] + 1800000 - t)) best = x; });
  var cx = g.X(best[0] + 1800000), cy = g.Y(best[1]);
  var l = $('fcx'), d = $('fcd');
  l.setAttribute('x1', cx); l.setAttribute('x2', cx); l.style.display = '';
  d.setAttribute('cx', cx); d.setAttribute('cy', cy); d.style.display = '';
  $('fctip').innerHTML = '<b>' + wdName(best[0]) + ' ' + fmtT(best[0]) + '</b> · ' + krs(best[1]) + ' kr/kWh' +
    (best[2] ? ' <span class="mut">· gissning ±' + krs(best[3]) + '</span>' : ' <span class="mut">· verkligt</span>');
}
function errSvg(weeks) {
  var W = 340, H = 110, L = 34, R = 6, T = 8, B = 20, cols = ['var(--acc)', '#ea580c', '#7c3aed'];
  var hi = 0; weeks.forEach(function (w) { for (var i = 1; i <= 3; i++) if (w[i] != null) hi = Math.max(hi, w[i]); });
  var step = [5, 10, 20, 25, 50, 100].filter(function (s) { return hi / s <= 3; })[0] || 200; hi = Math.max(step, Math.ceil(hi / step) * step);
  var n = weeks.length, X = function (i) { return n < 2 ? (L + W - R) / 2 : L + i / (n - 1) * (W - L - R); }, Y = function (v) { return T + (hi - v) / hi * (H - T - B); };
  var s = '';
  for (var v = 0; v <= hi + 0.01; v += step) s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(v) + '" y2="' + Y(v) + '" stroke="var(--line)"/><text x="' + (L - 4) + '" y="' + (Y(v) + 3.5) + '" text-anchor="end" font-size="10" fill="var(--mut)">' + krs(v) + '</text>';
  weeks.forEach(function (w, i) { if (n <= 8 || i % 2 === 0 || i === n - 1) s += '<text x="' + X(i) + '" y="' + (H - 5) + '" text-anchor="' + (n > 1 && i === n - 1 ? 'end' : i === 0 && n > 1 ? 'start' : 'middle') + '" font-size="10" fill="var(--mut)">v.' + isoWeek(w[0]) + '</text>'; });
  for (var gi = 1; gi <= 3; gi++) {
    var pts = []; weeks.forEach(function (w, i) { if (w[gi] != null) pts.push([X(i), Y(w[gi])]); });
    if (pts.length > 1) s += '<path d="' + pts.map(function (q, i) { return (i ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1); }).join(' ') + '" fill="none" stroke="' + cols[gi - 1] + '" stroke-width="2"/>';
    pts.forEach(function (q) { s += '<circle cx="' + q[0] + '" cy="' + q[1] + '" r="2.5" fill="' + cols[gi - 1] + '"/>'; });
  }
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block">' + s + '</svg>';
}

/* ---------- Inställningar ---------- */
function numField(id, label, v, step) {
  return '<label>' + label + '</label><input id="' + id + '" type="number" inputmode="decimal" step="' + (step || 0.5) + '" value="' + esc(v) + '">';
}

function areaSel(id, v) {
  return '<select id="' + id + '">' + ['SE1', 'SE2', 'SE3', 'SE4'].map(function (x) {
    return '<option value="' + x + '"' + (x === v ? ' selected' : '') + '>' + x + ' – ' + { SE1: 'Luleå', SE2: 'Sundsvall', SE3: 'Stockholm', SE4: 'Malmö' }[x] + '</option>';
  }).join('') + '</select>';
}
function chk(id, on, text) { return '<div class="chk"><input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + '><span>' + text + '</span></div>'; }

function viewSettings() {
  var st = S.st, c = st.cfg, a = st.me.a, h = houseBar() + '<h1>Inställningar</h1>';
  if (!st.noAccess) {
    var nm = esc(c.name);
    h += '<div class="card"><h2>' + nm + ' – elpris</h2>' +
      '<label>Elområde</label>' + areaSel('s_area', c.area) +
      chk('s_vat', c.vat, 'Visa pris inkl. moms') +
      numField('s_mk', 'Påslag (öre/kWh, före moms)', c.markup, 0.01) +
      numField('s_ch', 'Antal billiga timmar per dygn', c.cheapHours, 1) +
      numField('s_eh', 'Antal dyra timmar per dygn', c.expHours, 1) +
      numField('s_loa', 'Sänk bara om priset är över (öre/kWh, som det visas, 0 = alltid)', c.lowerOnlyAbove, 1) +
      '<p class="mut small">Morgondagens priser hämtas från elprisetjustnu.se från kl. 13:30, var 15:e minut tills de finns. Bara kompletta dygn sparas. Billiga och dyra timmar väljs per kalenderdygn (00–24) och bara efter verkliga priser. Saknas morgondagens priser kl. 23 går pumpen på grundtemperaturen tills de kommer.</p></div>';
    h += '<div class="card"><h2>' + nm + ' – temperaturer</h2>' +
      '<label>Pumpen används för</label><select id="s_pm"><option value="heat"' + (c.pumpMode === 'heat' ? ' selected' : '') + '>Värme</option><option value="cool"' + (c.pumpMode === 'cool' ? ' selected' : '') + '>Kyla</option></select>' +
      numField('s_comfort', 'Grundtemperatur (°C, gäller också när elpris saknas)', c.comfort) +
      numField('s_boost', 'Höj så här mycket när elen är billig (°C)', c.boost) +
      numField('s_lower', 'Sänk så här mycket när elen är dyr (°C)', c.lower) +
      numField('s_min', 'Aldrig lägre än (°C, värme)', c.minTemp) +
      '<label>När pumpen inte klarar den beräknade temperaturen</label><select id="s_rd">' +
        '<option value="comfort"' + (c.roundDir !== 'save' ? ' selected' : '') + '>Närmast högre (bekvämt)</option>' +
        '<option value="save"' + (c.roundDir === 'save' ? ' selected' : '') + '>Närmast lägre (sparar mest)</option></select>' +
      '<p class="mut small" style="margin:4px 0 0">Gäller i läget Elpris. "Aldrig lägre än" gäller ändå. Vid kyla tvärtom: bekvämt = närmast lägre.</p>' +
      numField('s_away', 'Borta-temperatur (°C)', c.awayTemp) +
      numField('s_cb', '"Jag fryser": höj så här mycket (°C)', c.coldBoost) +
      numField('s_chr', '"Jag fryser": så här länge (timmar)', c.coldHours) +
      numField('s_hd', '"Jag svettas": sänk så här mycket (°C)', c.hotDrop) +
      numField('s_hh', '"Jag svettas": så här länge (timmar)', c.hotHours) +
      chk('s_re', c.respectExternal, 'Låt fjärrkontrollen ta över') +
      '<p class="mut small" style="margin:4px 0 0 32px">Ändrar någon med fjärrkontrollen eller Sensibo-appen gäller det tills någon trycker i appen. Utan kryss ställer appen tillbaka pumpen inom 5 minuter.</p>' +
      numField('s_mc', 'Minsta tid mellan automatiska ändringar (minuter, 0 = ingen)', c.minChangeMin, 15) +
      (a ? '<h2 style="margin-top:18px">' + nm + ' – varningar</h2>' +
        chk('s_aoff', c.alertOffline, 'Mejla om Sensibo är offline (efter 30 min)') +
        numField('s_alt', 'Mejla om det blir kallare än (°C inne, 0 = av)', c.alertLowTemp) : '') +
      '<button class="full" onclick="saveSettings(this)">Spara för ' + nm + '</button></div>';
  }
  h += '<div class="card"><h2>Mitt konto</h2><p class="mut">Inloggad som <b>' + esc(st.me.n) + '</b>' + (a ? ' (administratör)' : '') + '</p>' +
    '<label>Nuvarande lösenord</label><input id="pw0" type="password" autocomplete="current-password">' +
    '<label>Nytt lösenord (minst 8 tecken)</label><input id="pw1" type="password" autocomplete="new-password">' +
    '<button class="sec full" onclick="changePw(this)">Byt lösenord</button>' +
    (BOOT.url && BOOT.k !== T ? '<p class="mut" style="margin-top:14px">Blir du utloggad när Safari stängs? Spara inloggningen i adressen och lägg sedan appen på hemskärmen.</p>' +
      '<a href="' + esc(keepUrl()) + '" target="_top"><button class="sec full">Håll mig inloggad på den här telefonen</button></a>' : '') +
    (BOOT.k && BOOT.k === T ? '<p class="mut small" style="margin-top:14px">Inloggningen är sparad i adressen. Dela inte den adressen. Logga ut avslutar den.</p>' : '') +
    '<button class="danger full" onclick="logout(this)">Logga ut</button></div>';

  if (a) {
    h += '<div class="card"><h2>Hus och pumpar</h2><ul class="list">' + (st.allHouses || []).map(function (x) {
      var cur = x.id === st.house;
      return '<li><div class="row between"><div style="flex:2"><b>' + esc(x.name) + '</b>' + (cur ? ' <span class="pill pn">valt</span>' : '') +
        '<div class="mut small">' + (x.podName ? 'Pump: ' + esc(x.podName) : 'Ingen pump vald') + ' · ' +
        (x.users ? (x.users.length ? x.users.length + ' användare + administratörer' : 'bara administratörer') : 'alla användare') + '</div></div>' +
        (cur ? '' : '<button class="ghost" style="flex:0" onclick="pickHouse(\'' + esc(x.id) + '\')">Välj</button>') + '</div></li>';
    }).join('') + '</ul>';
    if (!st.noAccess) {
      h += '<h2 style="margin-top:16px">' + esc(c.name) + '</h2>' +
        '<p class="mut" style="margin:0">Pump: ' + (c.podId ? esc(c.podName) : 'ingen vald') + '</p>' +
        '<button class="sec full" onclick="loadPods(this)">' + (c.podId ? 'Byt pump' : 'Välj pump') + ' för ' + esc(c.name) + '</button><div id="pods"></div>' +
        '<label>Namn på huset</label><div class="row"><input id="h_name" value="' + esc(c.name) + '" maxlength="24"><button class="sec" style="flex:0" onclick="renameHouse(this)">Spara</button></div>' +
        '<label>Vem ser ' + esc(c.name) + '?</label><div id="hacc"><span class="spin"></span></div>' +
        ((st.allHouses || []).length > 1 ? '<button class="danger full" onclick="deleteHouse(this)">Ta bort ' + esc(c.name) + '</button>' : '');
    }
    h += '<h2 style="margin-top:18px">Lägg till hus</h2><div class="row"><input id="nh_name" placeholder="t.ex. Stugan" maxlength="24"><button class="sec" style="flex:0;white-space:nowrap" onclick="addHouse(this)">Lägg till</button></div>' +
      '<p class="mut small">Alla hus använder samma Sensibo-konto. Sensibo: ' + (st.keys.sensibo ? '✓ ansluten' : 'saknas') + '.</p>' +
      '<button class="ghost full" onclick="S.guide={step:1};draw()">Byt Sensibo-nyckel</button></div>';

    h += '<div class="card"><h2>Användare</h2><div id="users"><span class="spin"></span></div>' +
      '<label>Namn</label><input id="nu_n">' +
      '<label>Lösenord (minst 8 tecken)</label><input id="nu_p" type="password" autocomplete="new-password">' +
      '<div class="chk"><input type="checkbox" id="nu_a"><span>Administratör (kan ändra nycklar, användare och uppdatera)</span></div>' +
      '<button class="sec full" onclick="addUser(this)">Lägg till användare</button></div>';

    var L = st.loader;
    h += '<div class="card" id="updcard"><h2>Uppdatering</h2><p class="mut">Installerad version: <b>' + esc(st.version) + '</b>' +
      (L ? ' · laddare ' + esc(L.loader) : '') + '</p>' +
      (L && L.prev ? '<p class="mut">Förra versionen: <b>' + esc(L.prev.v) + '</b> (sparad, kan återställas)</p>' : '') +
      (L ? '' : '<p class="err">Laddaren saknas – appen körs direkt från Kod.gs och kan inte uppdatera sig själv.</p>') +
      '<label>GitHub-repo (ägare/repo)</label><input id="g_repo" autocapitalize="none" placeholder="n8j5zd9fds-droid/varmepump" value="' + esc(c.githubRepo) + '">' +
      '<label>Gren</label><input id="g_br" autocapitalize="none" value="' + esc(c.githubBranch) + '">' +
      '<label>GitHub-token (bara om repot är privat) ' + (st.keys.github ? '– sparad ✓' : '') + '</label>' +
      '<input id="g_tok" name="gh-token-field" type="text" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" data-1p-ignore data-lpignore="true" data-form-type="other" style="-webkit-text-security:disc" placeholder="' + (st.keys.github ? 'Lämna tomt för att behålla' : 'Behövs inte för publikt repo') + '">' +
      (st.keys.github ? '<button class="danger full" onclick="busy(this, call(\'setKey\', { which: \'github\', value: \'\' }), \'Token borttagen\').then(function(){refresh()})">Ta bort sparad token</button>' : '') +
      '<button class="sec full" onclick="saveRepo(this)">Spara repo</button>' +
      '<div id="upd">' + updHtml() + '</div>' +
      (L ? '<button class="full" onclick="checkUpd(this)">Sök efter uppdatering</button>' : '') +
      (L && L.prev ? '<button class="sec full" onclick="restoreUpd(this)">Återställ förra versionen (' + esc(L.prev.v) + ')</button>' : '') + '</div>';

    h += '<div class="card"><h2>Varningar via mejl</h2>' +
      '<p class="mut">Mejlen gäller alla hus. Vad som ska varnas för väljer du per hus ovan (Sensibo offline, kallt inne). Du får också mejl om elpriset saknas länge eller automatiken stannar – och ett nytt mejl när det är löst.</p>' +
      '<label>Mejladresser (högst 3, separera med komma)</label><input id="a_em" type="email" multiple autocapitalize="none" value="' + esc(c.alertEmails) + '">' +
      '<button class="sec full" onclick="saveAlerts(this)">Spara</button>' +
      '<button class="ghost full" onclick="busy(this, call(\'testMail\')).then(function(r){toast(\'Testmejl skickat till \' + r)})">Skicka testmejl</button></div>';

    var tr = st.triggers || {};
    h += '<div class="card"><h2>System</h2><p>Automatik var 5:e minut: ' + (tr.tick ? '✓ aktiv' : '✗ saknas') + '</p>' +
      '<button class="sec full" onclick="busy(this, call(\'ensureTriggers\'), \'Triggers skapade\').then(function(){refresh()})">Återskapa triggers</button>' +
      '<button class="sec full" onclick="busy(this, call(\'runNow\')).then(function(m){toast(m);refresh()})">Kör automatiken nu</button></div>';
  }
  h += '<div class="card"><h2>Logg</h2><div id="log"><span class="spin"></span></div></div>';
  h += '<p class="mut small" style="text-align:center">Värmepumpen v' + esc(st.version) + '</p>';
  render(h, true);
  if (a) call('users').then(function (l) { S.userList = l; drawUsers(l); drawAccess(); }).catch(function () {});
  call('log').then(function (l) {
    $('log').innerHTML = l.length ? '<ul class="list">' + l.map(function (x) {
      return '<li><div class="small mut">' + fmtDT(x.t) + (x.u ? ' · ' + esc(x.u) : '') + (x.c > 1 ? ' · ' + x.c + ' ggr' : '') + '</div>' + esc(x.m) + '</li>';
    }).join('') + '</ul>' : '<p class="mut">Tom</p>';
  }).catch(function () {});
}

function drawUsers(list) {
  var el = $('users'); if (!el) return;
  el.innerHTML = '<ul class="list">' + list.map(function (u) {
    return '<li><div class="row between"><b style="flex:2">' + esc(u.n) + (u.a ? ' <span class="pill pn">admin</span>' : '') + '</b>' +
      '<button class="ghost" onclick="resetPw(\'' + esc(u.id) + '\', this)">Nytt lösen</button>' +
      (u.n === S.st.me.n ? '' : '<button class="ghost" style="color:var(--err)" onclick="delUser(\'' + esc(u.id) + '\', this)">Ta bort</button>') + '</div></li>';
  }).join('') + '</ul>';
}

function saveSettings(btn) {
  var p = {
    area: val('s_area'), vat: $('s_vat').checked, markup: val('s_mk'), cheapHours: val('s_ch'), expHours: val('s_eh'), lowerOnlyAbove: val('s_loa'),
    pumpMode: val('s_pm'), comfort: val('s_comfort'), boost: val('s_boost'), lower: val('s_lower'), minTemp: val('s_min'), roundDir: val('s_rd'), awayTemp: val('s_away'),
    coldBoost: val('s_cb'), coldHours: val('s_chr'), hotDrop: val('s_hd'), hotHours: val('s_hh'), minChangeMin: val('s_mc'), respectExternal: $('s_re').checked
  };
  if ($('s_aoff')) { p.alertOffline = $('s_aoff').checked; p.alertLowTemp = val('s_alt'); }
  busy(btn, call('saveSettings', p), 'Sparat för ' + houseName()).then(function () { refresh(); });
}
/* Vem ser huset: alla användare, eller bara de som är ikryssade (administratörer ser alltid alla hus). */
function drawAccess() {
  var el = $('hacc'); if (!el || !S.userList) return;
  var cur = (S.st.allHouses || []).filter(function (x) { return x.id === S.st.house; })[0] || {};
  var all = !cur.users, others = S.userList.filter(function (u) { return !u.a; });
  var h = chk('acc_all', all, 'Alla användare') + '<div id="acc_list"' + (all ? ' style="opacity:.5"' : '') + '>' +
    others.map(function (u) { return chk('acc_' + u.id, all || cur.users.indexOf(u.id) >= 0, esc(u.n)); }).join('') + '</div>' +
    (others.length ? '' : '<p class="mut small">Inga andra användare än administratörer. Lägg till användare nedan.</p>') +
    '<p class="mut small">Administratörer ser alltid alla hus.</p>' +
    '<button class="sec full" onclick="saveAccess(this)">Spara vem som ser ' + esc(houseName()) + '</button>';
  el.innerHTML = h;
  $('acc_all').onchange = function () { $('acc_list').style.opacity = this.checked ? .5 : 1; };
}
function saveAccess(btn) {
  var users = null;
  if (!$('acc_all').checked) users = S.userList.filter(function (u) { return !u.a && $('acc_' + u.id) && $('acc_' + u.id).checked; }).map(function (u) { return u.id; });
  busy(btn, call('setHouseUsers', { users: users }), 'Sparat').then(function () { refresh(); });
}
function addHouse(btn) {
  var n = val('nh_name').trim(); if (!n) return toast('Skriv ett namn');
  busy(btn, call('addHouse', { name: n }), 'Huset ' + n + ' är tillagt').then(function (r) { S.house = r.id; try { localStorage.setItem('vp_house', r.id); } catch (e) {} HIST.data = null; refresh(); });
}
function renameHouse(btn) {
  busy(btn, call('renameHouse', { name: val('h_name') }), 'Namnet är sparat').then(function () { refresh(); });
}
function deleteHouse(btn) {
  if (!confirm('Ta bort ' + houseName() + '? Inställningar och historik för huset raderas. Pumpen stängs inte av.')) return;
  busy(btn, call('deleteHouse'), 'Borttaget').then(function () { S.house = ''; try { localStorage.removeItem('vp_house'); } catch (e) {} HIST.data = null; refresh(); });
}
function changePw(btn) {
  busy(btn, call('changePassword', { old: val('pw0'), nw: val('pw1') }), 'Lösenordet är bytt').then(function () { $('pw0').value = ''; $('pw1').value = ''; });
}
function logout(btn) {
  busy(btn, call('logout')).finally(function () { store(null); BOOT.k = ''; S.st = null; viewLogin(); });
}
function addUser(btn) {
  busy(btn, call('addUser', { name: val('nu_n'), password: val('nu_p'), admin: $('nu_a').checked }), 'Användaren är tillagd')
    .then(function (l) { $('nu_n').value = ''; $('nu_p').value = ''; drawUsers(l); });
}
function delUser(id, btn) {
  if (!confirm('Ta bort användaren?')) return;
  busy(btn, call('deleteUser', { id: id }), 'Borttagen').then(drawUsers);
}
function resetPw(id, btn) {
  var p = prompt('Nytt lösenord (minst 8 tecken):'); if (!p) return;
  busy(btn, call('resetPassword', { id: id, password: p }), 'Lösenordet är bytt');
}
function saveRepo(btn) {
  var tok = val('g_tok');
  var p = call('saveSettings', { githubRepo: val('g_repo'), githubBranch: val('g_br') });
  if (tok) p = p.then(function () { return call('setKey', { which: 'github', value: tok }); });
  busy(btn, p, 'Sparat').then(function () { refresh(); });
}
function checkUpd(btn) {
  S.upd = null;
  busy(btn, call('loader.check')).then(function (r) {
    S.upd = { check: r };
    if (!r.newer) S.st.newVersion = '';
    draw();
  }).catch(function (e) { S.upd = { err: e.message }; draw(); });
}
/* Från startsidans banner: gå till Inställningar och sök efter uppdatering. */
function showUpd() {
  S.tab = 'settings'; draw();
  setTimeout(function () {
    var c = $('updcard'); if (c) c.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (!(S.upd && S.upd.check)) checkUpd(null);
  }, 50);
}
function doUpd(btn) {
  var r = S.upd && S.upd.check;
  if (!confirm('Hämta version ' + (r ? r.remote : '') + ' från GitHub och byt till den? Nuvarande version sparas och kan återställas.')) return;
  busy(btn, call('loader.update')).then(function (x) { S.upd = { done: x, what: 'Uppdaterad' }; refresh(); })
    .catch(function (e) { S.upd = { err: e.message }; draw(); });
}
function restoreUpd(btn) {
  var L = S.st.loader;
  if (!confirm('Byta tillbaka till version ' + (L && L.prev ? L.prev.v : '') + '? Nuvarande version sparas och du kan byta tillbaka igen.')) return;
  busy(btn, call('loader.restore')).then(function (x) { S.upd = { done: x, what: 'Återställd' }; refresh(); })
    .catch(function (e) { S.upd = { err: e.message }; draw(); });
}
function autoReload() {
  var u = reloadUrl();
  try { if (u) window.top.location.href = u; else location.reload(); } catch (e) { try { location.reload(); } catch (e2) {} }
  // Om webbläsaren inte tillåter automatisk omladdning: visa en knapp.
  setTimeout(function () { if (S.st) { S.newVer = true; draw(); } }, 4000);
}
function reloadUrl() { return BOOT.k && BOOT.k === T ? keepUrl() : BOOT.url; }
function updHtml() {
  var u = S.upd;
  if (!u) return '';
  if (u.err) return errHtml(u.err) + '<p class="mut small">Inget har ändrats – nuvarande version körs som vanligt.</p>';
  if (u.done) return '<div class="banner ok"><b>' + esc(u.what) + ':</b> version ' + esc(u.done.from || '–') + ' → <b>' + esc(u.done.to) + '</b></div>' +
    (reloadUrl() ? '<a href="' + esc(reloadUrl()) + '" target="_top"><button class="full">Ladda om appen</button></a>' : '<p>Ladda om sidan.</p>');
  var r = u.check;
  return '<p>Version på GitHub: <b>' + esc(r.remote) + '</b>' + (r.newer ? '' : ' (du har ' + esc(r.current) + ')') + '</p>' +
    (r.kb ? '<p class="mut small">Lagring i Script Properties: ' + r.kb + ' kB av 500 kB.</p>' : '') +
    '<button class="full" onclick="doUpd(this)">' + (r.newer ? 'Uppdatera till ' + esc(r.remote) : 'Installera om ' + esc(r.remote)) + '</button>';
}
/* Visar felet med radbrytningar och klickbara länkar (t.ex. Googles länk till Cloud-projektet). */
function errHtml(msg) {
  var t = esc(msg).replace(/(https:\/\/[^\s<]+[^\s<.,)])/g, '<a href="$1" target="_blank">$1</a>');
  return '<p class="err" style="white-space:pre-wrap;overflow-wrap:anywhere">' + t + '</p>';
}
function saveAlerts(btn) {
  busy(btn, call('saveSettings', { alertEmails: val('a_em') }), 'Sparat').then(function () { refresh(); });
}
/* ---------- Guide ---------- */
function viewGuide() {
  var g = S.guide, st = S.st, c = st.cfg, h = '<h1>Kom igång</h1><div class="steps">';
  for (var i = 1; i <= 4; i++) h += '<span class="' + (i <= g.step ? 'on' : '') + '"></span>';
  h += '</div>';
  if (g.step === 1) {
    h += '<div class="card"><h2>1. Sensibo</h2>' +
      '<p class="mut">Öppna <a href="https://home.sensibo.com/me/api" target="_blank">home.sensibo.com/me/api</a>, logga in, skapa en API-nyckel och kopiera den.</p>' +
      (st.keys.sensibo ? '<p>✓ En nyckel är redan sparad. Klistra in en ny bara om du vill byta.</p>' : '') +
      '<label>Sensibo API-nyckel</label><textarea id="k_s" autocapitalize="none" autocomplete="off" spellcheck="false"></textarea>' +
      '<button class="full" onclick="saveSensibo(this)">' + (st.keys.sensibo ? 'Spara ny nyckel' : 'Spara och testa') + '</button>' +
      (st.keys.sensibo ? '<button class="sec full" onclick="S.guide.step=2;draw()">Behåll nyckeln</button>' : '') + '</div>';
  } else if (g.step === 2) {
    h += '<div class="card"><h2>2. Välj pump för ' + esc(c.name) + '</h2>' +
      '<p class="mut">Fler hus (till exempel en stuga) lägger du till senare under Inställningar → Hus och pumpar.</p>' +
      '<div id="pods"><span class="spin"></span></div></div>';
  } else if (g.step === 3) {
    h += '<div class="card"><h2>3. Elpris och temperaturer</h2>' +
      '<label>Elområde</label>' + areaSel('s_area', c.area) +
      chk('s_vat', c.vat, 'Visa pris inkl. moms') +
      numField('s_mk', 'Påslag (öre/kWh, före moms)', c.markup, 0.01) +
      '<label>Pumpen används för</label><select id="s_pm"><option value="heat"' + (c.pumpMode === 'heat' ? ' selected' : '') + '>Värme</option><option value="cool"' + (c.pumpMode === 'cool' ? ' selected' : '') + '>Kyla</option></select>' +
      numField('s_comfort', 'Grundtemperatur (°C)', c.comfort) +
      numField('s_boost', 'Höj när elen är billig (°C)', c.boost) +
      numField('s_lower', 'Sänk när elen är dyr (°C)', c.lower) +
      numField('s_min', 'Aldrig lägre än (°C)', c.minTemp) +
      numField('s_ch', 'Antal billiga timmar per dygn', c.cheapHours, 1) +
      numField('s_eh', 'Antal dyra timmar per dygn', c.expHours, 1) +
      '<p class="mut small">Elpriset hämtas från elprisetjustnu.se. Du kan ändra allt detta senare under Inställningar.</p>' +
      '<button class="full" onclick="guideTemps(this)">Nästa</button></div>';
  } else {
    h += '<div class="card"><h2>4. Klart!</h2>' +
      '<p>Hus: <b>' + esc(c.name) + '</b><br>Pump: <b>' + esc(c.podName) + '</b><br>Elområde: <b>' + esc(c.area) + '</b></p>' +
      '<p class="mut">När du trycker på Starta skapas automatiken som körs var 5:e minut, och läget sätts till <b>Elpris</b>.</p>' +
      '<p class="mut">Lägg till fler personer under Inställningar → Användare, och fler hus under Inställningar → Hus och pumpar.</p>' +
      '<button class="full" onclick="finish(this)">Starta</button></div>';
  }
  if (g.step > 1) h += '<button class="ghost" onclick="S.guide.step--;draw()">‹ Tillbaka</button>';
  if (!st.needsSetup) h += '<button class="ghost" style="float:right" onclick="S.guide=null;draw()">Avbryt guiden</button>';
  render(h, false);
  if (g.step === 2) call('listPods').then(podList).catch(function (e) { $('pods').innerHTML = '<p class="err">' + esc(e.message) + '</p>'; });
}

function podList(pods) {
  var el = $('pods'); if (!el) return;
  if (!pods.length) { el.innerHTML = '<p class="err">Inga enheter hittades på Sensibo-kontot.</p>'; return; }
  var used = {};
  (S.st.allHouses || []).forEach(function (x) { if (x.id !== S.st.house && x.podName) used[x.podName] = x.name; });
  el.innerHTML = '<label>Välj pump</label>' + pods.map(function (p) {
    return '<button class="pick' + (p.id === S.st.cfg.podId ? ' on' : '') + '" onclick="pickPod(\'' + esc(p.id) + '\', this)">' + esc(p.name) +
      (p.temp != null ? ' <span class="mut">· ' + deg(p.temp) + '°</span>' : '') + (used[p.name] ? ' <span class="mut">· används av ' + esc(used[p.name]) + '</span>' : '') + '</button>';
  }).join('');
}
function saveSensibo(btn) {
  busy(btn, call('setKey', { which: 'sensibo', value: val('k_s') }), 'Nyckeln fungerar!').then(function () {
    S.st.keys.sensibo = true; $('k_s').value = ''; S.guide.step = 2; draw();
  });
}
function loadPods(btn) { busy(btn, call('listPods')).then(podList); }
function pickPod(id, btn) {
  busy(btn, call('selectPod', { id: id }), 'Pumpen är vald').then(function (r) {
    S.st.cfg.podId = r.id; S.st.cfg.podName = r.name;
    if (S.guide) { S.guide.step = 3; draw(); } else refresh();
  });
}
function guideTemps(btn) {
  var p = { area: val('s_area'), vat: $('s_vat').checked, markup: val('s_mk'), pumpMode: val('s_pm'), comfort: val('s_comfort'), boost: val('s_boost'), lower: val('s_lower'), minTemp: val('s_min'), cheapHours: val('s_ch'), expHours: val('s_eh') };
  busy(btn, call('saveSettings', p)).then(function () {
    Object.keys(p).forEach(function (k) { S.st.cfg[k] = (k === 'pumpMode' || k === 'area' || k === 'vat') ? p[k] : Number(p[k]); });
    S.guide.step = 4; draw();
  });
}
function finish(btn) {
  busy(btn, call('finishSetup'), 'Klart! Automatiken är igång.').then(function () { S.guide = null; S.tab = 'home'; refresh(); });
}

/* Uppdatera hem-vyn var 5:e minut när appen är synlig (samma takt som automatiken läser av) */
setInterval(function () {
  if (document.visibilityState === 'visible' && T && S.st && !S.guide && S.tab === 'home' && !S.draftDirty) refresh();
}, 5 * 60000);
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'visible' && T && S.st && !S.guide && S.tab === 'home') refresh();
});

boot();
</script>
</body>
</html>`;
// ==== SLUT PÅ APPEN ====
