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

const APP_VERSION = '2.9.4';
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
  chgOn: true,             // visa laddrådet i Elpris (bara råd, styr ingenting)
  chgNeed: 30,             // laddbehov i procent
  chgRate: 7,              // procent per timme
  chgWait: 1,              // kan vänta 1–3 nätter till
  chgFrom: 20, chgTo: 7,   // natten: från och till klockan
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
  // Historiken och svarta lådan sist. De läser bara och skickar aldrig något till pumpen.
  try { boxTick_(); } catch (e) { /* visas i Historik */ }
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
  fcHistory:     { fn: function (p, u) { const H = houseFor_(p, u); return fc2Uses_(H.area) ? fc3History_(H, Date.now()) : { days: {} }; } },
  fcRun:         { fn: function (p, u) { return fc2Uses_(houseFor_(p, u).area) ? fc3Run_() : true; } },
  box:           { fn: function (p, u) { return boxView_(houseFor_(p, u)); } },
  saveBox:       { fn: function (p, u) { return saveBox_(houseFor_(p, u), p, u); } },
  saveFolds:     { fn: function (p, u) { return saveFolds_(p, u); } },
  saveCharge:    { fn: function (p, u) { return saveCharge_(houseFor_(p, u), p, u); } },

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

/** Nästa gång planen ändrar pumpens temperatur: [tid, temp], eller null. Visas i Hem. Läser bara, styr ingenting. */
function nextChange_(H, pc, st, now) {
  const cur = planCur_(H, pc, now); if (!cur || H.mode !== 'smart' || st.coldUntil > now || (st.remoteSince && H.respectExternal)) return null;
  const last = st.lastApplied, hold = H.minChangeMin > 0 && st.lastChangeAt ? holdUntil_(H, st) : 0;
  let t = last && last.on !== false && last.targetTemperature !== undefined ? Number(last.targetTemperature) : cur[3];
  if (t !== cur[3] && hold <= now) t = cur[3];   // ändringen görs vid nästa körning, inom 5 minuter
  const rows = plan_(H, pc).filter(function (x) { return x[0] + pc.len > now; });
  for (let i = 0; i < rows.length; i++) {
    const at = Math.max(rows[i][0], hold);
    if (rows[i][3] !== t && at > now && at < rows[i][0] + pc.len) return [at, rows[i][3]];
  }
  return null;
}

/** Vilka rutor i Elpris och Historik som är öppna, per inloggad telefon. Sparas i sessionen, eftersom Safari raderar lagring i appens ram. */
const FOLDS_ = ['chg', 'mer', 'mod', 'perf', 'box'];
function saveFolds_(p, user) {
  const s = getJson_(user.key, null); if (!s) return false;
  s.o = FOLDS_.filter(function (k) { return Array.isArray(p.open) && p.open.indexOf(k) >= 0; }).join(',');
  setJson_(user.key, s); return true;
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
 * bara 2 dygn bakåt när historiken redan finns sparad, och tiderna följer wxNext_.
 */
const WX_EVERY_MS_ = 3 * 60 * 60 * 1000;
const WX_DAY_MAX_ = 16, WX_NIGHT_MIN_ = 8;   // anrop per dygn, även nekade, och så många av dem som sparas till natten
const WX_WARN_ = 30 * 60 * 60 * 1000;        // äldre väder än så: varning. Yngre: bara en liten rad
/** Natten då Open-Meteo brukar svara: [kl. 01:20, kl. 05:00] samma dygn som now. */
function wxNight_(now) { const k = dayKey_(now); return [localMid_(k) + 80 * 60000, hourMs_(k, 5)]; }
/** Tid för nästa försök. n = dygnets anrop hittills. Alltid ett försök kl. 01:20, vid nej var 30:e minut till kl. 05, annars var 3:e timme. */
function wxNext_(now, ok, n) {
  const N = wxNight_(now), next0 = now < N[0] ? N[0] : localMid_(dayAdd_(dayKey_(now), 1)) + 80 * 60000;
  let t = now + WX_EVERY_MS_ - 150000;   // triggern går var 5:e minut
  if (!ok && now >= N[0] && now < N[1]) { const g = N[0] + (Math.floor((now - N[0]) / 1800000) + 1) * 1800000; if (g < N[1]) t = g; }
  if (n >= (now < N[0] ? WX_DAY_MAX_ - WX_NIGHT_MIN_ : WX_DAY_MAX_)) t = next0;
  return Math.min(t, next0);
}
function wxDue_(wx, now) { return !wx || now >= (wx.next || Math.max((wx.at || 0) + WX_EVERY_MS_ - 150000, (wx.failAt || 0) + 1800000)); }
function weather_(area, now) {
  const old = getJson_('wx_' + area, null);
  if (!wxDue_(old, now)) return old;
  const today = dayKey_(now), n = old && old.day === today ? old.n || 0 : 0;
  let have = 0;
  if (old && old.d) for (let i = 1; i <= FC_HIST_DAYS_; i++) if (old.d[dayAdd_(today, -i)]) have++;
  const past = old && have >= FC_HIST_DAYS_ - 2 ? 2 : FC_HIST_DAYS_;
  const pts = FC_POINTS_[area] || FC_POINTS_.SE3;
  const url = WEATHER_URL_ + '?latitude=' + pts.map(function (p) { return p[0]; }).join(',') +
    '&longitude=' + pts.map(function (p) { return p[1]; }).join(',') +
    '&hourly=temperature_2m,wind_speed_10m,wind_speed_80m&wind_speed_unit=ms&past_days=' + past +
    '&forecast_days=8&timezone=Europe%2FStockholm';
  try {
    const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { Accept: 'application/json' } });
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
    const wx = { at: now, d: all, day: today, n: n + 1, next: wxNext_(now, true, n + 1) };
    setJson_('wx_' + area, wx);
    return wx;
  } catch (e) {
    const err = cleanErr_(e);
    if (old) { old.failAt = now; old.err = err; old.day = today; old.n = n + 1; old.f = (old.f || 0) + 1; old.next = wxNext_(now, false, n + 1); setJson_('wx_' + area, old); return old; }
    setJson_('wx_' + area, { at: 0, d: {}, failAt: now, err: err, day: today, n: 1, f: 1, next: wxNext_(now, false, 1) });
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
  const wx = weather_(area, now);
  const m = Object.assign(emptyModel_(), getJson_('fm_' + area, {}));
  const fs = getJson_('fs_' + area, []);
  const fe = getJson_('fe_' + area, {});
  evaluate_(m, ph, wx, fs, fe);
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
  const tries = miss && old && old.from === today ? (old.tries || 0) + 1 : 0;
  const wxOld = wx.err && (!wx.at || now - wx.at > WX_WARN_);   // nekade anrop på dagen syns inte
  const wxNote = !wxOld ? '' : wx.at ? wx.err + ' – väder från ' + fmtWhen_(wx.at) + ' används.' : wx.err;
  setJson_('fc_' + area, { at: now, from: today, p: p, sd: sd, wxAt: wx.at, err: wxNote, miss: miss, tries: tries, key: fcKey_(area, now) });
}

/** Det som avgör om gissningen behöver räknas om: senaste kända prisdygn, väderhämtning och datum. */
function fcKey_(area, now) {
  const pc = readPrices_(area);
  const last = pc && pc.days ? Object.keys(pc.days).sort().pop() : '';
  const wx = getJson_('wx_' + area, null);
  return dayKey_(now) + '|' + last + '|' + (wx ? wx.at : 0) + '|' + APP_VERSION;
}
function weatherDue_(area, now) { return wxDue_(getJson_('wx_' + area, null), now); }

/** Från triggern: SE3 har egna modeller (fc3Run_). Övriga: ett elområde per körning, högst en gång i timmen var. Fel stoppar aldrig automatiken. */
function forecastTick_() {
  const now = Date.now();
  if (fc3InUse_()) { try { fc3Run_(); } catch (e) { /* visas i Elpris-fliken */ } }
  const areas = [];
  houses_().forEach(function (h) { const a = houseCfg_(h.id).area; if (!fc2Uses_(a) && areas.indexOf(a) < 0) areas.push(a); });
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

/* ---------- Modell 1: den från 2.7.2, oförändrad (ren funktion: samma kod i appen och i testet bakåt) ----------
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

/* ============================================================
 *  Modell 2, modell 3 och den sammanvägda (SE3, sedan 2.8.0)
 * ============================================================
 * Rena funktioner: samma kod i appen och i testet bakåt. De visas bara – de styr ALDRIG pumpen.
 * K  = sista dygnet med kända priser. Dygn 1 = K+1, dygn 2 = K+2 …
 * px = { 'yyyy-MM-dd': [24 öre exkl. moms] }, wx = { K: [väder för K, K+1 … K+6] } där varje väder är
 *      [temp, vind Tyskland, vind Danmark, vind SE3, vind SE2, sol Tyskland] som dygnsmedel och som
 *      prognosen såg ut när K:s priser kom (kvällen före K). */
const M2_OPT_ = { scale: 30, lambda: 0.6, half: 90, days: 270, hourT: 12 };
const M2_NW_ = 6;

/** Vind (m/s, 100 m) till andel av full effekt. */
function windPower_(v) { return Math.pow(Math.min(1, Math.max(0, (v - 3) / 9.5)), 2.2); }

function m2A_(x) { return Math.asinh(x / M2_OPT_.scale); }

/** Variabler som är lika för alla timmar: 7 priser, 3 + 7 kalender, 12 väder. null om något saknas. */
function m2Common_(px, K, k, wK, wk) {
  const a = px[K], b = px[dayAdd_(K, -1)];
  if (!a || !b || !wK || !wk) return null;
  let m7 = 0;
  for (let i = 0; i < 7; i++) { const d = px[dayAdd_(K, -i)]; if (!d) return null; m7 += mean24_(d) / 7; }
  const out = [a[23], (a[20] + a[21] + a[22] + a[23]) / 4, mean24_(a), mean24_(b), m7, Math.min.apply(null, a), Math.max.apply(null, a)].map(m2A_);
  out.push(offDay_(k) ? 1 : 0, offDay_(K) ? 1 : 0, fc2Kind_(k) === 'mellan' ? 1 : 0);
  const wd = weekday_(k);
  for (let i = 0; i < 7; i++) out.push(i === wd ? 1 : 0);
  for (let j = 0; j < M2_NW_; j++) out.push(wk[j]);
  for (let j = 0; j < M2_NW_; j++) out.push(wk[j] - wK[j]);
  for (let j = 0; j < out.length; j++) if (typeof out[j] !== 'number' || !isFinite(out[j])) return null;
  return out;
}
/** Variabler per timme: samma timme K, samma timme 7 dygn, samma timme samma veckodag som k. */
function m2Hour_(px, K, k) {
  const a = px[K]; let s = dayAdd_(k, -7);
  while (s > K) s = dayAdd_(s, -7);
  if (!a || !px[s]) return null;
  const out = [], days = [];
  for (let i = 0; i < 7; i++) { const d = px[dayAdd_(K, -i)]; if (!d) return null; days.push(d); }
  for (let h = 0; h < 24; h++) { let m = 0; for (let i = 0; i < 7; i++) m += days[i][h] / 7; out.push([m2A_(a[h]), m2A_(m), m2A_(px[s][h])]); }
  return out;
}

/**
 * Tränar dygn "lead" framåt på dygn t.o.m. K och gissar K+lead. En ridge-regression per timme med
 * gemensamma variabler (räknas en gång) och tre per timme. Viktade medel och spridningar, halveringstid 90 dygn.
 * cur = väder för K … K+6 som det är känt nu. Returnerar 24 öre, eller null.
 */
function m2Lead_(px, wx, K, lead, cur) {
  const T = dayAdd_(K, lead);
  const c0 = m2Common_(px, K, T, cur && cur[0], cur && cur[lead]), h0 = m2Hour_(px, K, T);
  if (!c0 || !h0) return null;
  const C = [], Hh = [], Y = [], W = [];
  for (let i = 0; i < M2_OPT_.days; i++) {
    const t = dayAdd_(K, -i), Kt = dayAdd_(t, -lead), w = wx[Kt];
    if (!px[t] || !w) continue;
    const c = m2Common_(px, Kt, t, w[0], w[lead]), hh = c && m2Hour_(px, Kt, t);
    if (!hh) continue;
    C.push(c); Hh.push(hh); Y.push(px[t].map(m2A_)); W.push(Math.pow(0.5, i / M2_OPT_.half));
  }
  const n = C.length, nc = c0.length, p = nc + 3;
  if (n < 60) return null;
  let sw = 0; for (let i = 0; i < n; i++) sw += W[i];
  // Standardisera de gemensamma variablerna.
  const mu = new Float64Array(p), sd = new Float64Array(p), Z = [];
  const col = function (j, get) {
    let m = 0, s = 0;
    for (let i = 0; i < n; i++) m += W[i] * get(i); m /= sw;
    for (let i = 0; i < n; i++) { const d = get(i) - m; s += W[i] * d * d; }
    mu[j] = m; sd[j] = Math.sqrt(s / sw); if (!(sd[j] > 1e-9)) sd[j] = 0;
  };
  for (let j = 0; j < nc; j++) col(j, function (i) { return C[i][j]; });
  for (let i = 0; i < n; i++) { const z = new Float64Array(p); for (let j = 0; j < nc; j++) z[j] = sd[j] ? (C[i][j] - mu[j]) / sd[j] : 0; Z.push(z); }
  const G = []; for (let a = 0; a < p; a++) G.push(new Float64Array(p));
  for (let i = 0; i < n; i++) { const z = Z[i], w = W[i]; for (let a = 0; a < nc; a++) { const wa = w * z[a]; if (wa) for (let b = 0; b <= a; b++) G[a][b] += wa * z[b]; } }
  const out = [], x0 = new Float64Array(p);
  for (let j = 0; j < nc; j++) x0[j] = sd[j] ? (c0[j] - mu[j]) / sd[j] : 0;
  for (let h = 0; h < 24; h++) {
    for (let q = 0; q < 3; q++) {
      const j = nc + q;
      col(j, function (i) { return Hh[i][h][q]; });
      for (let i = 0; i < n; i++) Z[i][j] = sd[j] ? (Hh[i][h][q] - mu[j]) / sd[j] : 0;
      x0[j] = sd[j] ? (h0[h][q] - mu[j]) / sd[j] : 0;
      for (let b = 0; b <= j; b++) G[j][b] = 0;
    }
    let my = 0; for (let i = 0; i < n; i++) my += W[i] * Y[i][h]; my /= sw;
    const r = new Float64Array(p);
    for (let i = 0; i < n; i++) {
      const z = Z[i], w = W[i], wy = w * (Y[i][h] - my);
      for (let a = 0; a < p; a++) r[a] += wy * z[a];
      for (let a = nc; a < p; a++) { const wa = w * z[a]; for (let b = 0; b <= a; b++) G[a][b] += wa * z[b]; }
    }
    const beta = m2Solve_(G, r, M2_OPT_.lambda * sw);
    let v = my; for (let j = 0; j < p; j++) v += beta[j] * x0[j];
    out.push(Math.sinh(v) * M2_OPT_.scale);
  }
  return out.every(isFinite) ? out : null;
}
/** Löser (G + λI) b = r med Cholesky. G: nedre triangeln. */
function m2Solve_(G, r, lam) {
  const p = r.length, L = [];
  for (let i = 0; i < p; i++) {
    L.push(new Float64Array(p));
    for (let j = 0; j <= i; j++) {
      let s = G[i][j] + (i === j ? lam : 0);
      for (let k = 0; k < j; k++) s -= L[i][k] * L[j][k];
      L[i][j] = i === j ? Math.sqrt(s) : s / L[j][j];
    }
  }
  const y = new Float64Array(p), x = new Float64Array(p);
  for (let i = 0; i < p; i++) { let s = r[i]; for (let k = 0; k < i; k++) s -= L[i][k] * y[k]; y[i] = s / L[i][i]; }
  for (let i = p - 1; i >= 0; i--) { let s = y[i]; for (let k = i + 1; k < p; k++) s -= L[k][i] * x[k]; x[i] = s / L[i][i]; }
  return x;
}
/** Modell 2: dygn 1 … leads. Timankaret drar första gissade timmen till sista kända pris och klingar av (12 h). */
function m2Predict_(px, wx, K, cur, leads) {
  const out = {}; let diff = null;
  for (let l = 1; l <= (leads || 6); l++) {
    const p = m2Lead_(px, wx, K, l, cur);
    if (l === 1 && p) diff = px[K][23] - p[0];
    if (!p) continue;
    out[dayAdd_(K, l)] = p.map(function (v, h) { return r1_(v + (diff === null ? 0 : diff * Math.exp(-((l - 1) * 24 + h) / M2_OPT_.hourT))); });
  }
  return out;
}

/**
 * Modell 3: öppna prognosen (8bitcat Elprisprognos). o = { kt: sista kända dygn när den gjordes, d: { dag: [24 öre] } }.
 * Var K en gissning i filen flyttas prognosen mot det verkliga priset för K (ankare). Var K redan känt: inget ankare.
 */
function m3Predict_(o, px, K, leads) {
  const out = {};
  if (!o || !o.d) return out;
  const g = K > o.kt ? o.d[K] : null, a = px[K];
  const d = g && a ? mean24_(a) - mean24_(g) : 0, e = g && a ? a[23] - g[23] : 0;
  for (let l = 1; l <= (leads || 6); l++) {
    const k = dayAdd_(K, l), p = o.d[k];
    if (!p) continue;
    out[k] = p.map(function (v, h) { return r1_(v + 0.6 * d * Math.pow(0.7, l - 1) + 0.8 * (e - 0.6 * d) * Math.exp(-((l - 1) * 24 + h) / 24)); });
  }
  return out;
}

/** Sammanvägd: rakt snitt av de modeller som finns för dygnet. ms = [{ dag: [24] }, …]. */
function mixPredict_(ms, K, leads) {
  const out = {};
  for (let l = 1; l <= (leads || 6); l++) {
    const k = dayAdd_(K, l), have = ms.map(function (m) { return m && m[k]; }).filter(Boolean);
    if (!have.length) continue;
    const r = []; for (let h = 0; h < 24; h++) { let s = 0; have.forEach(function (p) { s += p[h]; }); r.push(r1_(s / have.length)); }
    out[k] = r;
  }
  return out;
}
function r1_(v) { return Math.round(v * 10) / 10; }

/* ============================================================
 *  Laddråd: ladda bilen i natt eller vänta? (bara råd – styr ingenting)
 * ============================================================ */

const CHG_KWH_ = 2.7;     // ungefärlig energi per laddtimme
const CHG_MIN_ = 5;       // öre/kWh: mindre skillnad än så spelar ingen roll

/** Lokal timme h dygn k som ms, även när sommartid börjar eller slutar. */
function hourMs_(k, h) {
  const t = localMid_(k) + h * HOUR_; let d = hourOf_(t) - h;
  if (d > 12) d -= 24; if (d < -12) d += 24;
  return t - d * HOUR_;
}
/** Inställningarna för ett hus: natt från–till, timmar = laddbehov / procent per timme (uppåt), nätter att vänta. */
function chargeCfg_(H) {
  const len = ((H.chgTo - H.chgFrom + 24) % 24) || 24, need = Math.max(1, Math.ceil(H.chgNeed / H.chgRate - 1e-9));
  return { from: H.chgFrom, to: H.chgTo, need: need, n: Math.min(need, len), wait: H.chgWait };
}
/**
 * Billigaste sammanhängande timmar för varje natt. hrs = [[ms, pris, 1 om gissat]]. Bara timmar som är kvar räknas;
 * hinner laddningen inte klart i den pågående natten börjar listan med nästa natt.
 * Returnerar [{ m: dygnet natten går mot, s: start, t: slut, p: snittpris eller null, g: gissat }].
 */
function chargeNights_(hrs, now, c) {
  const cur = Math.floor(now / HOUR_) * HOUR_, at = {}, over = c.to <= c.from, out = [];
  hrs.forEach(function (x) { at[x[0]] = x; });
  let e = dayAdd_(dayKey_(now), over ? -1 : 0);
  for (let i = 0; i < 9 && out.length <= c.wait; i++, e = dayAdd_(e, 1)) {
    const m = over ? dayAdd_(e, 1) : e, b = hourMs_(m, c.to), a = Math.max(hourMs_(e, c.from), cur);
    if (!out.length && b - a < c.n * HOUR_) continue;
    let best = null;
    for (let s = a; s + c.n * HOUR_ <= b; s += HOUR_) {
      let sum = 0, g = 0, j = 0;
      for (; j < c.n; j++) { const x = at[s + j * HOUR_]; if (!x) break; sum += x[1]; if (x[2]) g = 1; }
      if (j === c.n && (!best || sum / c.n < best.p - 1e-9)) best = { m: m, s: s, t: s + c.n * HOUR_, p: sum / c.n, g: g };
    }
    out.push(best || { m: m, s: 0, t: 0, p: null, g: 0 });
  }
  return out;
}
/** Bästa natten och skillnaden: i natt mot bästa senare natt. { i, alt, diff } – diff null om det bara finns en natt med pris. */
function chargeBest_(nights) {
  if (!nights.length || nights[0].p === null) return null;
  let later = 0;
  for (let i = 1; i < nights.length; i++) if (nights[i].p !== null && (!later || nights[i].p < nights[later].p)) later = i;
  if (!later) return { i: 0, alt: 0, diff: null };
  const d = nights[0].p - nights[later].p;
  return d > 0 ? { i: later, alt: later, diff: d } : { i: 0, alt: later, diff: -d };
}
function chargeBin_(d) { return d < 5 ? 0 : d < 15 ? 1 : d < 30 ? 2 : 3; }   // öre/kWh inkl. moms

/* ============================================================
 *  SE3 i drift: väder, öppna prognosen, låsta gissningar och uppföljning (2.8.0)
 * ============================================================
 * Allt här visas bara – pumpen styrs aldrig av en gissning. Andra elområden har den gamla modellen.
 * Egenskaper (öre exkl. moms). * = komprimerad (gzip) och delad i bitar om högst 8,5 kB:
 *   f3_SE3    läge: startfil, senaste väder, öppna prognosen, senaste omräkning
 *   f3v_SE3   det som Elpris-fliken visar utan historik
 *   f3x_SE3*  från startfilen: osäkerhetsband, normala fel och säkerheten för laddrådet
 *   f3p_SE3*  timpriser 284 dygn          f3w_SE3*  väderprognoser som de såg ut kvällen före (modell 2)
 *   f3g_SE3*  låsta gissningar            f3e_SE3*  uppföljning per dygn    f3q_SE3*  gissningar som väntar på facit
 *   f3c_SE3*  modell 4 (Chronos): låsta gissningar och de som väntar på facit   ch_<hus>  sparade laddråd
 * Modell 1 är 2.7.2 oförändrad: 90 dygn priser och väder i wx2_SE3 (samma format som förut, så att
 * "Återställ förra versionen" fungerar). */
const FC2_AREA_ = 'SE3';
const FC2_OPT_ = { vars: ['tS', 'wS', 'wN', 'wDE'], histDays: 90, half: 20, lambda: 0.15, robust: false, arF: 0,
  shapeDays: 14, shapeDaysOff: 28, halfShape: 5, scaleShape: false, floor: 20, mellan: false,
  // Vind får aldrig höja priset (2.7.1). Mellandagar = halva helgavdraget: jularna 2022–2025 gav andelen
  // 1,12 / 0,36 / 1,22 / 0,53 efter hänsyn till temperatur och vind – för spretigt, därför 0,5.
  nonPos: ['wS', 'wN', 'wDE'], mellanFrac: 0.5,
  // 2.7.2 (valt på de 16 veckorna före slutprovet): timankare g=1, T=12 timmar och spärr mot språng vid midnatt.
  hourG: 1, hourT: 12, hourMode: 'jump', jumpCap: true };
const F3_FILE_ = 'app/fc4_se3.json';
const F3_FILE_ID_ = '2.9.0';      // byts när startfilen ska läsas in på nytt
const F3_PX_DAYS_ = 284;          // 270 dygn träning + 6 dygn framåt + 7 dygn bakåt
const F3_WX_DAYS_ = 277;
const F3_LOCK_DAYS_ = 100;        // så långt bakåt går det att bläddra
const F3_SER_ = ['s', 'm1', 'm2', 'm3'];   // sammanvägd (bestämmer alla råd), modell 1, 2 och 3. Modell 4 sparas för sig (f3c_SE3) så att 2.8.1 kan läsa resten.
const F3_ALL_ = F3_SER_.concat(['m4']);
const F3_LEADS_ = [1, 3, 5];
const F3_WX_OLD_ = 36 * HOUR_;    // äldre väder än så: den sammanvägda räknar bara med modell 3 och 4
const F3_OPEN_FROM_ = '10:45';
const F3_OPEN_MAX_ = 8;           // försök per dygn
const F3_OPEN_AGE_ = 48 * HOUR_;
const F3_OPEN_URL_ = 'https://8bitcat.github.io/elprisprognos/api/v1/SE3/prognoser/';   // <datum>.json, modell 3 och 4 i samma fil
const F3_OPEN_URL2_ = 'https://raw.githubusercontent.com/8bitcat/elprisprognos/main/api/v1/SE3/prognoser/';   // samma fil i repot
const F3_OLD_ = ['py_SE3', 'bt_SE3', 'fc2_SE3', 'fs2_SE3', 'fl_SE3', 'fv_SE3', 'fh_SE3'];   // från 2.7, läses inte av 2.8.0 och senare
// Orter i det enda väderanropet. 0–4: modell 1 (Stockholm, Göteborg, Karlstad, Sundsvall, Nordtyskland).
// 5–11: modell 2 (Tyskland ×3, Danmark, SE3 ×2, SE2). Temperatur för modell 2 är ort 0 och 1, sol är ort 6 och 7.
const F3_LOCS_ = [[59.33, 18.07], [57.71, 11.97], [59.38, 13.50], [62.39, 17.31], [54.00, 9.00],
  [53.5, 8.5], [52.5, 12.2], [51.6, 7.5], [56.3, 8.6], [58.4, 13.0], [60.4, 16.5], [62.6, 16.5]];

function fc2Uses_(area) { return area === FC2_AREA_; }
function cheap4_(a) { return a.map(function (v, h) { return [v, h]; }).sort(function (x, y) { return x[0] - y[0] || x[1] - y[1]; }).slice(0, 4).map(function (x) { return x[1]; }); }
function mean24_(a) { return a.reduce(function (x, y) { return x + y; }, 0) / a.length; }

/* ---------- Komprimerad lagring ---------- */

const BIG_CHUNK_ = 8500;
function putBig_(key, obj) {
  const b = Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(JSON.stringify(obj), 'text/plain')).getBytes());
  const old = getJson_(key, null), set = {}; let n = 0;
  for (let i = 0; i < b.length; i += BIG_CHUNK_) set[key + '_' + (n++)] = b.slice(i, i + BIG_CHUNK_);
  set[key] = JSON.stringify({ n: n, len: b.length });
  props_().setProperties(set);   // allt skrivs i ett anrop
  for (let i = n; old && i < old.n; i++) props_().deleteProperty(key + '_' + i);
}
/** Saknas nyckeln: def. Går den inte att läsa kastas ett fel, så att sparad historik aldrig skrivs över av misstag. */
function getBig_(key, def) {
  for (let t = 0; t < 3; t++) {
    const m = getJson_(key, null);
    if (!m) return def;
    let b = ''; for (let i = 0; i < m.n; i++) b += props_().getProperty(key + '_' + i) || '';
    if (b.length === m.len) {
      try { return JSON.parse(Utilities.ungzip(Utilities.newBlob(Utilities.base64Decode(b), 'application/x-gzip')).getDataAsString('UTF-8')); } catch (e) { /* läses en gång till */ }
    }
    Utilities.sleep(250);   // kan ha lästs mitt i en skrivning
  }
  const e = new Error('Sparad data kunde inte läsas (' + key + ')'); e.big = key; throw e;
}
/** { dag: värde } ↔ { d0, a: [värde | 0 …] } (tar mindre plats). */
function packDays_(o, fn) {
  const ks = Object.keys(o).sort(); if (!ks.length) return { d0: '', a: [] };
  const a = []; for (let k = ks[0]; k <= ks[ks.length - 1]; k = dayAdd_(k, 1)) a.push(o[k] ? fn(o[k]) : 0);
  return { d0: ks[0], a: a };
}
function unpackDays_(p, fn) {
  const o = {}; if (!p || !p.d0) return o;
  p.a.forEach(function (v, i) { if (v) o[dayAdd_(p.d0, i)] = fn(v); });
  return o;
}
// Priser sparas som tiondels öre, varje timme som skillnaden mot timmen före.
function packPx_(P) { return packDays_(P, function (a) { return a.map(function (v, h) { return Math.round(v * 10) - (h ? Math.round(a[h - 1] * 10) : 0); }); }); }
function unpackPx_(p) { return unpackDays_(p, function (a) { let s = 0; return a.map(function (v) { s += v; return s / 10; }); }); }
function same_(v) { return v; }

/** Gissningarna har ett eget lås så att de aldrig bromsar styrningen av pumpen. Returnerar false om en omräkning redan pågår. */
function withFcLock_(fn) {
  const l = LockService.getUserLock();
  if (!l.tryLock(50)) return false;
  try { fn(); return true; } finally { l.releaseLock(); }
}

/* ---------- Startfilen ---------- */

/** Historik, testresultat och senaste kända prognoser från repot. Läses en gång. Det som redan finns skrivs aldrig över. */
function fc3Load_(st, now) {
  if (st.file === F3_FILE_ID_ || (st.fileNext && now < st.fileNext)) return;
  try {
    const c = cfg_();
    const r = UrlFetchApp.fetch('https://raw.githubusercontent.com/' + c.githubRepo + '/' + (c.githubBranch || 'main') + '/' + F3_FILE_, { muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) throw new Error('GitHub svarade ' + r.getResponseCode());
    const j = JSON.parse(r.getContentText('UTF-8'));
    if (!j || j.area !== 'SE3' || j.id !== F3_FILE_ID_ || !j.px || !j.wx || !j.lock || !j.ev || !j.x) throw new Error('startfilen är trasig');
    const add = function (key, file, un, pk) {
      const have = un(getBig_(key, null)), nw = un(file);
      Object.keys(nw).forEach(function (k) { if (!have[k]) have[k] = nw[k]; });
      putBig_(key, pk(have)); return have;
    };
    const P = add('f3p_SE3', j.px, unpackPx_, packPx_);
    add('f3w_SE3', j.wx, function (p) { return unpackDays_(p, same_); }, function (o) { return packDays_(o, same_); });
    // Testade bakåt räknas om (med modell 4). Skarpa gissningar (1) ändras aldrig.
    withLock_(function () {
      const G = getBig_('f3g_SE3', {}), C = getBig_('f3c_SE3', { g: {}, q: {} }), l4 = j.lock4 || {};
      Object.keys(j.lock).forEach(function (k) { if (G[k] && G[k][1] === 1) return; G[k] = j.lock[k]; if (l4[k]) C.g[k] = l4[k]; });
      putBig_('f3g_SE3', G); putBig_('f3c_SE3', C);
    });
    const E = getBig_('f3e_SE3', { b: {}, s: {} }); E.b = j.ev; putBig_('f3e_SE3', E);
    putBig_('f3x_SE3', j.x);
    // Modell 1: väder 90 dygn bakåt och timpriser 28 dygn, bara det som saknas.
    const today = dayKey_(now), wx2 = getJson_('wx2_SE3', { at: 0, d: {} }), ph = getJson_('ph_SE3', { d: {} });
    Object.keys(j.w1).forEach(function (k) { if (!wx2.d[k] && k >= dayAdd_(today, -FC2_OPT_.histDays - 2)) wx2.d[k] = j.w1[k]; });
    setJson_('wx2_SE3', wx2);
    for (let i = 0; i <= FC_HIST_DAYS_; i++) { const k = dayAdd_(today, -i); if (!ph.d[k] && P[k]) ph.d[k] = P[k]; }
    setJson_('ph_SE3', ph);
    if (j.cur && !(st.wx && st.wx.at >= j.cur.at)) st.wx = Object.assign(st.wx || {}, { at: j.cur.at, d: j.cur.d });
    if (j.open && !(st.open && (st.open.at > j.open.at || (st.open.at === j.open.at && st.open.c)))) st.open = j.open;
    st.file = F3_FILE_ID_; delete st.fileErr; delete st.fileNext; delete st.fileN;
  } catch (e) {
    st.fileN = (st.fileN || 0) + 1; st.fileErr = cleanErr_(e).slice(0, 200);
    st.fileNext = now + (st.fileN < 4 ? 5 : 60) * 60 * 1000;
  }
}

/* ---------- Väder: allt i ett anrop, högst 8 per dygn ---------- */

function wxQ_(v, s) { return v === null || v === undefined || !isFinite(v) ? null : Math.round(v * s) / s; }

/** Ett anrop till Open-Meteo. Returnerar { m1: { dag: [temp, vind, vind, vind] }, m2: { dag: [temp·10, vind·200 ×4, sol] } } eller kastar. */
function fetchWx3_() {
  const url = WEATHER_URL_ + '?latitude=' + F3_LOCS_.map(function (p) { return p[0]; }).join(',') +
    '&longitude=' + F3_LOCS_.map(function (p) { return p[1]; }).join(',') +
    '&hourly=temperature_2m,wind_speed_10m,wind_speed_80m,wind_speed_100m,shortwave_radiation&wind_speed_unit=ms' +
    '&past_days=2&forecast_days=8&timezone=Europe%2FStockholm';
  const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { Accept: 'application/json' } });
  if (r.getResponseCode() !== 200) throw new Error(r.getResponseCode() === 429 ? 'Open-Meteo nekade anropet (för många anrop just nu)' : 'Open-Meteo svarade ' + r.getResponseCode());
  const j = JSON.parse(r.getContentText());
  if (!Array.isArray(j) || j.length !== F3_LOCS_.length) throw new Error('Open-Meteo gav ett oväntat svar');
  const num = function (x) { return x === null || x === undefined || !isFinite(x) ? null : Number(x); };
  /** Dygnsmedel för en eller flera orter. fn räknar om varje timvärde. Alla orter måste ha värdet för timmen. */
  const day = function (locs, v, fn, min) {
    const acc = {}, hs = locs.map(function (i) { return j[i] && j[i].hourly; });
    if (hs.some(function (h) { return !h || !Array.isArray(h.time) || !Array.isArray(h[v]); })) return acc;
    hs[0].time.forEach(function (t, i) {
      let s = 0; for (let q = 0; q < hs.length; q++) { const x = num(hs[q][v][i]); if (x === null) return; s += fn ? fn(x) : x; }
      const k = String(t).slice(0, 10), a = acc[k] = acc[k] || [0, 0]; a[0] += s / hs.length; a[1]++;
    });
    Object.keys(acc).forEach(function (k) { acc[k] = acc[k][1] >= min ? acc[k][0] / acc[k][1] : null; });
    return acc;
  };
  const T = day([0], 'temperature_2m', null, 12);
  const W80 = [1, 2].map(function (i) { const a = day([i], 'wind_speed_80m', null, 12); return Object.keys(a).some(function (k) { return a[k] !== null; }) ? a : day([i], 'wind_speed_10m', null, 12); });
  const wN = day([3], 'wind_speed_100m', null, 12), wDE = day([4], 'wind_speed_100m', null, 12);
  const m2 = [[[0, 1], 'temperature_2m', null, 10], [[5, 6, 7], 'wind_speed_100m', windPower_, 200], [[8], 'wind_speed_100m', windPower_, 200],
    [[9, 10], 'wind_speed_100m', windPower_, 200], [[11], 'wind_speed_100m', windPower_, 200], [[6, 7], 'shortwave_radiation', null, 1]]
    .map(function (x) { return [day(x[0], x[1], x[2], 20), x[3]]; });
  const out = { m1: {}, m2: {} }, all = function (a) { return a.every(function (v) { return v !== null; }); };
  Object.keys(T).forEach(function (k) {
    const g = W80[0][k], c = W80[1][k];
    const a = [wxQ_(T[k], 10), g === null || g === undefined || c === null || c === undefined ? null : wxQ_((g + c) / 2, 10), wxQ_(wN[k], 10), wxQ_(wDE[k], 10)];
    if (all(a)) out.m1[k] = a;
    const b = m2.map(function (x) { const v = x[0][k]; return v === null || v === undefined ? null : Math.round(v * x[1]); });
    if (all(b)) out.m2[k] = b;
  });
  if (!Object.keys(out.m1).length && !Object.keys(out.m2).length) throw new Error('Open-Meteo gav inga värden');
  return out;
}

/** Hämtar väder på tiderna i wxNext_, aldrig fler än 16 anrop per dygn. */
function fc3Weather_(st, now) {
  const w = st.wx = st.wx || { at: 0, d: {} }, today = dayKey_(now);
  if (w.day !== today) { w.day = today; w.n = 0; }
  if (w.next && now < w.next) return;
  w.n++;
  try {
    const f = fetchWx3_(), wx2 = getJson_('wx2_SE3', { at: 0, d: {} }), keep = dayAdd_(today, -FC2_OPT_.histDays - 2), y = dayAdd_(today, -1);
    // Från i går och framåt gäller det nya. Äldre dygn fylls bara i om de saknas.
    Object.keys(f.m1).forEach(function (k) { if (k >= y || !wx2.d[k]) wx2.d[k] = f.m1[k]; });
    Object.keys(wx2.d).forEach(function (k) { if (k < keep) delete wx2.d[k]; });
    wx2.at = now; setJson_('wx2_SE3', wx2);
    w.d = f.m2; w.at = now; w.fails = 0; w.err = ''; w.next = wxNext_(now, true, w.n);
  } catch (e) {
    w.fails = (w.fails || 0) + 1; w.err = cleanErr_(e).slice(0, 200);
    w.next = wxNext_(now, false, w.n);
  }
}

/* ---------- Modell 3: öppna prognosen ---------- */

/** Kontrollerar filen och plockar ut dygnen som behövs. Allt behandlas som ren data. Kastar om något inte stämmer. */
function openParse_(text, now) {
  const bad = function (why) { throw new Error('Öppna prognosen godkändes inte: ' + why); };
  if (typeof text !== 'string' || text.length > 4e6) bad('fel storlek');
  let j = null; try { j = JSON.parse(text); } catch (e) { bad('trasig fil'); }
  if (!j || j.omrade !== 'SE3') bad('fel elområde');
  if (j.enhet !== 'SEK/kWh') bad('fel enhet');
  const u = /^(\d{4}-\d\d-\d\d)T(\d\d):(\d\d)/.exec(String(j.utfardad)), kt = String(j.kanda_priser_tom);
  if (!u || !/^\d{4}-\d\d-\d\d$/.test(kt)) bad('datum saknas');
  const at = hourMs_(u[1], +u[2]) + u[3] * 60000;
  if (!isFinite(at) || at > now + 15 * 60000) bad('fel datum');
  if (now - at > F3_OPEN_AGE_) bad('äldre än 48 timmar');
  if (kt < dayAdd_(u[1], -2) || kt > dayAdd_(u[1], 1)) bad('fel sista kända dygn');
  const name = j.huvudmodell && j.huvudmodell.timme, T = j.timmar;
  const take = function (key) {
    const rows = typeof key === 'string' && T && Object.prototype.hasOwnProperty.call(T, key) ? T[key] : null, d = {};
    if (!Array.isArray(rows) || rows.length < 23 || rows.length > 1000) bad('timmar saknas');
    const per = {}; let prev = 0;
    rows.forEach(function (x) {
      const t = Date.parse(x && x.start), p = x && x.p50;
      if (!isFinite(t) || t % HOUR_ || (prev && t !== prev + HOUR_)) bad('lucka i timmarna');
      if (typeof p !== 'number' || !isFinite(p) || p < -5 || p > 20) bad('orimligt pris');
      prev = t; const k = dayKey_(t); (per[k] = per[k] || []).push([t, p * 100]);
    });
    const ks = Object.keys(per).sort();
    if (ks[0] !== dayAdd_(kt, 1)) bad('fel första dygn');
    ks.slice(0, 9).forEach(function (k) {
      if (per[k].length !== dayHours_(k).length || per[k].length < 23 || per[k].length > 25) bad('ofullständigt dygn');
      d[k] = to24_(per[k]);
    });
    return d;
  };
  // Modell 3 och 4 godkänns var för sig: är den ena trasig används ändå den andra.
  const out = { at: at, kt: kt, m: '', d: {}, c: null }; let e3 = null;
  try { out.d = take(name); out.m = name.replace(/[^\w.-]/g, '').slice(0, 20); } catch (e) { e3 = e; }
  try { out.c = take('chronos2'); } catch (e) { if (e3) throw e3; out.ce = cleanErr_(e).slice(0, 120); }
  if (e3) out.de = cleanErr_(e3).slice(0, 120);
  return out;
}

/** Hämtar den öppna prognosen från 10:45, högst en gång i timmen tills dagens finns och högst 8 försök per dygn. */
function fc3Open_(st, now) {
  const o = st.open || null, t = st.ot = st.ot || {}, today = dayKey_(now);
  if (t.day !== today) { t.day = today; t.n = 0; t.last = 0; }
  if (o && dayKey_(o.at) === today && o.c !== undefined) return;   // utan c: hämtad av 2.8, som inte sparade modell 4
  if (hm_(now) < F3_OPEN_FROM_ || t.n >= F3_OPEN_MAX_ || (t.last && now - t.last < HOUR_)) return;
  t.n++; t.last = now;
  let err = '';
  // Dagens fil. Finns den inte än och den sparade är äldre än gårdagens (eller saknas) hämtas gårdagens så länge.
  const yest = dayAdd_(today, -1), urls = [F3_OPEN_URL_ + today + '.json', F3_OPEN_URL2_ + today + '.json'];
  if (!o || o.c === undefined || dayKey_(o.at) < yest) urls.push(F3_OPEN_URL_ + yest + '.json', F3_OPEN_URL2_ + yest + '.json');
  urls.some(function (url, i) {
    try {
      const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { Accept: 'application/json' } });
      if (r.getResponseCode() !== 200) throw new Error('Öppna prognosen svarade ' + r.getResponseCode());
      const nw = openParse_(r.getContentText('UTF-8'), now);
      if (!st.open || nw.at > st.open.at || (nw.at === st.open.at && st.open.c === undefined)) st.open = nw;
      err = nw.de || nw.ce || ''; return true;
    } catch (e) { if (i < 2 || !err) err = cleanErr_(e).slice(0, 160); return false; }
  });
  t.err = err;
}

/* ---------- Omräkning ---------- */

/** Timpriser 284 dygn bakåt. Nya dygn kommer från de vanliga priserna, saknade äldre dygn hämtas några i taget. */
function fc3Prices_(now) {
  const P = unpackPx_(getBig_('f3p_SE3', null)), ph = syncPriceHist_('SE3', now), today = dayKey_(now), keep = dayAdd_(today, -F3_PX_DAYS_);
  let ch = false, miss = 0, got = 0;
  Object.keys(ph.d).forEach(function (k) { if (!P[k]) { P[k] = ph.d[k]; ch = true; } });
  for (let i = 1; i <= F3_PX_DAYS_; i++) {
    const k = dayAdd_(today, -i); if (P[k]) continue;
    miss++; if (got >= 4) continue; got++;
    try { const raw = fetchPriceDay_('SE3', k); if (raw) { P[k] = to24_(validDay_(raw, k)); ch = true; miss--; } } catch (e) { /* nästa gång */ }
  }
  Object.keys(P).forEach(function (k) { if (k < keep) { delete P[k]; ch = true; } });
  if (ch) putBig_('f3p_SE3', packPx_(P));
  return { P: P, miss: miss };
}

/** Modell 1: exakt som 2.7.2 (90 dygn, timpriser 28 dygn, väder som senast hämtat). */
function fc3Model1_(P, K, info) {
  const wx2 = getJson_('wx2_SE3', { at: 0, d: {} }), hist = {}, fut = {};
  const X = function (k) { const w = wx2.d[k]; return w ? { tS: w[0], wS: w[1], wN: w[2], wDE: w[3] } : {}; };
  for (let i = 0; i < FC2_OPT_.histDays; i++) { const k = dayAdd_(K, -i); if (P[k]) hist[k] = { y: r1_(mean24_(P[k])), h: i < 28 ? P[k] : null, x: X(k) }; }
  for (let l = 1; l <= 6; l++) { const k = dayAdd_(K, l); fut[k] = { x: X(k) }; }
  return fc2Predict_(hist, fut, K, FC2_OPT_, info) || {};
}

/** Fel för en gissning mot verkligt: [per timme, kl. 00–08, medelfel med tecken] i tiondels öre och träff på billigaste 4 timmarna. */
function fc3Score_(p, a) {
  if (!p || !a) return 0;
  let e = 0, n = 0, s = 0; for (let h = 0; h < 24; h++) { const d = p[h] - a[h]; e += Math.abs(d); s += d; if (h < 8) n += Math.abs(d); }
  const c = cheap4_(a);
  return [Math.round(e / 2.4), Math.round(n / 0.8), Math.round(s / 2.4), cheap4_(p).filter(function (h) { return c.indexOf(h) >= 0; }).length];
}
/** 7-dygnssnittet per timme som det var när K var sista kända dygn. */
function mean7_(P, K) {
  const r = []; for (let i = 0; i < 7; i++) { const d = P[dayAdd_(K, -i)]; if (!d) return null; for (let h = 0; h < 24; h++) r[h] = (r[h] || 0) + d[h] / 7; }
  return r;
}
/** Skarp uppföljning: jämför gissningarna som gjordes när morgondagens pris kom med verkligt pris, dygn 1, 3 och 5. */
function fc3Evaluate_(P, G, Q, E, C) {
  let ch = false;
  Object.keys(Q).forEach(function (K) {
    F3_LEADS_.forEach(function (l, i) {
      const t = dayAdd_(K, l), g = l === 1 ? (G[t] && G[t][1] ? G[t].slice(2, 6) : null) : Q[K][l];
      if (!P[t] || !g || (E.s[t] && E.s[t][i])) return;
      const row = E.s[t] = E.s[t] || [0, 0, 0], c = l === 1 ? C.g[t] : C.q[K] && C.q[K][l];
      // Ordning: sammanvägd, modell 1–3, snitt 7 dygn, modell 4 (sist, så att 2.8.1 läser rätt kolumner).
      row[i] = g.concat([mean7_(P, K), c || null]).map(function (p) { return fc3Score_(p, P[t]); }); ch = true;
    });
    if (P[dayAdd_(K, 5)]) { delete Q[K]; delete C.q[K]; ch = true; }
  });
  const ks = Object.keys(E.s).sort(); while (ks.length > 45) { delete E.s[ks.shift()]; ch = true; }
  return ch;
}
/** Snitt för de senaste 14 och 30 dygnen: { p: [[första, sista, antal] ×2], t: [14 dygn, 30 dygn] } med [dygn 1, 3, 5][serie] = [fel, 00–08, tecken, träff, antal]. */
function fc3Sum_(ev) {
  const ks = Object.keys(ev).sort(); if (!ks.length) return null;
  return { p: [14, 30].map(function (N) { const u = ks.slice(-N); return [u[0], u[u.length - 1], u.length]; }), t: [14, 30].map(function (N) {
    const use = ks.slice(-N);
    return F3_LEADS_.map(function (l, i) {
      return [0, 1, 2, 3, 4, 5].map(function (q) {
        const s = [0, 0, 0, 0]; let n = 0;
        use.forEach(function (k) { const r = ev[k][i] && ev[k][i][q]; if (r) { n++; for (let c = 0; c < 4; c++) s[c] += r[c]; } });
        return n ? [r1_(s[0] / n / 10), r1_(s[1] / n / 10), r1_(s[2] / n / 10), Math.round(s[3] / n * 100) / 100, n] : 0;
      });
    });
  }) };
}

/** Låser gissningen för ett dygn. Skrivs en enda gång: finns dygnet redan rörs det aldrig. Huvudlåset gör att två körningar inte kan skriva samtidigt. */
function fc3LockDay_(k, row, m4, today) {
  return withLock_(function () {
    const G = getBig_('f3g_SE3', {});
    if (G[k]) return G;
    const C = getBig_('f3c_SE3', { g: {}, q: {} }), from = dayAdd_(today, -F3_LOCK_DAYS_);
    if (m4) C.g[k] = m4; else delete C.g[k];
    Object.keys(C.g).forEach(function (d) { if (d < from) delete C.g[d]; });
    putBig_('f3c_SE3', C);
    G[k] = row;
    Object.keys(G).forEach(function (d) { if (d < from) delete G[d]; });
    putBig_('f3g_SE3', G);
    return G;
  });
}

/** Allt som hör till gissningarna. Anropas från triggern och när sidan öppnas efter en uppdatering, alltid inom gissningarnas lås. */
function fc3Update_(now) {
  const st = getJson_('f3_SE3', {}), today = dayKey_(now), tomorrow = dayAdd_(today, 1);
  const before = JSON.stringify(st);
  try {
    F3_OLD_.forEach(function (k) { if (hasProp_(k)) props_().deleteProperty(k); });
    fc3Load_(st, now); fc3Weather_(st, now); fc3Open_(st, now);
    const pc = readPrices_('SE3');
    const last = hasDay_(pc, tomorrow) ? tomorrow : hasDay_(pc, today) ? today : '';
    const key = [today, last, st.wx.at, st.open ? st.open.at : 0, st.file || '', APP_VERSION, now - (st.wx.at || 0) > F3_WX_OLD_ ? 'v' + (st.open && now - st.open.at <= F3_OPEN_AGE_ ? 1 : 0) : ''].join('|');
    if (st.fill && st.fill.day !== today) st.fill = null;
    const filling = st.fill && st.fill.miss && st.fill.n < 30;   // priser som saknas hämtas i små omgångar
    if (key !== st.key || filling) { fc3Compute_(st, now, today); st.key = key; }
    delete st.bad;
  } catch (e) {
    st.err = cleanErr_(e).slice(0, 300); st.errAt = now;
    // Går sparad data inte att läsa på en timme (ska inte kunna hända) börjar just den delen om från startfilen.
    if (e.big) { st.bad = { k: e.big, n: st.bad && st.bad.k === e.big ? st.bad.n + 1 : 1 }; if (st.bad.n >= 12) { props_().deleteProperty(e.big); st.file = ''; delete st.bad; } }
  }
  if (JSON.stringify(st) !== before) setJson_('f3_SE3', st);
  try { chargeTick_(now); } catch (e) { /* laddrådet visas ändå */ }
}

function fc3Compute_(st, now, today) {
  const pr = fc3Prices_(now), P = pr.P, tomorrow = dayAdd_(today, 1);
  st.fill = { day: today, miss: pr.miss, n: st.fill ? (st.fill.n || 0) + 1 : 0 };
  let K = tomorrow; for (let i = 0; i < 10 && !P[K]; i++) K = dayAdd_(K, -1);
  if (!P[K]) { st.err = 'Väntar på elpriser'; st.errAt = now; return; }
  const W = unpackDays_(getBig_('f3w_SE3', null), same_), wd = st.wx.d || {}, cur = [], why = {}, info = {};
  for (let l = 0; l <= 6; l++) cur.push(wd[dayAdd_(K, l)] || null);
  // Modell 2:s väder sparas som det såg ut när K:s priser kom (kvällen före). Dygn 6 används bara på morgonen och sparas då.
  let chW = false;
  if (K > today && !W[K] && cur[0]) { W[K] = cur.map(function (x) { return x || 0; }); chW = true; }
  else if (K === today && W[K] && cur[6]) { W[K][6] = cur[6]; chW = true; }
  if (chW) { Object.keys(W).forEach(function (k) { if (k < dayAdd_(today, -F3_WX_DAYS_)) delete W[k]; }); putBig_('f3w_SE3', packDays_(W, same_)); }

  const run = function (id, fn, miss) { let r = {}; try { r = fn() || {}; } catch (e) { miss = cleanErr_(e).slice(0, 120); } if (!r[dayAdd_(K, 1)]) why[id] = miss; return r; };
  let have = 0; for (let i = 0; i < FC2_OPT_.histDays; i++) if (P[dayAdd_(K, -i)]) have++;
  const m1 = run('m1', function () { return fc3Model1_(P, K, info); }, have < 14 ? 'prishistoriken hämtas fortfarande' : 'väderhistorik saknas');
  const m2 = run('m2', function () { return m2Predict_(P, W, K, cur, 6); }, Object.keys(W).length < 60 ? 'historiken är inte inläst än' : 'väderprognos saknas');
  const op = st.open && now - st.open.at <= F3_OPEN_AGE_ ? st.open : null;
  const m3 = run('m3', function () { return m3Predict_(op, P, K, 6); }, !st.open ? 'öppna prognosen är inte hämtad än' : !op ? 'öppna prognosen är äldre än 48 timmar' : 'dygnet finns inte i öppna prognosen');
  const m4 = run('m4', function () { return m3Predict_(op && op.c ? { kt: op.kt, d: op.c } : null, P, K, 6); }, !st.open || op && op.c === undefined ? 'Chronos är inte hämtad än' : !op ? 'Chronos är äldre än 48 timmar' : 'Chronos saknas i dagens fil');
  // Gammalt väder (över 36 timmar): bara modell 3 och 4 räknas. Dygn som ingen av dem har får modell 1 och 2, hellre än inget.
  const oldWx = now - (st.wx.at || 0) > F3_WX_OLD_, open34 = mixPredict_([m3, m4], K, 6), t0 = dayAdd_(K, 1);
  const p = { s: mixPredict_([m1, m2, m3, m4], K, 6), m1: m1, m2: m2, m3: m3, m4: m4 }; let old = null;
  if (oldWx) {
    old = { at: st.wx.at || 0, only: open34[t0] ? 1 : 0, d: [] };
    Object.keys(p.s).forEach(function (k) { if (open34[k]) p.s[k] = open34[k]; else old.d.push(k); });
    if (old.only) ['m1', 'm2'].forEach(function (m) { if (!why[m]) why[m] = 'vädret är äldre än 36 timmar'; });
  }
  if (!p.s[dayAdd_(K, 1)]) { st.err = have < 14 ? 'Prishistoriken hämtas fortfarande' : 'Väderhistorik saknas'; st.errAt = now; }
  else { st.err = ''; }

  // Lås gissningen för det första okända dygnet när K:s pris nyss kommit: kvällen före K, eller senare om priset var sent.
  // Missas tillfället blir dygnet "saknas" – en gissning som görs senare sparas aldrig i efterhand.
  const t1 = dayAdd_(K, 1), int = function (a) { return a ? a.map(Math.round) : 0; }, came = K > today || st.K === dayAdd_(K, -1);
  let G = getBig_('f3g_SE3', {}), chQ = false; const Q = getBig_('f3q_SE3', {}), C = getBig_('f3c_SE3', { g: {}, q: {} });
  if (came && !G[t1] && p.s[t1]) {
    G = fc3LockDay_(t1, [Math.round(now / 60000), 1].concat(F3_SER_.map(function (s) { return int(p[s][t1]); })), int(m4[t1]), today);
    C.g = getBig_('f3c_SE3', C).g; C.q[K] = {}; [3, 5].forEach(function (l) { C.q[K][l] = int(m4[dayAdd_(K, l)]); });
    Q[K] = {}; [3, 5].forEach(function (l) { Q[K][l] = F3_SER_.map(function (s) { return int(p[s][dayAdd_(K, l)]); }); }); chQ = true;
  }
  if (p.s[t1]) st.K = K;
  const E = getBig_('f3e_SE3', { b: {}, s: {} });
  if (fc3Evaluate_(P, G, Q, E, C)) { putBig_('f3e_SE3', E); chQ = true; }
  if (chQ) { putBig_('f3q_SE3', Q); Object.keys(C.q).forEach(function (k) { if (!Q[k]) delete C.q[k]; }); putBig_('f3c_SE3', C); }

  // Det som sidan visar utan att läsa historiken.
  const bias = function (ev) { const ks = Object.keys(ev).sort().slice(-14).filter(function (k) { return ev[k][0] && ev[k][0][0]; }); return ks.length >= 3 ? [r1_(ks.reduce(function (s, k) { return s + ev[k][0][0][2]; }, 0) / ks.length / 10), ks.length] : null; };
  const eff = {}; if (info.fit) FC2_OPT_.vars.concat(['off']).forEach(function (v, j) { eff[v] = r1_(info.fit.b[j] / info.fit.sd[j]); });
  setJson_('f3v_SE3', { ver: APP_VERSION, at: now, K: K, p: p, why: why, old: old, miss: info.missing || [], eff: eff, n: info.n || 0, trained: K,
    open: op ? { at: op.at, m: op.m } : null, sum: { b: fc3Sum_(E.b), s: fc3Sum_(E.s) }, bias: { b: bias(E.b), s: bias(E.s) } });
}

/** Från triggern (efter styrningen av pumpen) och från sidan efter en uppdatering. */
function fc3Run_() {
  return withFcLock_(function () { fc3Update_(Date.now()); });
}
function fc3InUse_() { return houses_().some(function (h) { return fc2Uses_(houseCfg_(h.id).area); }); }

/* ---------- Laddråd per hus ---------- */

/** Timmar framåt: verkliga priser där de finns, annars den sammanvägda gissningen. [[ms, visat pris, 1 om gissat]] */
function chargeHoursList_(H, pc, v, now) {
  const cur = Math.floor(now / HOUR_) * HOUR_, out = [];
  if (pc) pc.list.forEach(function (x) { if (x[0] >= cur) out.push([x[0], shownPrice_(H, x[1]), 0]); });
  if (v && v.p && v.p.s) Object.keys(v.p.s).sort().forEach(function (k) {
    if (hasDay_(pc, k)) return;
    dayHours_(k).forEach(function (t) { if (t >= cur) out.push([t, shownPrice_(H, v.p.s[k][hourOf_(t)]), 1]); });
  });
  return out;
}

/** Laddkortet i Elpris. Styr ingenting. */
function chargeView_(H, pc, v, x, now) {
  if (!H.chgOn) return null;
  const c = chargeCfg_(H), nights = chargeNights_(chargeHoursList_(H, pc, v, now), now, c), b = chargeBest_(nights), today = dayKey_(now);
  const out = { n: c.n, need: c.need, kwh: Math.round(c.n * CHG_KWH_ * 10) / 10, from: c.from, to: c.to, wait: c.wait, tom: hasTomorrow_(pc, now),
    miss: nights.some(function (q) { return q.p === null; }), i: b ? b.i : -1, diff: b && b.diff !== null ? r1_(b.diff) : null,
    nights: nights.map(function (q, i) { return { i: i, m: localMid_(q.m), now: i === 0 && (q.m === today || (q.m === dayAdd_(today, 1) && hourOf_(now) >= c.to)), s: q.s, t: q.t, p: q.p === null ? null : r1_(q.p), g: q.g }; }) };
  if (b && b.diff !== null) {
    out.kr = Math.round(b.diff * c.n * CHG_KWH_ / 100 * 10) / 10;
    const tab = x && x.chg && x.chg[out.tom ? 'k' : 'm'], row = tab && tab[c.n] && tab[c.n][c.wait - 1] && tab[c.n][c.wait - 1][b.alt - 1];
    if (row) { const q = chargeBin_(b.diff / (H.vat ? 1.25 : 1) * 1.25); out.sure = [row[q * 2], row[q * 2 + 1], q, b.alt]; }
  }
  const log = getJson_('ch_' + H.id, null);
  if (log) out.log = [log.ok || 0, log.n || 0, log.same || 0];
  return out;
}

/** Varje kväll sparas rådet för varje hus, och tidigare råd jämförs när alla priser är kända. */
function chargeTick_(now) {
  const today = dayKey_(now), h = hourOf_(now), pc = readPrices_('SE3'), v = getJson_('f3v_SE3', null);
  let P = null;
  houses_().forEach(function (x) {
    const H = houseCfg_(x.id); if (!fc2Uses_(H.area)) return;
    const key = 'ch_' + H.id, log = getJson_(key, { p: [] }); let ch = false;
    // Facit: rätt natt = den natt som fick de billigaste timmarna när alla priser är kända.
    log.p = (log.p || []).filter(function (r) {
      if (dayDiff_(r.d, today) > 10) { ch = true; return false; }
      const end = dayAdd_(r.d, r.c.wait + 1);
      if (end > (hasTomorrow_(pc, now) ? dayAdd_(today, 1) : today)) return true;
      P = P || unpackPx_(getBig_('f3p_SE3', null));
      const hrs = []; for (let i = -1; i <= r.c.wait + 1; i++) { const k = dayAdd_(r.d, i); if (P[k]) dayHours_(k).forEach(function (t) { hrs.push([t, P[k][hourOf_(t)], 0]); }); }
      const N = chargeNights_(hrs, r.at, r.c);
      if (N.length <= r.c.wait || N.some(function (q) { return q.p === null; })) return dayDiff_(r.d, today) < 8;
      let best = 0; N.forEach(function (q, i) { if (q.p < N[best].p) best = i; });
      if (r.i < 0) log.same = (log.same || 0) + 1; else { log.n = (log.n || 0) + 1; if (best === r.i) log.ok = (log.ok || 0) + 1; }
      ch = true; return false;
    });
    const at = H.chgFrom >= 12 ? Math.min(20, H.chgFrom) : 20;
    if (H.chgOn && h >= at && log.d !== today && hasTomorrow_(pc, now) && v && v.K > today) {
      const c = chargeCfg_(H), N = chargeNights_(chargeHoursList_(H, pc, v, now), now, c), b = chargeBest_(N);
      if (b && b.diff !== null) { log.p.push({ d: today, at: now, c: { from: c.from, to: c.to, n: c.n, wait: c.wait }, i: b.diff < CHG_MIN_ ? -1 : b.i }); log.d = today; ch = true; }
    }
    if (ch) setJson_(key, log);
  });
}

const CHG_NUM_ = { chgNeed: [1, 100, 1], chgRate: [0.5, 50, 10], chgWait: [1, 3, 1], chgFrom: [0, 23, 1], chgTo: [0, 23, 1] };
/** Inställningar för laddrådet. Rör aldrig pumpen. */
function saveCharge_(H, p, user) {
  const c = {};
  Object.keys(CHG_NUM_).forEach(function (k) { if (p[k] !== undefined) c[k] = num_(p[k], CHG_NUM_[k][0], CHG_NUM_[k][1], HOUSE_DEFAULTS_[k], CHG_NUM_[k][2]); });
  if (p.chgOn !== undefined) c.chgOn = !!p.chgOn;
  const f = c.chgFrom !== undefined ? c.chgFrom : H.chgFrom, t = c.chgTo !== undefined ? c.chgTo : H.chgTo;
  if (f === t) throw new Error('Natten måste börja och sluta vid olika klockslag');
  return withLock_(function () { updateHouse_(H.id, c); log_('Laddråd: inställningar sparade', user.n); return true; });
}

/* ---------- Det som Elpris-fliken visar ---------- */

/** Startläget: kända priser, gissningar framåt för alla fem, råd, uppföljning och laddkortet – i husets visade pris. */
function fc3View_(H, pc, now) {
  const st = getJson_('f3_SE3', {}), v = getJson_('f3v_SE3', null); let x = null; try { x = getBig_('f3x_SE3', null); } catch (e) { /* band och säkerhet visas inte */ }
  const today = dayKey_(now), k = H.vat ? 1.25 : 1, sh = function (o) { return r1_(shownPrice_(H, o)); };
  // pts och note läses bara av en äldre sida som ännu inte laddats om.
  const out = { v3: true, pts: [], note: 'Ladda om sidan för att se de nya graferna.', today: today, vk: k, mk: Number(H.markup) || 0, known: {}, p: {}, ver: v ? v.ver : '', busy: !v || v.ver !== APP_VERSION, at: v ? v.at : 0,
    err: st.err || '', fileErr: st.fileErr || '', band: x ? x.band : null, scale: M2_OPT_.scale };
  for (let i = 0; i <= 1; i++) { const d = dayAdd_(today, i); if (hasDay_(pc, d)) out.known[d] = to24_(pc.list.filter(function (q) { return dayKey_(q[0]) === d; })).map(sh); }
  out.chg = chargeView_(H, pc, v, x, now);
  if (!v) return out;
  out.K = v.K; out.why = v.why; out.open = v.open; out.eff = v.eff; out.n = v.n;
  const days = []; for (let i = 0; i < FC_DAYS_; i++) { const d = dayAdd_(today, i); if (!out.known[d]) days.push(d); }
  F3_ALL_.forEach(function (s) { out.p[s] = {}; days.forEach(function (d) { if (v.p[s] && v.p[s][d]) out.p[s][d] = v.p[s][d].map(sh); }); });
  // Råden bygger på den sammanvägda.
  const byDay = {}, w = st.wx || {}; const old = v.old || null; let noWx = !w.at && !(old && old.only);
  Object.keys(out.known).forEach(function (d) { byDay[d] = { h: out.known[d], g: false, lead: 0 }; });
  days.forEach(function (d) { if (out.p.s[d]) { byDay[d] = { h: out.p.s[d], g: true, lead: Math.min(6, Math.max(1, dayDiff_(v.K, d))) }; if (v.miss.indexOf(d) >= 0 && !(old && old.d.indexOf(d) < 0)) noWx = true; } });
  const dayErr = x ? x.dayErr : [], hourAbs = x ? x.hourAbs : [];
  const cand = Object.keys(byDay).filter(function (d) { return d > today; })
    .map(function (d) { return { d: d, m: mean24_(byDay[d].h), e: byDay[d].g ? (dayErr[byDay[d].lead] || 0) * k : 0 }; }).sort(function (a, b) { return a.m - b.m; });
  if (cand.length && !noWx) {
    const a = cand[0], b = cand[1];
    out.cheapDay = { ms: localMid_(a.d), avg: r1_(a.m), sure: !b || b.m - a.m >= Math.max(a.e, b.e), alt: b ? localMid_(b.d) : 0, g: byDay[a.d].g, altAvg: b ? r1_(b.m) : 0, altG: !!b && byDay[b.d].g };
  }
  const hNow = hourOf_(now);
  out.cheapHours = Object.keys(byDay).sort().map(function (d) {
    const rows = byDay[d].h.map(function (p, h) { return [h, p]; }).filter(function (q) { return d > today || q[0] >= hNow; });
    if (rows.length < 4) return null;
    const so = rows.slice().sort(function (a, b) { return a[1] - b[1] || a[0] - b[0]; }), avg = function (a) { return a.reduce(function (s, q) { return s + q[1]; }, 0) / a.length; };
    const four = so.slice(0, 4), rest = so.slice(4), m4 = avg(four);
    return { ms: localMid_(d), h: four.map(function (q) { return q[0]; }).sort(function (a, b) { return a - b; }), avg: r1_(m4), g: byDay[d].g,
      sure: !byDay[d].g || (rest.length ? avg(rest) : m4) - m4 >= (hourAbs[byDay[d].lead] || 0) * k };
  }).filter(Boolean);
  const scale = function (s) { return s ? { p: s.p, t: s.t.map(function (T) { return T.map(function (L) { return L.map(function (r) { return r ? [r1_(r[0] * k), r1_(r[1] * k), r1_(r[2] * k), r[3], r[4]] : 0; }); }); }) } : null; };
  out.sum = { b: scale(v.sum.b), s: scale(v.sum.s) };
  out.bias = { b: v.bias.b ? [r1_(v.bias.b[0] * k), v.bias.b[1]] : null, s: v.bias.s ? [r1_(v.bias.s[0] * k), v.bias.s[1]] : null };
  const next = ' Nytt försök ' + (w.next > now ? 'kl. ' + fmtWhen_(w.next) : 'inom 5 minuter') + '.';
  if (w.at && now - w.at <= WX_WARN_) out.wxAt = fmtWhen_(w.at);   // färskt nog: ingen varning
  else if (old) {
    const from = w.at ? 'Vädret är från ' + fmtWhen_(w.at) + (w.err ? ' (' + w.err + ')' : '') + '. ' : 'Väderprognos saknas' + (w.err ? ' (' + w.err + ')' : '') + '. ';
    out.old = old.only ? 1 : 2;
    out.wxNote = old.only ? from + 'Sammanvägd räknar bara med ' + (v.why.m3 ? 'modell 4' : v.why.m4 ? 'modell 3' : 'modell 3 och 4') + ' tills nytt väder kommer' + (old.d.length ? ', men de sista dygnen kommer från modell 1 och 2 med gammalt väder' : '') + '.' + next
      : 'Varning: gissningen är osäker. ' + from + 'Modell 3 och 4 saknas också, så modell 1 och 2 används ' + (w.at ? 'med det gamla vädret.' : 'utan väder.') + next;
  } else if (noWx || v.why.m2 === 'väderprognos saknas') out.wxNote = 'Väderprognos saknas' + (w.at ? ' för en del av dygnen' : ' – gissningen är bara ett snitt av tidigare dygn') + (w.err ? ' (' + w.err + ')' : '') + '.' + next;
  else out.wxNote = (w.err ? w.err + ' – väder' : 'Väder') + ' från ' + fmtWhen_(w.at) + ' används.' + next;
  if (st.ot && st.ot.err && (v.why.m3 || v.why.m4)) out.openErr = st.ot.err;
  return out;
}

/** Historiken för graferna: hämtas först när någon bläddrar bakåt. Verkligt pris och låsta gissningar per dygn. */
function fc3History_(H, now) {
  const P = unpackPx_(getBig_('f3p_SE3', null)), G = getBig_('f3g_SE3', {}), C = getBig_('f3c_SE3', { g: {} }), today = dayKey_(now), out = { days: {} };
  const sh = function (o) { return Math.round(shownPrice_(H, o)); };
  for (let i = -1; i <= F3_LOCK_DAYS_; i++) {
    const d = dayAdd_(today, -i), g = G[d]; if (!P[d]) continue;
    out.days[d] = { a: P[d].map(sh) };
    if (g) out.days[d].g = [g[0], g[1]].concat(g.slice(2, 6).concat([C.g[d] || 0]).map(function (a) { return a ? a.map(sh) : 0; }));
  }
  return out;
}

/** Det som Elpris-fliken visar: 7 dygn verkligt + gissat pris, osäkerhet och fel – i husets visade pris. */
function forecastView_(H, pc, now) {
  if (fc2Uses_(H.area)) return fc3View_(H, pc, now);
  const fc = getJson_('fc_' + H.area, null);
  const today = dayKey_(now);
  const k = H.vat ? 1.25 : 1;
  const show = function (o) { return Math.round(shownPrice_(H, o) * 10) / 10; };
  const pts = [];
  let knownEnd = 0;
  for (let i = 0; i < FC_DAYS_; i++) {
    const d = dayAdd_(today, i);
    if (hasDay_(pc, d)) {
      pc.list.forEach(function (x) { if (dayKey_(x[0]) === d) { pts.push([x[0], show(x[1]), 0, 0]); knownEnd = Math.max(knownEnd, x[0] + HOUR_); } });
    } else if (fc && fc.p && fc.p[d]) {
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

/*BOX<*/
/* ============================================================
 *  Svarta lådan (2.9.0) – iakttar och räknar. Styr ALDRIG pumpen.
 * ============================================================
 * Räknedelen: rena funktioner utan lagring och nätanrop.
 *
 * Husmodell med två delar, luft (Ta) och stomme (Tm):
 *   Ca·dTa/dt = Ham·(Tm − Ta) + UA·(Ute − Ta) + Qi + As·sol + Q      Cm·dTm/dt = Ham·(Ta − Tm)
 *   Q = kp·(inställd + b − Ta), mellan 0 och pumpens fulla effekt. Pumpen följer en ny inställning efter tr timmar.
 * Enheter: kW, kWh/grad, timmar, sol i kW/m². */
const BX_KEYS_ = ['ua', 'ca', 'cm', 'ham', 'as', 'kp', 'qi', 'b', 'qe', 'tr'];
// Ett typiskt hus och hur långt därifrån det är rimligt att hamna (de sex första i procent, qi i kW och b i grader).
const BX_TYP_ = { ua: 0.12, ca: 1.1, cm: 5, ham: 0.65, as: 1, kp: 1.5, qi: 0.35, b: 0.3, qe: 0.1, tr: 0.15 };
const BX_SD_ = { ua: 0.4, ca: 0.15, cm: 0.5, ham: 0.2, as: 0.7, kp: 0.5, qi: 0.12, b: 0.5, qe: 0.15, tr: 0.1 };
const BX_LIM_ = { ua: [0.03, 0.5], ca: [0.3, 5], cm: [1, 30], ham: [0.1, 3], as: [0.05, 8], kp: [0.2, 8], qi: [0, 1.2], b: [-3, 3], qe: [-0.3, 1], tr: [0, 0.8] };
const BX_SUB_ = 12;              // steg per timme i modellen
const BX_LEVELS_ = 6;            // läge 0–5
const BX_RATE_ = 0.5;            // inställd temperatur höjs högst så här mycket per timme

/** Pumpar: full värmeeffekt [ute, kW] och el vid full effekt. COP vid samma andel av full effekt är lika för båda (antaget för Gree).
 * Punkterna är databladets för FH35. Vid −15 och −25 finns bara full effekt: delvärdena följer då samma kurvform (antaget).
 * Uppmätt förbrukning kan ersätta databladet: lägg en egen lista med samma form i cfg.curve. */
const BX_COP_ = [   // [ute, COP vid 30 % (antaget 15 % bättre än mellanpunkten), andel mellanpunkt, COP där, COP vid full effekt]
  [-25, 2.76, 0.575, 2.4, 1.706], [-15, 3.45, 0.575, 3.0, 2.162], [-8, 3.674, 0.575, 3.194, 2.105], [8, 4.842, 0.65, 4.211, 2.674]];
const BX_PUMPS_ = {
  fh35: { name: 'Mitsubishi FH35', full: [[-25, 2.9], [-15, 4.0], [-8, 4.0], [8, 6.15]] },
  gree35: { name: 'Gree Amber 35', full: [[-25, 3.9], [-18, 4.2], [7, 7.2]] }
};
function bxLerp_(tab, x, c) {
  if (x <= tab[0][0]) return tab[0][c];
  for (let i = 1; i < tab.length; i++) if (x <= tab[i][0]) { const a = tab[i - 1], b = tab[i]; return a[c] + (b[c] - a[c]) * (x - a[0]) / (b[0] - a[0]); }
  return tab[tab.length - 1][c];
}
/** Elkurvan vid en utetemperatur: [[värme kW, el kW] ×3], räta linjer emellan. */
function bxCurve_(pump, to) {
  const P = BX_PUMPS_[pump] || BX_PUMPS_.fh35, full = bxLerp_(P.full, to, 1), C = P.curve || BX_COP_, fm = bxLerp_(C, to, 2);
  return [[0.3 * full, 0.3 * full / bxLerp_(C, to, 1)], [fm * full, fm * full / bxLerp_(C, to, 3)], [full, full / bxLerp_(C, to, 4)]];
}
function bxEl_(cv, q) {
  let a = [0, 0];
  for (let i = 0; i < 3; i++) { const b = cv[i]; if (q <= b[0] || i === 2) return a[1] + (b[1] - a[1]) * (q - a[0]) / (b[0] - a[0]); a = b; }
  return 0;
}

/** En timme. x = [Ta, Tm], u = { to, so (kW/m²), set, on (andel), qm (full effekt), ev (1 = kväll 16–22, då qe läggs till), ps (inställd timmen före), x (extra värme kW) }. Returnerar [Ta, Tm, medel Ta, medel Q, el].
 * Elen (när u.cv, elkurvan, är med) räknas i varje steg: korta stunder på full effekt drar mer än timmens medeleffekt visar. */
function bxStep_(p, x, u) {
  const dt = 1 / BX_SUB_, ga = dt / p.ca, gm = dt / p.cm, on = u.on === undefined ? 1 : u.on, k = p.kp * on, qm = u.qm * on;
  let a = x[0], m = x[1], sa = 0, sq = 0, se = 0;
  const f = p.ua * u.to + p.qi + (u.ev ? p.qe || 0 : 0) + p.as * u.so + (u.x || 0), gg = p.ham + p.ua, sb = u.set + p.b, sl = (p.tr || 0) * BX_SUB_, sd = u.ps === undefined || u.ps === null ? 0 : u.ps - u.set;
  for (let i = 0; i < BX_SUB_; i++) {
    // Stommen löses ut först (implicit), sedan luften med pumpen inräknad.
    const mk = 1 / (1 + gm * p.ham), mh = gm * p.ham * mk, d = 1 + ga * (gg - p.ham * mh), r = a + ga * (f + p.ham * m * mk);
    let q = 0, n = r / d;
    const s = sd && sl > i ? sb + sd * Math.min(1, sl - i) : sb;
    if (k > 0 && s > n) { n = (r + ga * k * s) / (d + ga * k); q = k * (s - n); if (q > qm) { q = qm; n = (r + ga * qm) / d; } }
    m = m * mk + mh * n; a = n; sa += n; sq += q; if (u.cv) se += bxEl_(u.cv, q);
  }
  return [a, m, sa / BX_SUB_, sq / BX_SUB_, se / BX_SUB_];
}

/** Luft och stomme i jämvikt vid en temperatur (startläge). Stommen är något svalare än luften bara under förlopp. */
function bxStart_(t) { return [t, t]; }

/** Följer mätningarna med ett Kalmanfilter. rows: [{ t (medel inne eller null), to, so, set, on, qm, skip }].
 * Returnerar { ll, n, xs: tillstånd efter varje timme, ks: tillägg [luft, stomme] som gjorde att modellen följde huset, e, s, q }. */
const BX_QA_ = 0.02, BX_QM_ = 0.0004, BX_R_ = 0.006;   // brus per timme: luft, stomme, mätning (grader²)
function bxFilter_(p, rows, x0, opt) {
  opt = opt || {}; if (rows.tank) return bxFilterE_(p, rows, x0, opt);
  const out = { ll: 0, n: 0, xs: [], ks: [], e: [], s: [], q: [], y: [], el: [] };
  let x = null, P = [0.25, 0, 1.5];
  if (x0) { x = x0.slice(0, 2); if (x0[2]) P = x0[2].slice(); }
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!x) { const f = rows.slice(i).filter(function (z) { return z.t !== null; })[0]; if (!f) break; x = bxStart_(f.t); }
    const y = bxStep_(p, x, r), h = 0.2, ya = bxStep_(p, [x[0] + h, x[1]], r), ym = bxStep_(p, [x[0], x[1] + h], r);
    const F00 = (ya[0] - y[0]) / h, F10 = (ya[1] - y[1]) / h, H0 = (ya[2] - y[2]) / h, F01 = (ym[0] - y[0]) / h, F11 = (ym[1] - y[1]) / h, H1 = (ym[2] - y[2]) / h;
    const big = r.skip ? 25 : 1, qa = BX_QA_ * big, qm = BX_QM_ * big;   // timmar som pumpen inte kan förklara: följ mätningen, lär inget
    const a = P[0], b = P[1], c = P[2];
    let p00 = F00 * F00 * a + 2 * F00 * F01 * b + F01 * F01 * c + qa, p01 = F00 * F10 * a + (F00 * F11 + F01 * F10) * b + F01 * F11 * c, p11 = F10 * F10 * a + 2 * F10 * F11 * b + F11 * F11 * c + qm;
    let e = null, S = 0, k0 = 0, k1 = 0;
    if (r.t !== null) {
      S = H0 * H0 * a + 2 * H0 * H1 * b + H1 * H1 * c + qa / 3 + BX_R_;
      const c0 = F00 * (a * H0 + b * H1) + F01 * (b * H0 + c * H1) + qa / 2, c1 = F10 * (a * H0 + b * H1) + F11 * (b * H0 + c * H1);
      e = r.t - y[2]; k0 = c0 / S * e; k1 = c1 / S * e;
      p00 -= c0 * c0 / S; p01 -= c0 * c1 / S; p11 -= c1 * c1 / S;
      if (!r.skip && i >= (opt.warm || 0)) { out.ll += Math.min(9, e * e / S) + Math.log(S); out.n++; }
    }
    P = [p00, p01, p11]; x = [y[0] + k0, y[1] + k1];
    out.xs.push(x.concat([P])); out.ks.push([k0, k1]); out.e.push(e); out.s.push(S); out.q.push(y[3]); out.y.push(y[2]); out.el.push(y[4]);
  }
  return out;
}

/** Samma filter för hus med ackumulatortank: den extra värmen (kW) är ett tredje, okänt tillstånd som ändras långsamt.
 * rows[i].low = timme som ser ut att vara utan extra värme: då antas den vara nära noll, och det är där värmebehovet lärs.
 * x: den extra värme som räknades med under timmen, xe: uppskattningen efter timmens mätning, z: extra fel för low-timmarna. */
const BX_FE_ = 0.98, BX_QE_ = 0.04, BX_LOWR_ = 0.04;   // avklingning per timme, brus per timme (kW²), osäkerhet för low (kW²)
function bxFilterE_(p, rows, x0, opt) {
  const out = { ll: 0, n: 0, xs: [], ks: [], e: [], s: [], q: [], y: [], el: [], x: [], xe: [], z: [] };
  // Bruset följer husets storlek (ca). Annars skulle ett för litet hus alltid se ut att passa bäst, eftersom samma extra värme märks mer där.
  const sc = Math.pow(p.ca / BX_TYP_.ca, 2), qe = BX_QE_ * sc, lr = BX_LOWR_ * sc; let x = null, E = 0, P = [[0.25, 0, 0], [0, 1.5, 0], [0, 0, sc]];
  if (x0) { x = x0.slice(0, 2); const c = x0[2]; if (c && c.length === 6) { P = [[c[0], c[1], c[3]], [c[1], c[2], c[4]], [c[3], c[4], c[5]]]; E = x0[3] || 0; } }
  const upd = function (H, R, e, warm) {   // en mätning: H·tillstånd
    const PH = P.map(function (r) { return r[0] * H[0] + r[1] * H[1] + r[2] * H[2]; }), S = H[0] * PH[0] + H[1] * PH[1] + H[2] * PH[2] + R, K = PH.map(function (v) { return v / S; });
    P = P.map(function (r, i) { return r.map(function (v, j) { return v - K[i] * PH[j]; }); }); return { S: S, k: K.map(function (v) { return v * e; }) };
  };
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!x) { const f = rows.slice(i).filter(function (z) { return z.t !== null; })[0]; if (!f) break; x = bxStart_(f.t); }
    let zl = 0; if (r.low) { const m = upd([0, 0, 1], lr, -E); zl = -E / Math.sqrt(m.S); x = [x[0] + m.k[0], x[1] + m.k[1]]; E += m.k[2]; }
    const u = Object.assign({}, r, { x: E }), y = bxStep_(p, x, u), h = 0.2, ya = bxStep_(p, [x[0] + h, x[1]], u), ym = bxStep_(p, [x[0], x[1] + h], u), ye = bxStep_(p, x, Object.assign({}, u, { x: E + h }));
    const D = function (k) { return [(ya[k] - y[k]) / h, (ym[k] - y[k]) / h, (ye[k] - y[k]) / h]; }, F = [D(0), D(1), [0, 0, BX_FE_]], H = D(2);
    const big = r.skip ? 25 : 1, qa = BX_QA_ * big, Q = [qa, BX_QM_ * big, qe];
    const mul = function (A, B) { return A.map(function (q) { return [0, 1, 2].map(function (j) { return q[0] * B[0][j] + q[1] * B[1][j] + q[2] * B[2][j]; }); }); }, tr = function (A) { return [0, 1, 2].map(function (i) { return A.map(function (q) { return q[i]; }); }); };
    const FP = mul(F, P), P1 = mul(FP, tr(F)); [0, 1, 2].forEach(function (j) { P1[j][j] += Q[j]; });
    let e = null, S = 0, k = [0, 0, 0];
    if (r.t !== null) {
      const PH = P.map(function (q) { return q[0] * H[0] + q[1] * H[1] + q[2] * H[2]; }); S = H[0] * PH[0] + H[1] * PH[1] + H[2] * PH[2] + qa / 3 + BX_R_;
      const c = F.map(function (q, j) { return q[0] * PH[0] + q[1] * PH[1] + q[2] * PH[2] + (j === 0 ? qa / 2 : 0); });
      e = r.t - y[2]; k = c.map(function (v) { return v / S * e; }); [0, 1, 2].forEach(function (a) { [0, 1, 2].forEach(function (b) { P1[a][b] -= c[a] * c[b] / S; }); });
      if (!r.skip && i >= (opt.warm || 0)) { out.ll += Math.min(9, e * e / S) + Math.log(S); out.n++; }
    }
    out.x.push(E); P = P1; x = [y[0] + k[0], y[1] + k[1]]; E = Math.max(-2, Math.min(8, BX_FE_ * E + k[2]));
    out.xs.push([x[0], x[1], [P[0][0], P[0][1], P[1][1], P[0][2], P[1][2], P[2][2]], E]); out.ks.push([k[0], k[1]]); out.e.push(e); out.s.push(S); out.q.push(y[3]); out.y.push(y[2]); out.el.push(y[4]); out.xe.push(E); out.z.push(zl);
  }
  return out;
}

/** Letar upp timmarna utan extra värme: den nedre kanten av uppskattningen, som får luta med utetemperaturen eftersom värmebehovet inte är känt än.
 * Sätter rows[i].low. Returnerar { days: dygn med minst 8 sådana timmar, gap: hur mycket lägre de ligger än ett vanligt dygn (kW) }. */
function bxLow_(p, rows, base) {
  rows.forEach(function (r) { delete r.low; }); const f = bxFilterE_(p, rows, null, {}), B = [], n = 6;
  for (let i = 24; i + n <= rows.length; i += n) {
    let s = 0, d = 0, ok = 0; for (let j = i; j < i + n; j++) { const v = f.xe[Math.min(rows.length - 1, j + 1)]; if (rows[j].fix || rows[j].skip === 'cold' || v === undefined) continue; s += v; d += base - rows[j].to; ok++; }
    if (ok === n) B.push([i, s / n, d / n]);
  }
  if (B.length < 24) return { days: 0, gap: 0 };
  const md = B.reduce(function (s, b) { return s + b[2]; }, 0) / B.length, at = function (a, q) { a = a.slice().sort(function (x, y) { return x - y; }); return a[Math.floor(q * (a.length - 1))]; }; let best = null;
  for (let sl = -0.08; sl <= 0.0801; sl += 0.005) {
    const v = B.map(function (b) { return b[1] - sl * (b[2] - md); }), c = at(v, 0.12), l = v.reduce(function (s, x) { return s + (x > c ? 0.12 * (x - c) : 0.88 * (c - x)); }, 0) / v.length + 6 * sl * sl;
    if (!best || l < best[0]) best = [l, sl, c, at(v, 0.6)];
  }
  const day = {}; B.forEach(function (b) { if (b[1] - best[1] * (b[2] - md) < best[2] + 0.25) for (let j = b[0]; j < b[0] + n; j++) { rows[j].low = 1; const k = Math.floor(rows[j].h / 24); day[k] = (day[k] || 0) + 1; } });
  return { days: Object.keys(day).filter(function (k) { return day[k] >= 6; }).length, gap: best[3] - best[2], n: B.length };
}

function bxVec_(p) { return BX_KEYS_.map(function (k, i) { return i < 6 ? Math.log(p[k] / BX_TYP_[k]) / BX_SD_[k] : (p[k] - BX_TYP_[k]) / BX_SD_[k]; }); }
function bxPar_(v) {
  const p = {};
  BX_KEYS_.forEach(function (k, i) { const y = i < 6 ? BX_TYP_[k] * Math.exp(v[i] * BX_SD_[k]) : BX_TYP_[k] + v[i] * BX_SD_[k]; p[k] = Math.min(BX_LIM_[k][1], Math.max(BX_LIM_[k][0], y)); });
  return p;
}

/** Vilka timmar hoppas över, och varför. Ändrar rows[i].skip. Rimliga avvikelser är kvar. */
const BX_WHY_ = { off: 'Pumpen var av', away: 'Borta eller Av', gone: 'Mätning saknas (Sensibo offline)', wx: 'Väder saknas', man: 'Manuellt läge', wait: 'Första 12 timmarna efter manuellt läge', sun: 'Soldata saknas', hot: 'Varmare än pumpen kan förklara (eldning, många hemma)', cold: 'Kallare än pumpen kan förklara (vädring)' };
function bxSkip_(p, rows, x0) {
  rows.forEach(function (r) { r.skip = r.fix || ''; });
  // Passar modellen inte alls ännu ska det inte räknas som eldning eller vädring: gränsen följer det vanliga felet.
  const ab = bxFilter_(p, rows, x0).e.filter(function (e, i) { return e !== null && !rows[i].skip; }).map(Math.abs).sort(function (a, b) { return a - b; }), med = ab.length ? ab[ab.length >> 1] : 0;
  for (let it = 0; it < 3; it++) {
    const f = bxFilter_(p, rows, x0); let ch = 0;
    f.e.forEach(function (e, i) {
      if (e === null || rows[i].skip) return;
      const lim = Math.max(0.45, 5 * med);
      if (Math.abs(e) > lim) {
        const why = e > 0 ? 'hot' : 'cold'; if (rows.tank && e > 0) return; ch++;   // med tank är extra värme inget att hoppa över
        // Felet pågår oftast några timmar: även timmen före och efter om de drar åt samma håll.
        [-1, 0, 1, 2].forEach(function (d) { const r = rows[i + d], g = f.e[i + d]; if (r && !r.skip && (d === 0 || (g !== null && g !== undefined && g * e > 0 && Math.abs(g) > 0.15))) r.skip = why; });
      }
    });
    if (!ch) break;
  }
  return rows;
}

/** Lär sig husets värden: minsta fel på mätningarna, med ett typiskt hus som utgångspunkt. Gauss-Newton på sannolikheten. */
function bxLearn_(rows, p0, maxMs, hold) {   // hold: värden som ska stå kvar på startvärdet
  const t0 = Date.now(), K = BX_KEYS_.length, fast = BX_KEYS_.map(function (k) { return !!hold && hold.indexOf(k) >= 0; }), W = 0.35;   // W: timmarna hänger ihop, så de väger mindre än om de vore oberoende
  let v = bxVec_(p0 || BX_TYP_).map(function (y, i) { return fast[i] ? 0 : y; }), lam = 0.1;
  const res = function (w) {   // standardiserade fel, följt av avståndet till det typiska huset
    const f = bxFilter_(bxPar_(w), rows, null, { warm: 6 }), r = [];
    for (let i = 6; i < rows.length; i++) { const e = f.e[i]; if (e === null || e === undefined || rows[i].skip) { r.push(0); continue; } const z = e / Math.sqrt(f.s[i]); r.push(Math.sqrt(W) * (Math.abs(z) < 2 ? z : (z < 0 ? -1 : 1) * Math.sqrt(4 * Math.abs(z) - 4))); }
    if (rows.tank) rows.forEach(function (q, i) { if (q.low) { const z = f.z[i] || 0; r.push(0.6 * (Math.abs(z) < 2 ? z : (z < 0 ? -1 : 1) * Math.sqrt(4 * Math.abs(z) - 4))); } });
    return r.concat(w);
  };
  const ss = function (r) { let s = 0; for (let i = 0; i < r.length; i++) s += r[i] * r[i]; return s; };
  for (let round = 0; round < 3; round++) {
    if (round) bxSkip_(bxPar_(v), rows); else rows.forEach(function (r) { r.skip = r.fix || ''; });
    let r = res(v), c = ss(r);
    for (let it = 0; it < 12; it++) {
      if (maxMs && Date.now() - t0 > maxMs) return bxPar_(v);
      const J = []; for (let k = 0; k < K; k++) { if (fast[k]) { J.push(r.map(function () { return 0; })); continue; } const w = v.slice(); w[k] += 0.05; const q = res(w); J.push(q.map(function (y, i) { return (y - r[i]) / 0.05; })); }
      const G = J.map(function (a) { return J.map(function (b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; }); }), g = J.map(function (a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * r[i]; return s; });
      let ok = false, gain = 0;
      for (let t = 0; t < 6 && !ok; t++) {
        const A = G.map(function (row, i) { return row.map(function (y, j) { return i === j ? y * (1 + lam) + (fast[i] ? 1 : 0) : y; }); }), d = bxSolve_(A, g.map(function (y) { return -y; }));
        const w = v.map(function (y, i) { return Math.max(-4, Math.min(4, y + Math.max(-1, Math.min(1, d[i])))); }), q = res(w), cn = ss(q);
        if (cn < c) { gain = c - cn; v = w; r = q; c = cn; ok = true; lam = Math.max(1e-4, lam / 5); } else lam = Math.min(1e4, lam * 4);
      }
      if (!ok || gain < 0.02) break;
    }
  }
  return bxPar_(v);
}
function bxSolve_(A, b) {
  const n = b.length, M = A.map(function (r, i) { return r.concat([b[i]]); });
  for (let c = 0; c < n; c++) {
    let p = c; for (let i = c + 1; i < n; i++) if (Math.abs(M[i][c]) > Math.abs(M[p][c])) p = i;
    const t = M[c]; M[c] = M[p]; M[p] = t; const d = M[c][c] || 1e-12;
    for (let i = 0; i < n; i++) if (i !== c) { const f = M[i][c] / d; if (f) for (let j = c; j <= n; j++) M[i][j] -= f * M[c][j]; }
  }
  return M.map(function (r, i) { return r[n] / (r[i] || 1e-12); });
}

/** Fel när modellen gissar 12 timmar fram från rad from till slutet: [summa fel², antal]. Fönster med överhoppade timmar räknas inte. */
function bxErr12_(p, rows, from) {
  const f = bxFilter_(p, rows); let s = 0, n = 0;
  for (let i = Math.max(12, from); i < rows.length; i += 1) {
    const a = i - 12; if (rows[i].t === null || !f.xs[a]) continue;
    let ok = true, x = f.xs[a], y = null; for (let j = a + 1; j <= i && ok; j++) { if (rows[j].skip || rows[j].t === null) ok = false; else { y = bxStep_(p, x, rows.tank ? Object.assign({}, rows[j], { x: f.xe[a] * Math.pow(BX_FE_, j - a - 1) }) : rows[j]); x = y; } }
    if (ok) { s += (y[2] - rows[i].t) * (y[2] - rows[i].t); n++; }
  }
  return [s, n];
}

/* ---------- Billigaste planen: ett linjärt program ---------- */

/** min c·x, A·x ≤ b, 0 ≤ x ≤ u. Rader med b < 0 måste ha en egen straffvariabel pen[i] (koefficient −1). Simplex med övre gränser. */
function bxLp_(c, A, b, u, pen) {
  const m = A.length, n = c.length, T = [], B = [], N = n + m, ub = u.slice(), flip = [], z = [];
  for (let i = 0; i < m; i++) { const r = new Float64Array(N + 1); for (let j = 0; j < n; j++) r[j] = A[i][j]; r[n + i] = 1; r[N] = b[i]; T.push(r); ub.push(Infinity); B.push(n + i); }
  for (let j = 0; j < N; j++) { flip.push(false); z.push(j < n ? c[j] : 0); } z.push(0);
  const zr = Float64Array.from(z);
  const pivot = function (r, j) {
    const R = T[r], p = R[j]; for (let k = 0; k <= N; k++) R[k] /= p;
    for (let i = 0; i < m; i++) if (i !== r) { const q = T[i], f = q[j]; if (f > 1e-12 || f < -1e-12) { for (let k = 0; k <= N; k++) q[k] -= f * R[k]; q[j] = 0; } }
    const f = zr[j]; if (f) { for (let k = 0; k <= N; k++) zr[k] -= f * R[k]; zr[j] = 0; } B[r] = j;
  };
  for (let i = 0; i < m; i++) if (b[i] < 0) pivot(i, pen[i]);
  let it = 0;
  for (; it < 4000; it++) {
    let j = -1, best = -1e-7; const bland = it > 2000;
    for (let k = 0; k < N; k++) if (zr[k] < best) { j = k; if (bland) break; best = zr[k]; }
    if (j < 0) break;
    let t = ub[j], r = -1, up = false;
    for (let i = 0; i < m; i++) { const a = T[i][j]; if (a > 1e-9) { const q = Math.max(0, T[i][N]) / a; if (q < t - 1e-12) { t = q; r = i; up = false; } } else if (a < -1e-9 && ub[B[i]] < Infinity) { const q = Math.max(0, ub[B[i]] - T[i][N]) / -a; if (q < t - 1e-12) { t = q; r = i; up = true; } } }
    if (t === Infinity) return null;
    if (r < 0) {   // variabeln går till sin övre gräns: byt till u − x
      for (let i = 0; i < m; i++) { T[i][N] -= T[i][j] * ub[j]; T[i][j] = -T[i][j]; } zr[N] -= zr[j] * ub[j]; zr[j] = -zr[j]; flip[j] = !flip[j]; continue;
    }
    if (up) { const w = B[r], R = T[r]; for (let k = 0; k <= N; k++) R[k] = -R[k]; R[N] += ub[w]; R[w] = 1; flip[w] = !flip[w]; }
    pivot(r, j);
  }
  const x = new Array(N).fill(0); for (let i = 0; i < m; i++) x[B[i]] = T[i][N];
  for (let j = 0; j < N; j++) if (flip[j]) x[j] = ub[j] - x[j];
  return { x: x.slice(0, n), it: it };
}

/** Billigaste sättet att värma. o: { x: [Ta, Tm], s0: inställd nu, hrs: [{ to, so, pr (kr/kWh), lo, hi, own }], base, debt (gradtimmar), first (timmar tills nästa plan), pump }.
 * Returnerar { set: [inställd per timme], t: [väntad innetemp], q: [värme kW], kr } */
function bxPlan_(p, o) {
  const N = o.hrs.length, P0 = Object.assign({}, p, { kp: 0 });
  // Fri rörelse (utan pump) och svaret på 1 kW i en timme.
  const c = [], G = [], E = []; let x = o.x.slice(0, 2);
  o.hrs.forEach(function (h) { const y = bxStep_(P0, x, { to: h.to, so: h.so, ev: h.ev, x: h.x, set: 0, on: 0, qm: 0 }); c.push(y[2]); x = y; });
  const zero = Object.assign({}, P0, { qi: 0, qe: 0 }); let y = bxStep_(Object.assign({}, zero, { qi: 1 }), [0, 0], { to: 0, so: 0, set: 0, on: 0, qm: 0 });
  for (let k = 0; k < N; k++) { G.push(y[2]); E.push([y[0], y[1]]); y = bxStep_(zero, y, { to: 0, so: 0, set: 0, on: 0, qm: 0 }); }
  const cv = o.hrs.map(function (h) { return bxCurve_(o.pump, h.to); }), pr = o.hrs.map(function (h) { return Math.max(0.01, h.pr); });
  // Värdet av värme som är kvar när planen slutar: vad det kostar att värma samma mängd ett vanligt dygn, minus det som läcker ut.
  const last = o.hrs.slice(-24), mp = last.reduce(function (s, h) { return s + Math.max(0.01, h.pr); }, 0) / last.length, mt = last.reduce(function (s, h) { return s + h.to; }, 0) / last.length;
  const need = Math.max(0.3, p.ua * (o.base - mt) - p.qi), cm = bxCurve_(o.pump, mt), v = mp * (bxEl_(cm, Math.min(cm[2][0], need + 0.1)) - bxEl_(cm, Math.min(cm[2][0], need + 0.1) - 0.1)) / 0.1 * Math.max(0.5, 1 - 8 * p.ua / (p.ca + p.cm));   // står i snitt 8 timmar innan den används
  const nQ = 3 * N, C = [], U = [], iL = nQ, iH = nQ + N, iR = nQ + 2 * N, iA = nQ + 3 * N, n = iA + 2;
  for (let t = 0; t < N; t++) {
    let a = [0, 0]; const end = -v * (p.ca * E[N - 1 - t][0] + p.cm * E[N - 1 - t][1]);
    for (let i = 0; i < 3; i++) { const w = cv[t][i][0] - a[0]; C.push(pr[t] * (cv[t][i][1] - a[1]) / w + end); U.push(w); a = cv[t][i]; }
  }
  for (let t = 0; t < N; t++) { C.push(30); U.push(Infinity); } for (let t = 0; t < N; t++) { C.push(30); U.push(Infinity); } for (let t = 0; t < N; t++) { C.push(8); U.push(Infinity); } C.push(30, 30); U.push(Infinity, Infinity);
  const A = [], b = [], pen = [], row = function (f, rhs, ip) { const r = new Array(n).fill(0); for (let k = 0; k < N; k++) { const g = f(k); r[3 * k] = r[3 * k + 1] = r[3 * k + 2] = g; } r[ip] = -1; A.push(r); b.push(rhs); pen.push(ip); };
  for (let t = 0; t < N; t++) {
    row(function (k) { return k > t ? 0 : -G[t - k]; }, c[t] - o.hrs[t].lo, iL + t);
    row(function (k) { return k > t ? 0 : G[t - k]; }, o.hrs[t].hi - c[t], iH + t);
    // inställd = Ta − b + Q/kp, får stiga högst 0,5 grad i timmen
    row(function (k) { return (k > t ? 0 : G[t - k]) - (k > t - 1 ? 0 : G[t - 1 - k]) + (k === t ? 1 / p.kp : k === t - 1 ? -1 / p.kp : 0); }, BX_RATE_ - c[t] + (t ? c[t - 1] : o.s0 + p.b), iR + t);
  }
  // Snittet utan egna gränser: minst inställd temperatur, både fram till nästa plan och över hela planen.
  [Math.min(N, o.first || N), N].forEach(function (M, q) {
    const use = []; for (let t = 0; t < M; t++) if (!o.hrs[t].own) use.push(t);
    const rhs = use.reduce(function (s, t) { return s + c[t]; }, 0) - o.base * use.length - (o.debt || 0);
    row(function (k) { let s = 0; use.forEach(function (t) { if (t >= k) s -= G[t - k]; }); return s; }, rhs, iA + q);
  });
  const sol = bxLp_(C, A, b, U, pen); if (!sol) return null;
  const Q = [], T = [], set = []; let kr = 0;
  for (let t = 0; t < N; t++) { const q = sol.x[3 * t] + sol.x[3 * t + 1] + sol.x[3 * t + 2]; Q.push(q); let s = c[t]; for (let k = 0; k <= t; k++) s += G[t - k] * Q[k]; T.push(s); set.push(s - p.b + q / p.kp); kr += pr[t] * bxEl_(cv[t], q); }
  return { set: set, t: T, q: Q, kr: kr, it: sol.it };
}

/* ---------- Lagring av historiken ----------
 * Ligger i användarens egna egenskaper (getUserProperties, egna 500 kB). Ser sidan inte samma data som triggern flyttas allt till Script Properties.
 *   hb_<hus>_n         pågående timme, timmar som inte flyttats till månaden än, tryck på Jag fryser/svettas
 *   hb_<hus>_yyyy-MM*  timvärden: inne (1/20°), ute (1/10°), sol (10 W/m²), inställt (1/10°), på (tiondelar), vad som styrde
 *   hb_<hus>_yyyyy*    äldre säsonger som dygnsvärden     hb_<hus>_b*  det lådan lärt sig, tillstånd och låst plan     hb_<hus>_d*  jämförelsen per dygn
 *   hb_wx*             väder för husens platser
 * I Script Properties: bs_<hus> lådans inställningar, bl_<hus> plats från Sensibo, hb_mode, hb_ping. */
const BX_CAP_USER_ = 440000, BX_CAP_SCRIPT_ = 90000;   // tecken; blir det fullt görs de äldsta månaderna om till dygnsvärden
const BX_WX_EVERY_ = 3 * HOUR_, BX_OM_AGE_ = 30 * HOUR_;
const BX_KEEP_ = 45;             // så många dygn bakåt går det att bläddra i "Igår: du och den"
const BX_LEARN_DAYS_ = 60;
const BX_GEO_URL_ = 'https://geocoding-api.open-meteo.com/v1/search';
const BX_SET_ = { lv: 2, own: [], pump: '', grid: 95, ort: '', loc: null, reset: 0, tank: false };
let BX_ST_ = null;

function bxStore_() {
  if (BX_ST_) return BX_ST_;
  if (props_().getProperty('hb_mode') === 's') return (BX_ST_ = props_());
  return (BX_ST_ = PropertiesService.getUserProperties());
}
function bxPut_(key, obj) {
  const S = bxStore_(), b = Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(JSON.stringify(obj), 'text/plain')).getBytes()), set = {};
  let old = null, n = 0; try { old = JSON.parse(S.getProperty(key) || 'null'); } catch (e) { /* skrivs om */ }
  for (let i = 0; i < b.length; i += BIG_CHUNK_) set[key + '_' + (n++)] = b.slice(i, i + BIG_CHUNK_);
  set[key] = JSON.stringify({ n: n, len: b.length });
  S.setProperties(set);
  for (let i = n; old && i < old.n; i++) S.deleteProperty(key + '_' + i);
}
/** Saknas nyckeln: def. Går den inte att läsa kastas ett fel, så att historiken aldrig skrivs över av misstag. */
function bxGet_(key, def) {
  for (let t = 0; t < 3; t++) {
    const S = bxStore_(), v = S.getProperty(key); if (!v) return def;
    try {
      const m = JSON.parse(v); let b = ''; for (let i = 0; i < m.n; i++) b += S.getProperty(key + '_' + i) || '';
      if (b.length === m.len) return JSON.parse(Utilities.ungzip(Utilities.newBlob(Utilities.base64Decode(b), 'application/x-gzip')).getDataAsString('UTF-8'));
    } catch (e) { /* läses en gång till */ }
    Utilities.sleep(250);
  }
  throw new Error('Sparad historik kunde inte läsas (' + key + ')');
}
function bxNow_(id) { const v = bxStore_().getProperty('hb_' + id + '_n'); try { return v ? JSON.parse(v) : null; } catch (e) { return null; } }
function bxNowPut_(id, n) { bxStore_().setProperty('hb_' + id + '_n', JSON.stringify(n)); }
function bxDrop_(id) {
  [props_(), PropertiesService.getUserProperties()].forEach(function (S) { const a = S.getProperties(); Object.keys(a).forEach(function (k) { if (k.indexOf('hb_' + id + '_') === 0) S.deleteProperty(k); }); });
  ['bs_', 'bl_'].forEach(function (k) { props_().deleteProperty(k + id); });
}

/** Triggern lämnar ett märke. Ser sidan det inte i användarens egenskaper används Script Properties i stället. */
function bxPing_(now) {
  const p = props_(), mode = p.getProperty('hb_mode');
  if (mode === 's') return;
  let ok = true, U = null;
  try { U = PropertiesService.getUserProperties(); if (mode !== 'w' && now - Number(p.getProperty('hb_ping') || 0) > 12 * HOUR_) { U.setProperty('hb_ping', String(now)); ok = U.getProperty('hb_ping') === String(now); if (ok) p.setProperty('hb_ping', String(now)); } } catch (e) { ok = false; }
  if (ok && mode !== 'w') return;
  try { const a = U ? U.getProperties() : {}, set = {}; let n = 0; Object.keys(a).forEach(function (k) { if (k.indexOf('hb_') === 0 && k !== 'hb_ping') { set[k] = a[k]; n++; } }); if (n) p.setProperties(set); } catch (e) { /* börjar om i Script Properties */ }
  p.setProperty('hb_mode', 's'); BX_ST_ = null;
}
function bxSame_() {
  const p = props_(), m = p.getProperty('hb_mode'); if (m === 's') return true; if (m === 'w') return false;
  const a = Number(p.getProperty('hb_ping') || 0); let b = 0; try { b = Number(PropertiesService.getUserProperties().getProperty('hb_ping') || 0); } catch (e) { /* syns inte */ }
  if (a && b < a) { p.setProperty('hb_mode', 'w'); return false; }
  return true;
}

function bxSeason_(k) { const m = +k.slice(5, 7), y = +k.slice(0, 4); return m >= 9 ? y : m <= 5 ? y - 1 : 0; }   // 0 = sommar, sparas inte
function bxSet_(H) {
  const s = Object.assign({}, BX_SET_, getJson_('bs_' + H.id, {}));
  if (!BX_PUMPS_[s.pump]) s.pump = /gree|amber/i.test(H.podName + ' ' + H.name) ? 'gree35' : 'fh35';
  return s;
}
function bxBase_(H, pod) {   // inställd temperatur som lådan ska hålla i snitt
  const ac = pod && pod.acState;
  return H.mode === 'manual' && ac && ac.on && ac.targetTemperature ? Number(ac.targetTemperature) : Number(H.comfort) || 21;
}
function bxOwn_(s, hour) {
  for (let i = 0; i < s.own.length; i++) { const o = s.own[i], inn = o[0] <= o[1] ? hour >= o[0] && hour < o[1] : hour >= o[0] || hour < o[1]; if (inn) return o; }
  return null;
}

/* ---------- Mätningar: samma avläsning som styrningen just gjort, inga egna anrop till Sensibo ---------- */

function bxSrc_(H, st, now) {
  const man = H.mode === 'manual';   // F och S = Jag fryser/svettas i manuellt läge
  if (st.coldUntil > now) return st.coldDir === 'hot' ? (man ? 'S' : 's') : man ? 'F' : 'f';
  if (man) return 'm';
  if (st.remoteSince && H.respectExternal) return 'r';
  return { smart: 'e', away: 'b', off: 'a' }[H.mode] || '?';
}
/** En avläsning läggs till timmen. rows: [timme, inne·20, inställt·10, på·10, styrde, öre·10 exkl. moms] */
function bxSample_(H, n, now) {
  const h = Math.floor(now / HOUR_);
  let pod = null; try { pod = JSON.parse(CacheService.getScriptCache().get('pod_' + H.podId) || 'null'); } catch (e) { /* ingen avläsning */ }
  if (pod && now - pod.at > 6 * 60000) pod = null;
  if (n.cur && n.cur.h !== h) { bxClose_(H, n); }
  const c = n.cur = n.cur || { h: h, nT: 0, sT: 0, n: 0, on: 0, sS: 0, k: {} }, st = hstate_(H.id), src = bxSrc_(H, st, now);
  if (pod) {
    const ac = pod.acState || {}, heat = ac.on && ac.mode !== 'cool' && ac.mode !== 'fan' && ac.mode !== 'dry';
    if (pod.alive && pod.temp !== null && pod.temp !== undefined) { c.nT++; c.sT += Number(pod.temp); }
    c.n++; if (heat) { c.on++; c.sS += Number(ac.targetTemperature) || 0; }
    c.k[src] = (c.k[src] || 0) + 1;
  }
  // Tryck på Jag fryser eller Jag svettas: innetemperaturen just då.
  if (st.coldUntil > now && st.coldUntil > (n.lc || 0) + 60000) {
    n.ev = (n.ev || []).concat(pod && pod.alive && pod.temp ? [[Math.round(now / 60000), st.coldDir === 'hot' ? 's' : 'f', Math.round(pod.temp * 10)]] : []).slice(-60);
    n.lc = st.coldUntil;
  }
  return pod;
}
function bxClose_(H, n) {
  const c = n.cur; n.cur = null; if (!c || !c.n || !bxSeason_(dayKey_(c.h * HOUR_))) return;
  const pc = readPrices_(H.area), t = c.h * HOUR_, L = pc ? pc.list.filter(function (x) { return x[0] >= t && x[0] < t + HOUR_; }) : [];
  // Jag fryser/svettas syns även om det bara gällde en del av timmen.
  const k = c.k.F ? 'F' : c.k.S ? 'S' : c.k.m ? 'm' : c.k.f ? 'f' : c.k.s ? 's' : Object.keys(c.k).sort(function (a, b) { return c.k[b] - c.k[a]; })[0] || '?';
  n.rows.push([c.h, c.nT ? Math.round(c.sT / c.nT * 20) : null, c.on ? Math.round(c.sS / c.on * 10) : null, Math.round(c.on / c.n * 10), k,
    L.length ? Math.round(L.reduce(function (s, x) { return s + x[1]; }, 0) / L.length * 10) : null]);
}
/** Första gången: de 3 dygn som redan finns i Historik. Vad som styrde då sparades inte. */
function bxImport_(H, now) {
  const per = {}, cur = Math.floor(now / HOUR_);
  getJson_('hh_' + H.id, []).forEach(function (x) { const h = Math.floor(x[0] / 60); if (h < cur && bxSeason_(dayKey_(h * HOUR_))) (per[h] = per[h] || []).push(x); });
  return Object.keys(per).map(Number).sort(function (a, b) { return a - b; }).map(function (h) {
    const a = per[h], T = a.filter(function (x) { return x[1] !== null; }), O = a.filter(function (x) { return x[2]; }), av = function (L, i) { return L.reduce(function (s, x) { return s + x[i]; }, 0) / L.length; };
    return [h, T.length ? Math.round(av(T, 1) * 2) : null, O.length ? Math.round(av(O, 2)) : null, Math.round(O.length / a.length * 10), '?', null];
  });
}

/* ---------- Månader och dygnsvärden ---------- */

const BX_COL_ = ['t', 'u', 's', 'g', 'o'];
function bxEnc_(a) { let p = 0; return a.map(function (v) { if (v === null || v === undefined) return ''; const d = v - p; p = v; return d; }).join(','); }
function bxDec_(s, n) { let p = 0; const a = s.split(',').map(function (x) { if (x === '') return null; p += Number(x); return p; }); while (a.length < n) a.push(null); return a; }
function bxMonth_(id, ym) {
  const m = bxGet_('hb_' + id + '_' + ym, null), h0 = Math.round(localMid_(ym + '-01') / HOUR_), out = { h0: h0, n: m ? m.n : 0, k: m ? m.k : '' };
  BX_COL_.forEach(function (c) { out[c] = m ? bxDec_(m[c], m.n) : []; }); return out;
}
function bxMonthPut_(id, ym, m) { const o = { n: m.n, k: m.k }; BX_COL_.forEach(function (c) { o[c] = bxEnc_(m[c]); }); bxPut_('hb_' + id + '_' + ym, o); }
/** Lägger in timmar: [timme, inne·20, inställt·10, på·10, styrde, pris, ute·10, sol/10]. */
function bxAdd_(id, rows) {
  const by = {}; rows.forEach(function (r) { const k = dayKey_(r[0] * HOUR_).slice(0, 7); (by[k] = by[k] || []).push(r); });
  Object.keys(by).forEach(function (ym) {
    const m = bxMonth_(id, ym); let k = m.k.split('');
    by[ym].forEach(function (r) { const i = r[0] - m.h0; while (m.n <= i) { BX_COL_.forEach(function (c) { m[c][m.n] = null; }); k[m.n] = '-'; m.n++; } m.t[i] = r[1]; m.g[i] = r[2]; m.o[i] = r[3]; k[i] = r[4]; m.u[i] = r[6]; m.s[i] = r[7]; });
    m.k = k.join(''); bxMonthPut_(id, ym, m);
  });
}
/** Timmar från dygnet a till och med b, alla timmar i följd. */
function bxHours_(id, a, b) {
  const out = []; if (a > b) return out; const M = {};
  for (let d = a; d <= b; d = dayAdd_(d, 1)) {
    const ym = d.slice(0, 7), m = M[ym] = M[ym] || bxMonth_(id, ym);
    dayHours_(d).forEach(function (ms, j) { const h = Math.round(ms / HOUR_), i = h - m.h0, v = function (c, k) { const x = m[c][i]; return x === null || x === undefined ? null : x / k; }; out.push({ h: h, d: d, hh: hourOf_(ms), t: v('t', 20), to: v('u', 10), so: v('s', 100), set: v('g', 10), on: v('o', 10), k: m.k[i] || '-' }); });
  }
  return out;
}
/** Dygnsvärden: [inne medel·10, inne lägst·10, ute·10, sol kWh/m²·10, inställt·10, på %, styrde mest] */
function bxDaily_(id, ym) {
  const last = dayAdd_(dayAdd_(ym + '-28', 5).slice(0, 7) + '-01', -1), rows = bxHours_(id, ym + '-01', last), key = 'hb_' + id + '_y' + bxSeason_(ym + '-01'), Y = bxGet_(key, { d: {} }), per = {};
  rows.forEach(function (r) { (per[r.d] = per[r.d] || []).push(r); });
  Object.keys(per).forEach(function (d) {
    const a = per[d], col = function (c) { return a.map(function (r) { return r[c]; }).filter(function (v) { return v !== null; }); }, mean = function (x) { return x.length ? x.reduce(function (s, v) { return s + v; }, 0) / x.length : null; }, q = function (v, k) { return v === null ? null : Math.round(v * k); };
    const t = col('t'); if (!t.length) return; const cnt = {}; a.forEach(function (r) { if (r.k !== '-') cnt[r.k] = (cnt[r.k] || 0) + 1; });
    Y.d[d] = [q(mean(t), 10), q(Math.min.apply(null, t), 10), q(mean(col('to')), 10), q(col('so').reduce(function (s, v) { return s + v; }, 0), 10), q(mean(col('set')), 10), q(mean(col('on')), 100), Object.keys(cnt).sort(function (x, y) { return cnt[y] - cnt[x]; })[0] || '?'];
  });
  bxPut_(key, Y);
  const S = bxStore_(), k0 = 'hb_' + id + '_' + ym, m = JSON.parse(S.getProperty(k0)); S.deleteProperty(k0); for (let i = 0; i < m.n; i++) S.deleteProperty(k0 + '_' + i);
}
/** Den här och förra säsongen ligger kvar per timme. Äldre, och det som inte får plats, blir dygnsvärden. Returnerar storleken i tecken. */
function bxTrim_(now) {
  const cap = props_().getProperty('hb_mode') === 's' ? BX_CAP_SCRIPT_ : BX_CAP_USER_, today = dayKey_(now), s0 = (bxSeason_(today) || +today.slice(0, 4)) - 1;
  for (let i = 0; i < 40; i++) {
    const all = bxStore_().getProperties(), ks = Object.keys(all).filter(function (k) { return k.indexOf('hb_') === 0; }); let size = 0; ks.forEach(function (k) { size += k.length + all[k].length; });
    const M = ks.map(function (k) { return /^hb_(h\d+)_(\d{4}-\d\d)$/.exec(k); }).filter(function (m) { return m && m[2] < dayAdd_(today, -BX_LEARN_DAYS_ - 5).slice(0, 7); }).sort(function (a, b) { return a[2] < b[2] ? -1 : 1; });
    if (!M.length || (bxSeason_(M[0][2] + '-01') >= s0 && size < cap)) return size;
    bxDaily_(M[0][1], M[0][2]);
  }
  return 0;
}

/* ---------- Plats och väder ---------- */

function bxPlace_(H, s, now) {
  if (s.loc) return s.loc;
  const p = getJson_('bl_' + H.id, {}); if (p.pod === H.podId && (p.loc || now < p.next)) return p.loc || null;
  let loc = null; try { const r = sensibo_('get', '/pods/' + encodeURIComponent(H.podId) + '?fields=location'), a = r && r.location && r.location.latLon; if (Array.isArray(a) && a.length === 2) loc = bxLoc_(a[0], a[1]); } catch (e) { /* nytt försök i morgon */ }
  setJson_('bl_' + H.id, { pod: H.podId, loc: loc, next: now + 24 * HOUR_ });
  return loc;
}
function bxLoc_(a, b) { a = Number(a); b = Number(b); return isFinite(a) && isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 && (a || b) ? [Math.round(a * 100) / 100, Math.round(b * 100) / 100] : null; }
/** Ort eller "59,33 18,07" till plats. */
function bxGeo_(ort) {
  const m = /^\s*(-?\d{1,2}(?:[.,]\d+)?)\s*[;, ]\s*(-?\d{1,3}(?:[.,]\d+)?)\s*$/.exec(ort);
  if (m) { const l = bxLoc_(m[1].replace(',', '.'), m[2].replace(',', '.')); if (l) return { loc: l, name: ort }; }
  let j = null; try { const r = UrlFetchApp.fetch(BX_GEO_URL_ + '?name=' + encodeURIComponent(ort) + '&count=10&language=sv&format=json', { muteHttpExceptions: true }); if (r.getResponseCode() === 200) j = JSON.parse(r.getContentText('UTF-8')); } catch (e) { /* nedan */ }
  if (!j) throw new Error('Kunde inte slå upp orten just nu. Försök igen om en stund, eller skriv koordinater, till exempel 59,33 18,07');
  const L = Array.isArray(j.results) ? j.results : [], x = L.filter(function (q) { return q.country_code === 'SE'; })[0] || L[0], l = x && bxLoc_(x.latitude, x.longitude);
  if (!l) throw new Error('Hittade ingen ort som heter ' + ort);
  return { loc: l, name: String(x.name || ort).slice(0, 40) + (x.admin1 ? ', ' + String(x.admin1).slice(0, 40) : '') };
}
/** Vädret för lådan. Utetemperaturen kommer i första hand från SMHI, var 3:e timme per hus: gångna timmar behåller värdet från den senaste hämtningen.
 * Solen hämtas från Open-Meteo en gång per natt, ett anrop för alla hus. Dess temperatur används bara för timmar som SMHI saknar, eller när SMHI inte svarar.
 * w.T/w.S (från timme w.h0) är det som används. w.x: A = SMHI, O = Open-Meteo, båda från timme x.h0. H = nästa hämtning per hus. */
function bxWeather_(places, now) {
  const w = bxGet_('hb_wx', { T: {}, S: {}, P: {} }), today = dayKey_(now), ids = Object.keys(places), x = w.x || { h0: 0, A: {}, O: {}, H: {}, at: 0, next: 0 };
  const same = function (id) { return String(w.P[id]) === String(places[id]); }, N = wxNight_(now);
  const sm = ids.filter(function (id) { return !same(id) || !x.H[id] || now >= x.H[id].next; }), sun = now >= N[0] && now < N[1] && x.day !== today && now >= (x.next || 0);
  if (!ids.length || (!sm.length && !sun)) return w;
  const back = bxBack_(ids, today), h0 = Math.floor(now / HOUR_), a0 = h0 - 24 * Math.max(5, back + 1), n = h0 - a0 + 96; let om = null, got = false;
  if (sun) {
    try { om = bxOpenMeteo_(ids, places, back); x.day = today; x.at = now; x.err = ''; got = true; w.src = 'om'; } catch (e) { x.err = cleanErr_(e).slice(0, 160); }
    x.next = wxNext_(now, false, 0);
  }
  const T = {}, S = {}, A = {}, O = {}, H = {}, P = {}, val = function (M, id, i) { const v = M && M[id] ? M[id][i] : null; return v === undefined ? null : v; };
  ids.forEach(function (id) {
    const ok = same(id), t = [], s = [], a = [], o = []; let q = ok && x.H[id] || { next: 0, err: '' }, f = null;
    if (sm.indexOf(id) >= 0) {
      try { f = bxSmhi_(places[id]); q = { next: now + BX_WX_EVERY_ - 150000, err: '' }; got = true; w.src = 'smhi'; } catch (e) { q = { next: now + HOUR_ - 150000, err: cleanErr_(e).slice(0, 120) }; }
    }
    for (let i = 0; i < n; i++) {
      const h = a0 + i; let va = ok ? val(x.A, id, h - x.h0) : null, vo = ok ? val(x.O, id, h - x.h0) : null, vs = ok ? val(w.S, id, h - w.h0) : null;
      if (om) { const j = h - om.h0, nt = val(om.T, id, j), ns = val(om.S, id, j); if (nt !== null) vo = nt; if (ns !== null) vs = ns; }
      if (h >= h0) { if (f && f.has(h)) va = f.get(h); else if (q.err && vo !== null && now - x.at < BX_OM_AGE_) va = null; }
      a.push(va); o.push(vo); s.push(vs); t.push(va !== null ? va : vo !== null ? vo : ok ? val(w.T, id, h - w.h0) : null);
    }
    T[id] = t; S[id] = s; A[id] = a; O[id] = o; H[id] = q; P[id] = places[id];
  });
  x.A = A; x.O = O; x.H = H; x.h0 = a0; w.x = x; w.T = T; w.S = S; w.P = P; w.h0 = a0; if (got) w.at = now;
  const e = ids.filter(function (id) { return !bxWx_(w, id, h0); }).map(function (id) { return H[id].err; })[0]; w.err = e || ''; w.err2 = e ? x.err || '' : '';
  bxPut_('hb_wx', w); return w;
}
/** Sol och temperatur för alla hus i ett anrop. Kastar om något inte stämmer. */
function bxOpenMeteo_(ids, places, back) {
  const r = UrlFetchApp.fetch(WEATHER_URL_ + '?latitude=' + ids.map(function (i) { return places[i][0]; }).join(',') + '&longitude=' + ids.map(function (i) { return places[i][1]; }).join(',') +
    '&hourly=temperature_2m,shortwave_radiation&past_days=' + back + '&forecast_days=4&timeformat=unixtime&timezone=GMT', { muteHttpExceptions: true, headers: { Accept: 'application/json' } });
  if (r.getResponseCode() !== 200) throw new Error(r.getResponseCode() === 429 ? 'Open-Meteo nekade anropet (för många anrop just nu)' : 'Open-Meteo svarade ' + r.getResponseCode());
  let j = JSON.parse(r.getContentText()); if (!Array.isArray(j)) j = [j]; if (j.length !== ids.length) throw new Error('Open-Meteo gav ett oväntat svar');
  const T = {}, S = {}; let h0 = 0;
  j.forEach(function (x, i) {
    const q = x && x.hourly; if (!q || !Array.isArray(q.time) || !Array.isArray(q.temperature_2m) || !Array.isArray(q.shortwave_radiation)) throw new Error('Open-Meteo gav ett oväntat svar');
    h0 = Math.round(q.time[0] / 3600); const c = function (v, k, lo, hi) { return v === null || v === undefined || !isFinite(v) || v < lo || v > hi ? null : Math.round(v * k); };
    T[ids[i]] = q.temperature_2m.map(function (v) { return c(v, 10, -60, 50); });
    // Solvärdet gäller timmen före tidsstämpeln: flyttas så att det hör till rätt timme.
    S[ids[i]] = q.time.map(function (t, k) { return c(q.shortwave_radiation[k + 1 < q.time.length ? k + 1 : k], 0.1, 0, 1500); });
  });
  return { T: T, S: S, h0: h0 };
}
/** Hur många dygn bakåt som ska hämtas: fler om det finns luckor att fylla i. */
function bxBack_(ids, today) { let d = 4; ids.forEach(function (id) { const n = bxNow_(id); if (n && n.fill) d = Math.max(d, dayDiff_(n.fill, today) + 1); }); return Math.min(30, d); }
/** SMHI:s öppna prognos (ingen nyckel, CC BY 4.0). Bara utetemperatur, och bara framåt. */
const BX_SMHI_ = 'https://opendata-download-metfcst.smhi.se/api/category/snow1g/version/1/geotype/point/lon/';
/** Svaret från SMHI som Map: timme → grader·10. Glesare steg längre fram fylls med räta linjer. */
function bxSmhi_(loc) {
  const r = UrlFetchApp.fetch(BX_SMHI_ + loc[1] + '/lat/' + loc[0] + '/data.json?parameters=air_temperature', { muteHttpExceptions: true, headers: { Accept: 'application/json' } }), c = r.getResponseCode();
  if (c !== 200) throw new Error(c === 404 ? 'SMHI har ingen prognos för platsen' : 'SMHI svarade ' + c);
  const j = JSON.parse(r.getContentText('UTF-8')), out = new Map(); let p = null;
  (j && Array.isArray(j.timeSeries) ? j.timeSeries : []).slice(0, 200).forEach(function (x) {
    const h = Date.parse(x && x.time) / HOUR_, v = x && x.data ? x.data.air_temperature : null; if (typeof v !== 'number' || v < -60 || v > 50 || h !== Math.floor(h) || (p && h <= p[0])) return;
    if (p && h - p[0] <= 12) for (let k = p[0] + 1; k < h; k++) out.set(k, Math.round((p[1] + (v - p[1]) * (k - p[0]) / (h - p[0])) * 10));
    out.set(h, Math.round(v * 10)); p = [h, v];
  });
  if (out.size < 12) throw new Error('SMHI gav ett oväntat svar'); return out;
}
function bxWx_(w, id, h) { const i = h - w.h0, T = w.T[id], S = w.S[id]; return T && i >= 0 && i < T.length && T[i] !== null ? { to: T[i] / 10, so: S && S[i] !== null && S[i] !== undefined ? S[i] / 100 : null } : null; }

/* ---------- Varje dygn: jämförelsen, sedan inlärningen ---------- */

function bxMan_(k) { return k === 'm' || k === 'F' || k === 'S'; }
/** Märker timmarna efter manuellt läge: lådan väntar 12 timmar innan den lär sig igen. Okända timmar (från före 2.9.0) räknas som manuella om de följs av manuellt läge. */
function bxPause_(list) {
  let next = ''; for (let i = list.length - 1; i >= 0; i--) { if (list[i].k === '?') { if (bxMan_(next)) list[i].k = 'm'; } else if (list[i].k !== '-') next = list[i].k; }
  let left = 0; list.forEach(function (r) { if (bxMan_(r.k)) left = 12; else if (left > 0) { left--; r.wait = 1; } }); return list;
}
/** Kan solen värma den timmen? Saknas soldata då används timmen inte till inlärning. */
function bxLight_(r) { const m = new Date(r.h * HOUR_).getUTCMonth(), l = m >= 3 && m <= 8; return r.hh > (l ? 3 : 6) && r.hh < (l ? 22 : 20); }
function bxRow_(r, pump) {   // timme → modellens rad
  const off = r.set === null || !r.on, bad = r.t === null ? 'gone' : r.to === null ? 'wx' : r.k === 'b' || r.k === 'a' ? 'away' : bxMan_(r.k) ? 'man' : off ? 'off' : r.wait ? 'wait' : r.so === null && bxLight_(r) ? 'sun' : '';
  const to = r.to === null ? 5 : r.to;
  return { t: r.to === null ? null : r.t, to: to, so: r.so || 0, set: off ? 5 : r.set, on: off ? 0 : r.on, qm: bxCurve_(pump, to)[2][0], ev: r.hh >= 16 && r.hh < 22 ? 1 : 0, fix: bad, h: r.h };
}
/** Timmar utan rad alls (appen stod still): pumpen antas stå kvar på det senast kända. */
function bxRows_(list, pump) {
  let last = null, ps = null;
  return list.map(function (r) { if (r.k === '-' && last) r = Object.assign({}, r, { set: last.set, on: last.on }); else if (r.k !== '-') last = r; const x = bxRow_(r, pump); x.ps = ps; ps = x.on ? x.set : null; return x; });
}
function bxTank_(s, R) { R.tank = !!s.tank; return R; }
function bxHeat_(p, x) { return p.ca * x[0] + p.cm * x[1]; }
/** Inställd temperatur som håller basen i jämvikt (används när ingen plan finns för timmen). */
function bxHold_(p, base, to, qm) { return base - p.b + Math.min(qm, Math.max(0, p.ua * (base - to) - p.qi)) / p.kp; }

/** Räknar ett dygn två gånger: det jag gjorde och de låsta planerna. Samma väder, pris och störningar. B ändras, dygnets rad returneras. */
function bxDay_(H, s, B, rows, price) {
  const p = B.p, d = rows[0].d, R = bxTank_(s, bxRows_(rows, s.pump).map(function (r) { r.cv = bxCurve_(s.pump, r.to); return r; })), cnt = function (f) { return R.filter(function (r) { return r.fix === f; }).length; };
  if (!B.x) { const f = R.filter(function (r) { return r.t !== null; })[0]; if (f) B.x = bxStart_(f.t).concat([[0.25, 0, 1.5]]); else return { d: d, c: 'Mätningar saknas' }; }
  const x0 = B.x, F = bxFilter_(p, bxSkip_(p, R, x0), x0), me = { ore: 0, t: [], el: 0 }, lv = [], sk = R.map(function (r) { return r.skip ? { off: 'o', away: 'b', gone: 'g', wx: 'w', hot: 'h', cold: 'c', man: 'm', wait: 'v', sun: '.' }[r.skip] : '.'; }).join('');
  const pr = price.map(function (v) { return v === null ? null : v + s.grid; });
  R.forEach(function (r, i) { if (s.tank) r.x = F.x[i]; const e = F.el[i]; me.el += e; me.ore += e * (pr[i] || 0); me.t.push(rows[i].t); });
  let why = cnt('man') > 2 ? 'Manuellt läge' : cnt('away') > 2 ? 'Borta eller Av' : cnt('gone') > 6 ? 'Mätning saknas' : cnt('wx') > 6 ? 'Väder saknas' : pr.some(function (v) { return v === null; }) ? 'Elpris saknas' : '';
  if (!B.lv) why = why || 'Planen har inte börjat gälla än';
  const end = F.xs[F.xs.length - 1], mp = pr.reduce(function (a, v) { return a + (v || 0); }, 0) / pr.length, mt = R.reduce(function (a, r) { return a + r.to; }, 0) / R.length, cm = bxCurve_(s.pump, mt), nd = Math.min(cm[2][0], Math.max(0.3, p.ua * (B.base - mt) - p.qi)), V = mp * bxEl_(cm, nd) / nd;
  let miss = 0;
  if (B.lv) B.lv = B.lv.map(function (L, l) {
    let x = L.x, ore = 0, el = 0, debt = L.debt, ps = L.ps; const T = [], xs = x;
    R.forEach(function (r, i) {
      const own = bxOwn_(s, rows[i].hh), q = B.sch[r.h]; if (!q && !l) miss++;
      const set = q ? q[l] / 10 : bxHold_(p, own ? Math.min(own[3], Math.max(own[2], B.base)) : B.base, r.to, r.qm), y = bxStep_(p, x, Object.assign({}, r, { set: set, ps: ps, on: 1 })), k = F.ks[i]; ps = set;
      const e = y[4]; el += e; ore += e * (pr[i] || 0); T.push(y[2] + k[0] / 2); if (!own) debt += B.base - y[2] - k[0] / 2; x = [y[0] + k[0], y[1] + k[1]];
    });
    // Har huset mer eller mindre värme kvar än mitt vid dygnets slut räknas det med i dygnets kronor.
    const left = (bxHeat_(p, end) - bxHeat_(p, x)) - (bxHeat_(p, x0) - bxHeat_(p, xs));
    lv.push({ save: me.ore - ore - V * left, ore: ore, el: el, t: T });
    return { x: x, ps: ps, debt: Math.max(-48, Math.min(24, debt)) };
  });
  B.x = end;
  // Efter dygn som inte räknas för att jag var borta eller körde manuellt följer lådans hus mitt, annars jämförs ett varmt hus med ett kallt.
  if ((why === 'Borta eller Av' || why === 'Manuellt läge') && B.lv) B.lv = B.lv.map(function () { return { x: [end[0], end[1]], debt: 0 }; });
  Object.keys(B.sch).forEach(function (h) { if (+h <= rows[rows.length - 1].h) delete B.sch[h]; });
  const q10 = function (a) { return a.map(function (v) { return v === null ? null : Math.round(v * 10); }); }, ok = me.t.filter(function (v) { return v !== null; }), mean = function (a) { return a.length ? a.reduce(function (z, v) { return z + v; }, 0) / a.length : null; }, r2 = function (v) { return v === null ? null : Math.round(v * 100) / 100; };
  return { d: d, c: why, un: B.sure ? 0 : 1, np: miss, me: [Math.round(me.ore), r2(mean(ok)), ok.length ? r2(Math.min.apply(null, ok)) : null, r2(me.el)], lv: lv.map(function (L) { return [Math.round(L.save), r2(mean(L.t)), r2(Math.min.apply(null, L.t)), r2(L.el)]; }),
    x: { t: q10(me.t), b: lv.map(function (L) { return q10(L.t); }), p: pr.map(function (v) { return v === null ? null : Math.round(v); }), k: sk } };
}

/** Inlärningen: senaste 60 dygnen. Felet 12 timmar fram mäts först på det nya dygnet, med värdena från natten före. */
function bxTrain_(H, s, B, day) {
  const from = [dayAdd_(day, -BX_LEARN_DAYS_ + 1), s.reset ? dayKey_(s.reset) : ''].sort()[1];
  const H0 = bxHours_(H.id, from, day), h1 = s.reset ? Math.ceil(s.reset / HOUR_) : 0; let a = 0; while (a < H0.length && (H0[a].t === null || H0[a].h < h1)) a++;
  const raw = bxPause_(H0).slice(a), R = bxTank_(s, bxRows_(raw, s.pump));
  const good = {}; raw.forEach(function (r, i) { if (!R[i].fix || R[i].fix === 'sun') good[r.d] = (good[r.d] || 0) + 1; });
  B.nd = Object.keys(good).filter(function (d) { return good[d] >= 12; }).length;
  if (R.length < 24 || !B.nd) { B.day = day; return; }
  const last = bxTank_(s, R.slice(-60)); bxSkip_(B.p, last); const e = bxErr12_(B.p, last, last.length - 24); if (e[1]) B.err = (B.err || []).concat([[day, Math.round(e[0] * 1000) / 1000, e[1]]]).slice(-14);
  if (s.tank) bxTrainTank_(s, B, raw, R); else { B.p = bxLearn_(R, B.p, 40000); B.xp = null; B.low = null; }
  bxSkip_(B.p, R);
  const n14 = R.length - 14 * 24, sk = {}, spans = []; let cur = null;
  R.forEach(function (r, i) {
    if (i < n14) return;
    if (r.skip) { sk[r.skip] = (sk[r.skip] || 0) + 1; if (cur && cur[2] === r.skip && cur[0] + cur[1] === r.h) cur[1]++; else { cur = [r.h, 1, r.skip]; spans.push(cur); } } else cur = null;
  });
  B.sk = sk; B.spans = spans.slice(-12).reverse(); B.day = day;
  const E = B.err || [], sum = E.reduce(function (z, x) { return [z[0] + x[1], z[1] + x[2]]; }, [0, 0]);
  B.rms = sum[1] ? Math.round(Math.sqrt(sum[0] / sum[1]) * 100) / 100 : null; B.sure = B.nd >= 14 && B.rms !== null && B.rms <= 0.5 && !s.tank;
}

/** Hus med ackumulatortank: värmebehovet lärs från timmarna med lite extra värme. Är de för få står värmebehovet kvar på startvärdet. */
const BX_LOWDAYS_ = 5, BX_GAP_ = 0.9;   // gränsen är provad i 22 simulerade hus: under 0,9 kW blev värmebehovet upp till 55 % fel, över högst 24 %
function bxTrainTank_(s, B, raw, R) {
  const base = B.base || 21; let p = Object.assign({}, BX_TYP_), low = null, few = true;
  for (let k = 0; k < 3; k++) {
    low = bxLow_(p, R, base); few = B.nd < 14 || low.days < BX_LOWDAYS_ || low.gap < BX_GAP_;
    if (few) R.forEach(function (r) { delete r.low; });
    p = bxLearn_(R, p, 13000, few ? ['ua', 'qi', 'qe', 'ca', 'cm'] : null); if (few) break;
  }
  B.p = p; B.low = { d: low.days, few: few ? 1 : 0, gap: Math.round(low.gap * 100) / 100 };
  // Vilka tider den brukar komma: varje klockslag för sig, senaste 28 dygnen. Planen får bara räkna med det som funnits fyra dygn av fem.
  const f = bxFilterE_(p, R, null, {}), by = {}, i0 = R.length - 28 * 24, days = {};
  R.forEach(function (r, i) { if (i < i0 || i < 24 || r.fix) return; const h = raw[i].hh; (by[h] = by[h] || []).push(Math.max(0, f.xe[i])); days[raw[i].d] = 1; });
  const at = function (h, q) { const a = (by[h] || []).slice().sort(function (x, y) { return x - y; }); return a.length < 14 ? 0 : Math.round(a[Math.floor(q * (a.length - 1))] * 100) / 100; }, all = Array.apply(null, Array(24));
  B.xp = { n: Object.keys(days).length, m: all.map(function (_, h) { return at(h, 0.5); }), lo: all.map(function (_, h) { return at(h, 0.2); }) };
}

/* ---------- Planen: en gång per dag när morgondagens pris är känt ---------- */

/** Filtret från senast räknade dygn fram till timme h0, med de mätningar som finns. */
function bxUntil_(H, s, B, n, w, h0) {
  const mid = n.rows.map(function (r) { const x = bxWx_(w, H.id, r[0]) || { to: null, so: 0 }; return { h: r[0], hh: hourOf_(r[0] * HOUR_), t: r[1] === null ? null : r[1] / 20, to: x.to, so: x.so, set: r[2] === null ? null : r[2] / 10, on: r[3] / 10, k: r[4] }; });
  const T = [n.cur && n.cur.nT ? n.cur.sT / n.cur.nT : null].concat(mid.map(function (r) { return r.t; }).reverse()).filter(function (v) { return v !== null; }); if (!T.length && !B.x) throw new Error('Mätningar från Sensibo saknas');
  const c = bxWx_(w, H.id, h0 - 1) || bxWx_(w, H.id, h0) || { to: null, so: 0 }, set = n.cur && n.cur.on ? n.cur.sS / n.cur.on : null;
  mid.push({ h: h0 - 1, hh: hourOf_((h0 - 1) * HOUR_), t: n.cur && n.cur.nT ? n.cur.sT / n.cur.nT : null, to: c.to, so: c.so, set: set, on: set === null ? 0 : 1, k: H.mode === 'manual' ? 'm' : 'e' });
  const R = bxTank_(s, bxRows_(mid, s.pump)), x0 = B.x || bxStart_(T[T.length - 1]).concat([[0.25, 0, 1.5]]), F = bxFilter_(B.p, bxSkip_(B.p, R, x0), x0);
  if (s.tank) R.forEach(function (r, i) { r.x = F.x[i]; });
  return { mid: mid, R: R, F: F, c: c, set: set };
}
function bxMakePlan_(H, s, B, n, w, pc, pod, now) {
  const h0 = Math.floor(now / HOUR_) + 1, p = B.p, base = bxBase_(H, pod), grid = s.grid;
  const by = {}; pc.list.forEach(function (x) { const h = Math.floor(x[0] / HOUR_), a = by[h] = by[h] || [0, 0]; a[0] += x[1]; a[1]++; });
  const hrs = []; for (let h = h0; by[h]; h++) { const x = bxWx_(w, H.id, h); if (!x) break; const hh = hourOf_(h * HOUR_); hrs.push({ h: h, hh: hh, to: x.to, so: x.so, ev: hh >= 16 && hh < 22 ? 1 : 0, x: s.tank && B.xp && B.xp.n >= 14 ? B.xp.lo[hh] : 0, pr: (shownPrice_(H, by[h][0] / by[h][1]) + grid) / 100, own: bxOwn_(s, hh) }); }
  if (hrs.length < 6) throw new Error('Väderprognosen räcker inte till planen');
  B.base = base;
  // Följ huset (och lådans hus) från senast räknade dygn fram till timmen då planen börjar.
  const U = bxUntil_(H, s, B, n, w, h0), mid = U.mid, R = U.R, F = U.F, me = F.xs[F.xs.length - 1], c = U.c, set = U.set;
  const first = !B.lv, man = mid.filter(function (r) { return bxMan_(r.k); }).length > 2;   // efter en paus börjar lådans hus om från det verkliga huset
  const P = { at: now, h0: h0, n: hrs.length, base: base, set: [], t: [], pr: hrs.map(function (h) { return Math.round(h.pr * 100); }), q: [], kr: [], to: hrs.map(function (h) { return Math.round(h.to * 10); }) };
  const lv = [];
  for (let l = 0; l < BX_LEVELS_; l++) {
    let x = first || man ? [me[0], me[1]] : B.lv[l].x, debt = first || man ? 0 : B.lv[l].debt, s0 = null;
    if (!first && !man) R.forEach(function (r, i) { const q = B.sch[r.h], st = q ? q[l] / 10 : bxHold_(p, base, r.to, r.qm), y = bxStep_(p, x, Object.assign({}, r, { set: st, ps: s0, on: 1 })), k = F.ks[i]; if (!bxOwn_(s, mid[i].hh)) debt += base - y[2] - k[0] / 2; x = [y[0] + k[0], y[1] + k[1]]; s0 = st; });
    if (s0 === null) s0 = set === null ? bxHold_(p, base, c.to, bxCurve_(s.pump, c.to)[2][0]) : set;
    const r = bxPlan_(p, { x: x, s0: s0, base: base, debt: Math.max(-48, Math.min(24, debt)), first: 24, pump: s.pump, hrs: hrs.map(function (h) { return { to: h.to, so: h.so, ev: h.ev, x: h.x, pr: h.pr, own: h.own, lo: h.own ? h.own[2] : base - l, hi: h.own ? h.own[3] : base + l }; }) });
    if (!r) throw new Error('Planen gick inte att räkna ut');
    P.set.push(r.set.map(function (v) { return Math.round(v * 10); })); P.t.push(r.t.map(function (v) { return Math.round(v * 10); })); P.q.push(r.q.map(function (v) { return Math.round(v * 100); })); P.kr.push(Math.round(r.kr * 100) / 100);
    lv.push(x);
  }
  // Låst: timmar som redan börjat rörs aldrig, bara timmar från h0 och framåt.
  hrs.forEach(function (h, i) { B.sch[h.h] = P.set.map(function (a) { return a[i]; }); });
  if (first) { B.lv0 = { h: h0, x: lv }; }
  B.plan = P;
}

/** En mening om planen. */
function bxWhy_(P, l, now) {
  const q = P.q[l], N = P.n, cur = Math.floor(now / HOUR_), i0 = Math.max(0, cur - P.h0), mq = q.reduce(function (a, b) { return a + b; }, 0) / N, span = function (a, b) { const f = function (i) { return ('0' + hourOf_((P.h0 + i) * HOUR_)).slice(-2); }; return f(a) + '–' + f(b); };
  const mp = P.pr.reduce(function (a, b) { return a + b; }, 0) / N; let best = null;
  for (let i = i0; i < N; i++) { if (q[i] < mq * 1.25 || q[i] < 20) continue; let j = i, e = 0; while (j < N && q[j] >= mq * 1.25) { e += q[j] - mq; j++; } if (!best || e > best[2]) best = [i, j, e]; i = j; }
  if (!best) return 'Håller jämn värme. Prisskillnaden är för liten för att det ska löna sig att flytta värmen.';
  let dear = null; for (let i = best[1]; i < N; i++) { if (q[i] > mq * 0.8) continue; let j = i, e = 0; while (j < N && q[j] <= mq * 0.8) { e += P.pr[j] - mp; j++; } if (e > 0 && (!dear || e > dear[2])) dear = [i, j, e]; i = j; }
  if (!dear) for (let i = best[1]; i < N; i++) { if (P.pr[i] < mp) continue; let j = i, e = 0; while (j < N && P.pr[j] >= mp) { e += P.pr[j] - mp; j++; } if (!dear || e > dear[2]) dear = [i, j, e]; i = j; }
  const a = 'Värmer ' + span(best[0], best[1]);
  return dear ? a + ' för att ' + span(dear[0], dear[1]) + ' är dyrt.' : a + ' när elen är billigast.';
}

/* ---------- Triggern ---------- */

/** Körs allra sist, efter styrningen och prisgissningen. Läser, räknar och sparar. Skickar aldrig något till pumpen. */
function boxTick_() {
  withFcLock_(function () {
    const now = Date.now(), today = dayKey_(now), on = !!bxSeason_(today);
    bxPing_(now);
    const hs = houses_().map(function (h) { return houseCfg_(h.id); }).filter(isConfigured_), N = {}; let heavy = false;
    // 1) Mätningarna sparas alltid först, så att inget annat kan stå i vägen.
    hs.forEach(function (H) {
      const t0 = Date.now(), n = bxNow_(H.id) || { v: 2, rows: on ? bxImport_(H, now) : [], ev: [], ms: 0 }, had = n.cur;
      if (n.day !== today) { n.day = today; n.ms0 = n.ms || 0; n.ms = 0; }
      const pod = on ? bxSample_(H, n, now) : null; if (!on && had) bxClose_(H, n);
      N[H.id] = { n: n, pod: pod }; n.ms += Date.now() - t0; if (on || had || n.rows.length) bxNowPut_(H.id, n);
    });
    if (!on && !hs.some(function (H) { return N[H.id].n.rows.length; })) return;
    const S = {}, places = {}; hs.forEach(function (H) { S[H.id] = bxSet_(H); const l = bxPlace_(H, S[H.id], now); if (l) places[H.id] = l; });
    const w = bxWeather_(places, now);
    // 2) Ett tyngre jobb per körning: nattens räkning eller dagens plan för ett hus. Högst 5 minuter per dygn för alla hus, så att allt tillsammans håller sig under 10.
    hs.forEach(function (H) {
      const s = S[H.id], n = N[H.id].n, t0 = Date.now(); if (heavy || n.ms > 300000 / hs.length) return;
      try {
        const past = n.rows.filter(function (r) { return dayKey_(r[0] * HOUR_) < today; });
        if (H.mode === 'manual') n.man = n.man || now;
        else if (n.man) {   // slut på manuellt läge: en längre paus gör den gamla planen ogiltig, den nya görs från husets verkliga temperatur
          if (now - n.man > 2 * HOUR_) { const B = bxGet_('hb_' + H.id + '_b', null); if (B) { B.plan = null; Object.keys(B.sch || {}).forEach(function (h) { if (+h > now / HOUR_) delete B.sch[h]; }); bxPut_('hb_' + H.id + '_b', B); } n.plan = ''; n.planNext = 0; }
          delete n.man; bxNowPut_(H.id, n);
        }
        if (past.length) heavy = bxNight_(H, s, n, w, past, today, places[H.id]);
        else if (n.v !== 2) heavy = bxClean_(H, s, n, today);
        else if (on && n.fill && w.x && w.x.at > (n.fillAt || 0)) { bxFill_(H, n, w); heavy = true; }
        else if (on) {
          const pc = readPrices_(H.area);
          if (H.pumpMode !== 'cool' && H.mode !== 'manual' && n.plan !== today && !(n.planNext > now) && hasTomorrow_(pc, now)) {
            if (!places[H.id]) throw new Error('Platsen saknas');
            if (!w.at || w.T[H.id] === undefined) throw new Error('Väderprognos saknas' + (w.err ? ' (' + w.err + ')' : ''));
            const B = bxBox_(H, s); bxMakePlan_(H, s, B, n, w, pc, N[H.id].pod, now); bxPut_('hb_' + H.id + '_b', B); n.plan = today; heavy = true;
          }
        }
        if (heavy) { n.err = ''; n.bad = 0; }
      } catch (e) {
        n.err = cleanErr_(e).slice(0, 200); n.planNext = now + 15 * 60000; heavy = true;
        // Går en sparad del inte att läsa på två timmar börjar just den om, så att resten av historiken kan fortsätta.
        const m = /kunde inte läsas \((hb_\w+(?:-\d\d)?)\)/.exec(n.err); n.bad = m ? (n.bad || 0) + 1 : 0; if (n.bad >= 24) { bxStore_().deleteProperty(m[1]); n.bad = 0; }
      }
      if (heavy) { n.ms += Date.now() - t0; bxNowPut_(H.id, n); }
    });
  });
}
/** En gång efter uppdateringen till 2.9.1: dygn med manuellt läge tas bort ur besparingen, och inlärningen görs om utan de manuella timmarna. */
function bxClean_(H, s, n, today) {
  const D = bxGet_('hb_' + H.id + '_d', { d: [] }), B = bxGet_('hb_' + H.id + '_b', null);
  if (D.d.length) {
    const L = bxPause_(bxHours_(H.id, D.d[0].d, D.d[D.d.length - 1].d)), c = {}; L.forEach(function (r) { if (bxMan_(r.k)) c[r.d] = (c[r.d] || 0) + 1; });
    let ch = 0; D.d.forEach(function (d) { if (c[d.d] > 2 && d.c !== 'Manuellt läge') { d.c = 'Manuellt läge'; ch++; } }); if (ch) bxPut_('hb_' + H.id + '_d', D);
  }
  if (B && H.pumpMode !== 'cool') { B.p = Object.assign({}, BX_TYP_); B.err = []; B.nd = 0; B.rms = null; B.sure = false; B.sk = {}; B.spans = []; if (B.last) bxTrain_(H, s, B, B.last); bxPut_('hb_' + H.id + '_b', B); }
  n.v = 2; return true;
}
/** Fyller i utetemperatur och sol som saknades, när Open-Meteo svarar igen. */
function bxFill_(H, n, w) {
  let left = 0; const today = dayKey_(Date.now());
  for (let ym = n.fill.slice(0, 7); ym <= today.slice(0, 7); ym = dayAdd_(ym + '-28', 5).slice(0, 7)) {
    if (!bxStore_().getProperty('hb_' + H.id + '_' + ym)) continue;
    const m = bxMonth_(H.id, ym); let ch = 0;
    for (let i = 0; i < m.n; i++) { if (m.k[i] === '-' || (m.u[i] !== null && m.s[i] !== null)) continue; const x = bxWx_(w, H.id, m.h0 + i); if (!x) { left++; continue; } if (m.u[i] === null) m.u[i] = Math.round(x.to * 10); if (m.s[i] === null) { if (x.so !== null) m.s[i] = Math.round(x.so * 100); else left++; } ch++; }
    if (ch) bxMonthPut_(H.id, ym, m);
  }
  n.fillAt = w.x.at; if (!left || dayDiff_(n.fill, today) > 30) { delete n.fill; delete n.fillAt; }
}
function bxBox_(H, s) {
  const B = bxGet_('hb_' + H.id + '_b', null) || { p: Object.assign({}, BX_TYP_), sch: {}, err: [], nd: 0 };
  if ((B.reset || 0) !== (s.reset || 0)) { B.reset = s.reset; B.p = Object.assign({}, BX_TYP_); B.err = []; B.nd = 0; B.rms = null; B.sure = false; B.sk = {}; B.spans = []; B.day = ''; }
  if (B.pump && B.pump !== s.pump) { B.err = []; B.sure = false; }
  if (!!B.tank !== !!s.tank) { B.tank = !!s.tank; B.err = []; B.sure = false; B.xp = null; B.low = null; }
  B.pump = s.pump; return B;
}
/** Äldsta färdiga dygnet flyttas till månaden, jämförs och används till inlärningen. Saknas vädret väntar det i upp till 3 dygn. */
function bxNight_(H, s, n, w, past, today, place) {
  const d = dayKey_(past[0][0] * HOUR_), now = Date.now(), rows = past.filter(function (r) { return dayKey_(r[0] * HOUR_) === d; }), hrs = dayHours_(d).map(function (ms) { return Math.round(ms / HOUR_); });
  const wx = {}; hrs.forEach(function (h) { wx[h] = bxWx_(w, H.id, h); });
  if (hrs.some(function (h) { return !wx[h]; }) && dayDiff_(d, today) <= 3) return false;
  // Nattens hämtning ger gårdagens sol: vänta på den, som längst till kl. 05.
  if (dayDiff_(d, today) === 1 && now < wxNight_(now)[1] && (w.x || {}).day !== today) return false;
  const byR = {}; rows.forEach(function (r) { byR[r[0]] = r; });
  bxAdd_(H.id, rows.map(function (r) { const x = wx[r[0]]; return r.concat(x ? [Math.round(x.to * 10), x.so === null ? null : Math.round(x.so * 100)] : [null, null]); }));
  n.rows = n.rows.filter(function (r) { return dayKey_(r[0] * HOUR_) !== d; }); if (!n.fill && hrs.some(function (h) { return byR[h] && (!wx[h] || wx[h].so === null); })) n.fill = d; bxNowPut_(H.id, n);   // sparat i månaden: får inte läggas in två gånger om resten går fel
  if (H.pumpMode === 'cool') return true;
  const B = bxBox_(H, s); B.base = B.base || bxBase_(H, null);
  if (B.last && dayDiff_(B.last, d) !== 1) { B.x = null; if (B.lv) B.gap = 1; }   // lucka på hela dygn: börja om från mätningen
  if (B.lv0 && B.lv0.h <= hrs[0]) { B.lv = B.lv0.x.map(function (x) { return { x: x, debt: 0 }; }); B.lv0 = null; }
  else if (B.lv0 && B.lv0.h <= hrs[hrs.length - 1]) B.lvSoon = 1;
  const byH = {}; rows.forEach(function (r) { byH[r[0]] = r; });
  const ph = getJson_('ph_' + H.area, { d: {} }).d[d], full = hrs.map(function (h) { const r = byH[h], x = wx[h]; return { h: h, d: d, hh: hourOf_(h * HOUR_), t: r && r[1] !== null ? r[1] / 20 : null, to: x ? x.to : null, so: x ? x.so : null, set: r && r[2] !== null ? r[2] / 10 : null, on: r ? r[3] / 10 : 0, k: r ? r[4] : '-' }; });
  const price = full.map(function (r) { const q = byH[r.h], v = q && q[5] !== null ? q[5] / 10 : ph ? ph[r.hh] : null; return v === null || v === undefined ? null : shownPrice_(H, v); });
  const rec = bxDay_(H, s, B, full, price); B.last = d;
  if (B.gap && B.x && B.lv) { B.lv = B.lv.map(function () { return { x: [B.x[0], B.x[1]], debt: 0 }; }); rec.c = rec.c || 'Lucka i mätningarna'; delete B.gap; }
  // Första dygnet med plan: lådans hus börjar där mitt är vid midnatt.
  if (B.lvSoon && B.x) { B.lv = B.lv0.x.map(function () { return { x: [B.x[0], B.x[1]], debt: 0 }; }); B.lv0 = null; delete B.lvSoon; }
  const D = bxGet_('hb_' + H.id + '_d', { d: [] }), cut = dayAdd_(d, -BX_KEEP_), s0 = (bxSeason_(d) || 9999) - 1;
  D.d = D.d.filter(function (r) { return r.d !== d && bxSeason_(r.d) >= s0; }).concat([rec]); D.d.forEach(function (r) { if (r.d <= cut) delete r.x; });
  bxPut_('hb_' + H.id + '_d', D);
  // Är det flera dygn på kö (efter uppdateringen) räcker det att lära på det sista.
  if (n.rows.every(function (r) { return dayKey_(r[0] * HOUR_) >= today; })) { bxTrain_(H, s, B, d); n.size = bxTrim_(Date.now()); }
  bxPut_('hb_' + H.id + '_b', B);
  return true;
}

/* ---------- Det som kortet visar, och inställningarna ---------- */

function boxView_(H) {
  const now = Date.now(), s = bxSet_(H), today = dayKey_(now), out = { set: { lv: s.lv, own: s.own, pump: s.pump, grid: s.grid, ort: s.ort, tank: !!s.tank }, pumps: Object.keys(BX_PUMPS_).map(function (k) { return [k, BX_PUMPS_[k].name]; }), notes: [], vat: H.vat, days: [] };
  if (!bxSame_()) { out.notes.push('Historiken flyttas till en annan plats. Klart inom 5 minuter.'); return out; }
  const n = bxNow_(H.id), pl = getJson_('bl_' + H.id, {}), placed = !!(s.loc || (pl.pod === H.podId && pl.loc));
  out.place = s.loc ? s.ort : placed ? 'från Sensibo' : '';
  if (H.pumpMode === 'cool') out.notes.push('Lådan räknar bara på värme. Pumpen är inställd på kyla.');
  if (!bxSeason_(today)) out.notes.push('Vilar över sommaren. Historik sparas från 1 september till 31 maj.');
  else if (!n) out.notes.push('Börjar samla mätningar inom 5 minuter.');
  if (n && !placed) out.notes.push('Platsen saknas i Sensibo. Fyll i ort nedan, annars kan lådan inte räkna.');
  const w = bxGet_('hb_wx', null);
  if (placed && w) {
    out.src = !w.at ? '' : w.x ? 'båda' : w.src === 'smhi' ? 'SMHI' : 'Open-Meteo';
    if (!bxWx_(w, H.id, Math.floor(now / HOUR_))) out.notes.push('Väder saknas just nu. ' + (w.err ? w.err + (w.err2 ? '. ' + w.err2 : '') + '. ' : '') + 'Nytt försök görs automatiskt.');
  }
  out.pause = H.mode === 'manual' && !!bxSeason_(today); out.rest = !bxSeason_(today); out.cool = H.pumpMode === 'cool';
  if (n && n.err && placed && !/saknas/.test(n.err)) out.notes.push('Senaste räkningen gick inte: ' + n.err + '. Nytt försök görs automatiskt.');
  const D = bxGet_('hb_' + H.id + '_d', { d: [] }), B = bxGet_('hb_' + H.id + '_b', null);
  out.days = D.d; out.saved = n ? { n: n.rows.length, size: n.size || 0 } : null; out.today = today;
  // Hur många timmar som finns sparade och från vilket dygn.
  const ks = Object.keys(bxStore_().getProperties()).map(function (k) { const m = new RegExp('^hb_' + H.id + '_(\\d{4}-\\d\\d)$').exec(k); return m ? m[1] : null; }).filter(Boolean).sort();
  if (ks.length) { const m = bxMonth_(H.id, ks[0]); let i = 0; while (i < m.n && m.k[i] === '-') i++; out.since = dayKey_((m.h0 + i) * HOUR_); }
  if (n) ['f', 's'].forEach(function (k) { const a = (n.ev || []).filter(function (e) { return e[1] === k; }).map(function (e) { return e[2]; }).sort(function (x, y) { return x - y; }); if (a.length) out[k === 'f' ? 'cold' : 'hot'] = [a[a.length >> 1] / 10, a.length]; });
  out.base = bxBase_(H, null);
  if (!B) return out;
  if (s.tank) {
    out.low = B.low || null; out.xp = B.xp || null;
    try { if (n && w && w.at && B.x && B.x.length === 4) { const f = bxUntil_(H, s, B, n, w, Math.floor(now / HOUR_) + 1).F; out.xnow = Math.max(0, Math.round(f.xe[f.xe.length - 1] * 10) / 10); } } catch (e) { /* visas nästa gång */ }
  }
  out.base = B.base || out.base; out.nd = B.nd; out.rms = B.rms === undefined ? null : B.rms; out.sure = !!B.sure && (B.reset || 0) === (s.reset || 0); out.sk = B.sk || {}; out.spans = B.spans || []; out.why = BX_WHY_;
  if (B.plan && !out.pause && B.plan.h0 + B.plan.n > now / HOUR_) { const P = B.plan; out.plan = { at: P.at, h0: P.h0, n: P.n, base: P.base, pr: P.pr, t: P.t, set: P.set, txt: P.t.map(function (q, l) { return bxWhy_(P, l, now); }) }; }
  if (B.nd) {
    const p = B.p, x = w && w.h0 ? bxWx_(w, H.id, Math.floor(now / HOUR_)) : null, to = x ? x.to : 0, cv = bxCurve_(s.pump, to), need = Math.max(0, p.ua * (out.base - to) - p.qi - p.qe / 4), hr = function (t0, on, stop) { let q = bxStart_(t0), i = 0; for (; i < 48 && !stop(q); i++) q = bxStep_(p, q, { to: on ? to : 0, so: 0, set: on ? 40 : 5, on: on ? 1 : 0, qm: on ? cv[2][0] : 0 }); return [i, q]; };
    const c8 = (function () { let q = bxStart_(out.base); for (let i = 0; i < 8; i++) q = bxStep_(p, q, { to: 0, so: 0, set: 5, on: 0, qm: 0 }); return q[0]; })();
    let up = null; { let q = bxStart_(out.base - 1), i = 0; for (; i < 48; i++) { const z = bxStep_(p, q, { to: to, so: 0, set: 40, on: 1, qm: cv[2][0] }); if (z[0] >= out.base) { up = i + (out.base - q[0]) / (z[0] - q[0]); break; } q = z; } }
    out.facts = { to: Math.round(to * 10) / 10, wx: !!x, cool: Math.round((out.base - c8) * 10) / 10, up: up === null ? null : Math.round(up * 10) / 10, need: Math.round(need * 100) / 100, ua: Math.round(p.ua * 1000) / 1000, full: Math.round(cv[2][0] * 10) / 10, cop: need > 0.05 ? Math.round(Math.min(need, cv[2][0]) / bxEl_(cv, Math.min(need, cv[2][0])) * 10) / 10 : null, copFull: Math.round(cv[2][0] / cv[2][1] * 10) / 10 };
  }
  return out;
}

function saveBox_(H, p, user) {
  const s = Object.assign({}, BX_SET_, getJson_('bs_' + H.id, {}));
  if (p.lv !== undefined) s.lv = num_(p.lv, 0, BX_LEVELS_ - 1, 2, 1);
  if (p.grid !== undefined) s.grid = num_(p.grid, 0, 500, 95, 10);
  if (p.tank !== undefined) s.tank = p.tank === true;
  if (p.pump !== undefined) { if (!BX_PUMPS_[p.pump]) throw new Error('Okänd pump'); s.pump = p.pump; }
  if (p.own !== undefined) {
    if (!Array.isArray(p.own) || p.own.length > 3) throw new Error('Högst 3 tider med egna gränser');
    s.own = p.own.map(function (o) {
      const a = [num_(o[0], 0, 23, NaN, 1), num_(o[1], 0, 23, NaN, 1), num_(o[2], 8, 30, NaN, 2), num_(o[3], 8, 30, NaN, 2)];
      if (a.some(function (v) { return !isFinite(v); })) throw new Error('Fyll i från, till, lägst och högst');
      if (a[0] === a[1]) throw new Error('Från och till får inte vara samma klockslag'); if (a[2] >= a[3]) throw new Error('Lägst måste vara lägre än högst'); return a;
    });
  }
  if (p.ort !== undefined) { const o = String(p.ort).trim().slice(0, 60); if (!o) { s.ort = ''; s.loc = null; } else if (o !== s.ort || !s.loc) { const g = bxGeo_(o); s.ort = g.name; s.loc = g.loc; } }
  if (p.reset) { s.reset = Date.now(); log_('Svarta lådan: inlärningen börjar om', user.n); }
  setJson_('bs_' + H.id, s); return boxView_(H);
}
/*>BOX*/

/* ============================================================
 *  Status och inställningar
 * ============================================================ */

function status_(user, p) {
  p = p || {};
  const g = globalCfg_();
  const now = Date.now();
  const vis = visibleHouses_(user);
  const out = {
    version: p && p.v ? APP_VERSION : '',   // sidor äldre än 2.8.1 skickar inte v: de får ingen version, annars laddar de om sig till en vit sida
    me: { n: user.n, a: user.a },
    keys: { sensibo: hasProp_('SENSIBO_KEY'), github: hasProp_('GITHUB_TOKEN') },
    houses: vis.map(function (H) { return { id: H.id, name: H.name }; }),
    needsSetup: !hasProp_('SENSIBO_KEY') || !houses_().some(function (h) { return isConfigured_(houseCfg_(h.id)); }),
    house: '', configured: false, cfg: Object.assign({}, g), caps: {},
    state: {}, pod: null, podErr: '', plan: [], len: 3600000, priceErr: '', now: null, desired: null
  };
  out.folds = String((getJson_(user.key, null) || {}).o || '');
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
    if (out.configured) out.next = nextChange_(H, pc, st, now);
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
    ['h_', 'hs_', 'hc_', 'hh_', 'ch_'].forEach(function (k) { props_().deleteProperty(k + H.id); });
    bxDrop_(H.id);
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
--cheap:#16a34a;--norm:#94a3b8;--exp:#dc2626;--warn:#b45309;--warnbg:#fff7e6;--err:#b91c1c;--gs:#ea580c;--gb:#8f959e;--r:16px}
@media (prefers-color-scheme:dark){:root{--bg:#0e1419;--card:#172028;--fg:#e8edf1;--mut:#97a3ad;--line:#26323c;
--acc:#2dd4bf;--acc2:#12332f;--norm:#64748b;--warnbg:#33260f;--warn:#f0b35a;--err:#f87171;--gs:#f97316;--gb:#7c8794}}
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
.legend i.up{vertical-align:4px;border-top-color:var(--gs)}.legend i.gb{border-top-color:var(--gb)}.legend i.ln{width:14px;height:3px;border-radius:2px;background:var(--acc);vertical-align:3px}
.fsh{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 8px}.fsh h2{margin:0}
.fsn{display:flex;gap:6px}.fsn button{min-width:46px;min-height:44px;padding:4px 10px;font-size:15px;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;touch-action:manipulation}.fsn button.ar{font-size:26px;line-height:1;padding:0 0 4px}.fsn button:disabled{opacity:.35}
.fst3{font-size:14px;line-height:1.45;min-height:2.9em;margin:0 0 6px}.fst3.b{min-height:4.35em}@media(max-width:350px){.fst3{min-height:4.35em}.fst3.b{min-height:5.8em}}
.fst{display:inline-block;padding:0 7px;border-radius:99px;font-size:12px;font-weight:600;background:var(--bg);color:var(--mut)}.fst.sk{background:#ea580c22;color:var(--gs)}
.adv{font-size:22px;font-weight:700;line-height:1.25;margin:0 0 6px}
.chgl{margin-top:10px}.chgl li{display:flex;justify-content:space-between;gap:10px;line-height:1.35}.chgl li>span:last-child{text-align:right;font-variant-numeric:tabular-nums}.chgl li.on{background:var(--acc2);border-radius:10px;border-top-color:transparent;padding:10px;margin:0 -10px}.chgl li.on+li{border-top-color:transparent}
.tbl tr.b td{font-weight:700}
.tbl{width:100%;border-collapse:collapse;font-size:14px;font-variant-numeric:tabular-nums}.tbl th{font-weight:600;color:var(--mut);font-size:12px;text-align:right;padding:4px 2px}.tbl td{text-align:right;padding:5px 2px;border-top:1px solid var(--line)}.tbl th:first-child,.tbl td:first-child{text-align:left}
h3.tag{font-size:13px;margin:16px 0 6px;display:inline-block;padding:3px 9px;border-radius:999px;background:var(--bg);color:var(--mut);text-transform:uppercase;letter-spacing:.04em}h3.tag.skarp{background:#ea580c22;color:#ea580c}
.cheaph li{padding:8px 0}.chp{text-align:right}@media(max-width:350px){.cheaph li span:first-child{flex:none;min-width:0;width:4.2em}.cheaph .chp{flex:none}}.chp b{display:inline-block;color:#fff;border-radius:8px;padding:4px 9px;font-size:15px;white-space:nowrap;font-variant-numeric:tabular-nums}.chp small{display:block;color:var(--mut);font-size:12px;margin-top:2px}.cheaph li span:first-child{min-width:5.5em}
.foldc{padding:0}.foldb{display:flex;align-items:center;gap:10px;width:100%;text-align:left;background:none;color:var(--fg);font-weight:400;padding:14px 16px;min-height:52px;border-radius:var(--r)}.foldt{flex:1;min-width:0}.foldt b{display:block;font-size:17px;line-height:1.3}.foldt>span{display:block;color:var(--mut);font-size:14px;margin-top:3px}.folda{width:22px;height:22px;flex:none;color:var(--mut)}.on>.foldb .folda{transform:rotate(180deg)}.foldw{width:22px;height:22px;flex:none;color:var(--warn)}.foldc>.foldx{padding:0 16px 16px}.foldx>p:first-child{margin-top:0!important}.foldi{border-top:1px solid var(--line);margin:12px -16px -16px}.foldi .foldt b{font-size:16px;font-weight:600}.foldi>.foldx{padding:0 16px 16px}.foldg+.foldg{border-top:1px solid var(--line);margin-top:20px;padding-top:18px}
.bxh{margin:20px 0 6px;padding-top:14px;border-top:1px solid var(--line)}h3{font-size:16px}h3.bxh{margin-bottom:6px}.fsh.bxh h3{margin:0}.bxt td,.bxt th{padding-left:6px}.bxt td{vertical-align:top;line-height:1.35}.bxs{font-size:17px;font-weight:600;line-height:1.35;margin:0 0 6px}.bxg{touch-action:pan-y;-webkit-user-select:none;user-select:none}.bxl li{display:flex;justify-content:space-between;gap:12px;line-height:1.35}.bxl b{text-align:right;white-space:nowrap}.bxl small{color:var(--mut);font-size:13px}.bxd summary{padding:12px 0;font-weight:600;color:var(--acc)}.bxo{border:1px solid var(--line);border-radius:12px;padding:4px 12px 6px;margin:10px 0}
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

/* Rutor som går att fälla ihop. Stängda från början. Minns per telefon: i sidans lagring, och hos servern eftersom Safari rensar den. */
var OPEN = null;
function foldSet(s) { OPEN = {}; String(s || '').split(',').forEach(function (k) { if (k) OPEN[k] = 1; }); }
try { var o0 = localStorage.getItem('vp_open'); if (o0 !== null) foldSet(o0); } catch (e) {}
function foldTap(id) {
  if (!OPEN) OPEN = {}; if (OPEN[id]) delete OPEN[id]; else OPEN[id] = 1;
  if (id === 'chg') S.chgEdit = false;
  var l = Object.keys(OPEN); try { localStorage.setItem('vp_open', l.join(',')); } catch (e) {}
  clearTimeout(S.foldT); S.foldT = setTimeout(function () { call('saveFolds', { open: Object.keys(OPEN) }).catch(function () {}); }, 800);
  if (id === 'box') { BOX.open = false; BOX.own = null; boxDraw(); } else viewPrices();
  var b = $('fold_' + id); if (b) b.focus({ preventScroll: true });
}
/* title/sub: raden när den är stängd. head: rubriken när den är öppen. body: funktion, körs bara när rutan är öppen. inner: utan eget kort. */
function fold(id, head, title, sub, body, inner, warn) {
  var on = !!(OPEN && OPEN[id]);
  return '<div class="' + (inner ? 'foldi' : 'card foldc') + (on ? ' on' : '') + '"><button class="foldb" id="fold_' + id + '" aria-expanded="' + on + '" onclick="foldTap(\'' + id + '\')"><span class="foldt"><b>' + (on ? head : title) + '</b>' +
    (!on && sub ? '<span>' + sub + '</span>' : '') + '</span>' + (warn ? '<svg class="foldw" viewBox="0 0 24 24" role="img" aria-label="Varning"><path d="M12 3L1.8 21h20.4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M12 10v5M12 17.6v.6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>' : '') +
    '<svg class="folda" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' + (on ? '<div class="foldx">' + body() + '</div>' : '') + '</div>';
}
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
  if (S.newVer && S.st && !(S.tab === 'settings' && S.upd && S.upd.done)) html = '<div class="banner upd">Ny version ' + esc(S.st.version) + ' är installerad.' +
    (reloadUrl() ? '<a href="' + esc(reloadUrl()) + '" target="_top"><button class="full">Ladda om appen</button></a>' : ' Ladda om sidan.') + '</div>' + html;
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
function go(tab) { S.tab = tab; S.chgEdit = false; if (tab === 'home') return refresh(); draw(); if (tab === 'prices' && Date.now() - (S.stAt || 0) > 5 * 60000) refresh(); }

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
  var p = call('status', btn ? { fresh: true, v: BOOT.v || 1 } : { v: BOOT.v || 1 });
  if (btn) busy(btn, p);
  return p.then(function (st) {
    // Servern har en nyare version än sidan: ladda om sidan automatiskt (en gång).
    if (BOOT.v && st.version && st.version !== BOOT.v && !S.reloading) { S.reloading = true; autoReload(); }
    S.st = st; S.stAt = Date.now(); if (!OPEN) foldSet(st.folds); fcStart();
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
  if (st.next && c.mode === 'smart') h += '<p class="mut" style="margin:4px 0 0">Nästa ändring: ' + deg(st.next[1]) + '° ' + (dayK(st.next[0]) === dayK(Date.now()) ? '' : 'imorgon ') + 'kl. ' + fmtT(st.next[0]).replace(/:00$/, '') + '</p>';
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

/* ---------- Svarta lådan ---------- */
var BOX = { data: null, house: '', day: 0, own: null, open: false, err: '' };
function boxCard() { return '<div id="bx">' + boxFold() + '</div>'; }
function boxFold() {
  var B = BOX.data && BOX.house === S.house ? BOX.data : null, t = 'Svarta lådan', w = BOX.err ? esc(BOX.err) : 'Hämtar …';
  if (!B) return fold('box', t, t, w, function () { return '<p class="mut">' + w + '</p>'; });
  return fold('box', t + ' <span class="pill ' + (B.pause ? 'pe' : B.sure ? 'pc' : 'pn') + '" style="margin-left:4px">' + (B.pause ? 'Pausad: manuellt läge' : B.sure ? 'Inlärd' : 'Osäkert') + '</span>', t, esc(boxLine(B)), boxHtml, false, !B.rest && ((B.notes || []).length > 0 || boxLims(B) !== ''));
}
/* Raden när lådan är stängd. */
function boxLine(B) {
  if (B.pause) return 'Pausad: manuellt läge';
  if (B.rest) return 'Vilar över sommaren';
  if (B.cool) return 'Räknar bara på värme';
  if (!B.today) return 'Historiken flyttas';
  var D = B.days || [], y = D.filter(function (d) { return d.d === dAdd(B.today, -1); }), l = B.set.lv, o = boxSum(y, l), k = Math.round(o.save / 100);
  if (o.n) return 'Läge ' + l + ': ' + (k > 0 ? k + ' kr sparat igår' : k < 0 ? 'du var ' + -k + ' kr bättre igår' : 'lika igår') + (B.sure ? '' : ', osäkert');
  if (!D.some(function (d) { return !d.c && d.lv.length; })) return (B.nd || 0) < 14 ? 'Lär sig, dag ' + ((B.nd || 0) + 1) + ' av 14' : 'Ingen jämförelse än';
  return y.length && y[0].c ? 'Igår räknas inte: ' + y[0].c.charAt(0).toLowerCase() + y[0].c.slice(1) : 'Igår är inte räknat än';
}
/* Varningar när läget går utanför temperaturerna där någon brukar trycka på Jag fryser eller Jag svettas. */
function boxLims(B) {
  var l = B.set.lv, lo = B.base - l, hi = B.base + l, h = '';
  if (B.cold && l && lo < B.cold[0]) h += '<div class="banner" style="margin:8px 0">Läge ' + l + ' får gå ner till ' + n1(lo) + '°. Du brukar trycka på Jag fryser vid ' + n1(B.cold[0]) + '° (' + B.cold[1] + (B.cold[1] === 1 ? ' gång' : ' gånger') + ').</div>';
  if (B.hot && l && hi > B.hot[0]) h += '<div class="banner" style="margin:8px 0">Läge ' + l + ' får gå upp till ' + n1(hi) + '°. Du brukar trycka på Jag svettas vid ' + n1(B.hot[0]) + '° (' + B.hot[1] + (B.hot[1] === 1 ? ' gång' : ' gånger') + ').</div>';
  return h;
}
function boxLoad() {
  var h = S.house; if (BOX.house !== h) { BOX.data = null; BOX.house = h; BOX.day = 0; BOX.own = null; BOX.open = false; BOX.err = ''; }
  call('box').then(function (d) { if (S.house !== h) return; BOX.data = d; BOX.err = ''; if (!BOX.open) BOX.own = null; boxDraw(); })
    .catch(function (e) { if (S.house !== h) return; BOX.err = e.message; if (!BOX.data) boxDraw(); });
}
function boxDraw() {
  var el = $('bx'); if (!el || S.tab !== 'history') return; var y = window.scrollY;
  try { el.outerHTML = boxCard(); if (BOX.data && OPEN && OPEN.box) boxGraphs(); } catch (e) { $('bx').innerHTML = '<div class="card"><h2>Svarta lådan</h2><p class="mut">Kunde inte visas: ' + esc(e.message) + '</p></div>'; }
  window.scrollTo(0, y);
}
function n1(v, d) { return v === null || v === undefined ? '–' : v.toFixed(d === undefined ? 1 : d).replace('.', ',').replace('-', '−'); }
function boxSum(list, l) {
  var o = { n: 0, save: 0, me: 0, mt: 0, bt: 0, ml: 99, bl: 99 };
  list.forEach(function (d) { if (d.c || !d.lv.length) return; var v = d.lv[l]; o.n++; o.save += v[0]; o.me += d.me[0]; o.mt += d.me[1]; o.bt += v[1]; o.ml = Math.min(o.ml, d.me[2]); o.bl = Math.min(o.bl, v[2]); });
  return o;
}
function boxKr(o) {
  var k = Math.round(o.save / 100), m = Math.ceil(Math.abs(o.me) * 0.06 / 100), pm = ' <span class="mut small">±' + m + '</span>';
  if (k === 0) return 'Lika' + pm;
  return k > 0 ? '<b style="color:var(--cheap)">' + k + ' kr</b>' + pm : 'Du var <b>' + -k + ' kr</b> bättre' + pm;
}
function boxWarm(o) {   // olika värme inne gör kronorna svåra att jämföra
  var d = o.n ? (o.bt - o.mt) / o.n : 0; if (Math.abs(d) < 0.25) return '';
  return '<p class="small" style="margin:8px 0">Den höll <b>' + n1(Math.abs(d)) + '° ' + (d > 0 ? 'varmare' : 'svalare') + '</b> än du i snitt under säsongen' + (d > 0 ? ', och det kostar. Därför kan du ha varit billigare utan att ha värmt smartare.' : '.') + '</p>';
}
function boxSeasonOf(k) { var m = +k.slice(5, 7), y = +k.slice(0, 4); return m >= 9 ? y : y - 1; }
function boxHtml() {
  var B = BOX.data, s = B.set, l = s.lv, D = B.days || [], T = B.today, yd = T ? dAdd(T, -1) : '', h;
  h = '<p class="mut small" style="margin:0 0 8px">Tittar på och räknar. Den styr aldrig pumpen.</p>' + (B.pause ? '<p class="small" style="margin:0 0 8px">Startar igen av sig själv när du byter läge och börjar lära sig efter 12 timmar.</p>' : '') + (B.notes || []).map(function (n) { return '<div class="banner" style="margin:0 0 10px">' + esc(n) + '</div>'; }).join('');
  // 1. Besparing
  h += '<h3 class="bxh">Så mycket kunde du ha sparat</h3><div class="mut small" style="margin-bottom:4px">Läge: så många grader den får svänga upp och ner</div>' +
    '<div class="seg" style="grid-template-columns:repeat(6,1fr)">' + [0, 1, 2, 3, 4, 5].map(function (i) { return '<button class="' + (i === l ? 'on' : '') + '" onclick="boxLv(' + i + ')">' + i + '</button>'; }).join('') + '</div>';
  var P = [['Igår', D.filter(function (d) { return d.d === yd; })], ['7 dygn', D.filter(function (d) { return T && d.d >= dAdd(T, -7); })], ['Månaden', D.filter(function (d) { return T && d.d.slice(0, 7) === yd.slice(0, 7); })], ['Säsongen', D.filter(function (d) { return T && boxSeasonOf(d.d) === boxSeasonOf(yd); })]];
  if (!D.some(function (d) { return !d.c; })) h += '<p class="mut">Visas när ett helt dygn har gått med en färdig plan. Planen görs när morgondagens elpris är klart, oftast strax efter kl. 13.</p>';
  else {
    h += '<table class="tbl bxt"><tr><th></th><th>Kronor</th><th>Snitt<br>du / den</th><th>Lägst<br>du / den</th></tr>' + P.map(function (p) {
      var o = boxSum(p[1], l); if (!o.n) return '<tr><td>' + p[0] + '</td><td class="mut" colspan="3">' + (p[1][0] && p[1][0].c ? 'Räknas inte: ' + esc(p[1][0].c.charAt(0).toLowerCase() + p[1][0].c.slice(1)) : 'Inget räknat än') + '</td></tr>';
      return '<tr><td>' + p[0] + '</td><td>' + boxKr(o) + '</td><td>' + n1(o.mt / o.n) + ' / ' + n1(o.bt / o.n) + '</td><td>' + n1(o.ml) + ' / ' + n1(o.bl) + '</td></tr>';
    }).join('') + '</table>' + boxWarm(boxSum(P[3][1], l)) + '<p class="mut small">' + (B.sure ? '' : s.tank ? '<b>Osäkert:</b> med ackumulatortank blev felet för stort i test, så kronorna är bara en fingervisning. ' : '<b>Osäkert</b> tills den lärt av 14 dygn och gissar innetemperaturen 12 timmar fram på 0,5 grader när. ') +
      '± är felet i test på simulerade hus, eftersom lådan inte ser din verkliga förbrukning. Har huset mer eller mindre värme kvar än hos dig räknas det med.</p>';
  }
  h += boxLims(B);
  // 2. Igår
  var V = boxDays(); if (BOX.day >= V.length) BOX.day = 0;
  if (V.length) {
    var d = V[V.length - 1 - BOX.day];
    h += '<div class="fsh bxh"><h3>' + (d.d === yd ? 'Igår' : esc(dDay(d.d))) + ': du och den</h3><div class="fsn"><button class="sec ar" aria-label="Dygnet före"' + (BOX.day >= V.length - 1 ? ' disabled' : '') + ' onclick="boxDay(1)">‹</button><button class="sec ar" aria-label="Dygnet efter"' + (BOX.day ? '' : ' disabled') + ' onclick="boxDay(-1)">›</button></div></div>' +
      '<div class="fctip" id="bxt1">' + (d.c ? 'Räknas inte: ' + esc(d.c.charAt(0).toLowerCase() + d.c.slice(1)) + '.' : 'Läge ' + l + ': ' + boxKr(boxSum([d], l))) + '</div><div id="bxg1" class="bxg"></div>' +
      '<div class="legend"><span><i style="background:var(--acc)"></i>Du</span>' + (d.x.b.length ? '<span><i style="background:var(--gs)"></i>Den</span>' : '') + '<span><i style="background:var(--norm)"></i>Elpris + elnät</span></div>';
  }
  // 3. Planen
  h += '<h3 class="bxh">Planen framåt</h3>';
  if (B.plan) h += '<p class="bxs">' + esc(B.plan.txt[l]) + '</p><div class="fctip" id="bxt2"></div><div id="bxg2" class="bxg"></div><div class="legend"><span><i style="background:var(--gs)"></i>Dens innetemperatur</span><span><i style="background:var(--norm)"></i>Elpris + elnät</span></div>' +
    '<p class="mut small">Gjord ' + fmtDT(B.plan.at) + '. Timmar som har börjat ändras aldrig.</p>';
  else h += '<p class="mut">' + (B.pause ? 'Ingen plan när pumpen körs manuellt.' : 'Ingen plan just nu. Den görs när morgondagens elpris är klart.') + '</p>';
  // 4. Det den har lärt sig
  h += '<h3 class="bxh">Det här har den lärt sig</h3>'; var F = B.facts;
  if (s.tank) h += boxTank(B);
  if (!F) h += '<p class="mut">Inget än. Den lär sig varje natt.</p>';
  else {
    var li = function (a, b) { return '<li><span>' + a + '</span><b>' + b + '</b></li>'; }, tx = F.wx ? 'nu, ' + n1(F.to) + '° ute' : 'vid 0° ute';
    h += '<ul class="list bxl">' + li('Huset svalnar på 8 timmar<br><small>pumpen av, 0° ute</small>', n1(F.cool) + '°') + li('En grad varmare tar<br><small>full effekt, ' + tx + '</small>', F.up === null ? 'klarar det inte' : F.up < 1 ? Math.max(5, Math.round(F.up * 12) * 5) + ' min' : n1(F.up) + ' tim') +
      li('Värmebehov<br><small>' + tx + (s.tank && (!B.low || B.low.few) ? ', startvärde' : '') + '</small>', n1(F.need) + ' kW') + li('COP nu / vid full effekt<br><small>från databladet</small>', n1(F.cop) + ' / ' + n1(F.copFull)) +
      li('Dygn den lärt av', B.nd) + li('Gissar 12 timmar fram', B.rms === null ? '–' : '±' + n1(B.rms, B.rms < 0.95 ? 2 : 1) + '°') +
      (B.cold ? li('Du trycker Jag fryser vid', n1(B.cold[0]) + '°') : '') + (B.hot ? li('Du trycker Jag svettas vid', n1(B.hot[0]) + '°') : '') + '</ul>';
    var sk = Object.keys(B.sk || {});
    if (sk.length) h += '<details class="bxd"><summary>Timmar den hoppat över, senaste 14 dygnen</summary><ul class="list bxl">' + sk.map(function (k) { return li(esc(B.why[k] || k), B.sk[k] + ' tim'); }).join('') + '</ul>' +
      '<p class="mut small">Senast: ' + (B.spans || []).slice(0, 6).map(function (x) { return esc(dDay(dayK(x[0] * 36e5))) + ' ' + hh(x[0] * 36e5) + '–' + hh((x[0] + x[1]) * 36e5) + ' (' + { off: 'pumpen av', away: 'Borta/Av', gone: 'mätning saknas', wx: 'väder saknas', hot: 'varmare', cold: 'kallare', man: 'manuellt läge', wait: 'efter manuellt läge', sun: 'soldata saknas' }[x[2]] + ')'; }).join(', ') + '</p></details>';
  }
  if (B.saved) h += '<p class="mut small">Historik sparas varje timme 1 september–31 maj' + (B.since ? ', hittills från ' + esc(dFmt(B.since, { day: 'numeric', month: 'long', year: 'numeric' })) : '') + '.' + (B.saved.size ? ' Tar ' + Math.max(1, Math.round(B.saved.size / 1000)) + ' kB av 500.' : '') + '</p>';
  var sm = '<a href="https://www.smhi.se/data/om-smhis-data/villkor-for-anvandning" target="_blank">SMHI</a>, bearbetat', om = '<a href="https://open-meteo.com/" target="_blank">Open-Meteo</a>';
  if (B.src) h += '<p class="mut small">Väder från ' + (B.src === 'SMHI' ? sm : B.src === 'båda' ? sm + ', och ' + om : om) + ' (CC BY 4.0).</p>';
  h += '<button class="sec full" onclick="boxOpen()">' + (BOX.open ? 'Stäng inställningar' : 'Lådans inställningar') + '</button>' + (BOX.open ? boxForm() : '');
  return h;
}
function boxTank(B) {
  var x = B.xp, h = '<p class="bxs">Extra värme nu: ' + (B.xnow === undefined || !x || x.n < 14 ? 'vet inte än' : B.xnow < 0.3 ? 'ingen eller lite' : 'ungefär ' + n1(B.xnow) + ' kW') + '</p>', t = 'Lådan behöver 14 dygn för att se vilka tider den brukar komma.';
  if (x && x.n >= 14) {
    var top = Math.max.apply(null, x.m), on = x.m.map(function (v) { return v >= Math.max(0.4, top * 0.6); }), sp = [], i, j;
    if (top < 0.4) t = 'Den ser ingen extra värme som brukar komma vissa tider.';
    else if (on.every(Boolean)) t = 'Kommer oftast hela dygnet, ungefär ' + n1(Math.min.apply(null, x.m)) + '–' + n1(top) + ' kW.';
    else { for (i = 0; i < 24; i++) if (on[i] && !on[(i + 23) % 24]) { for (j = i; on[(j + 1) % 24]; j++); sp.push(pad2(i) + '–' + pad2((j + 1) % 24)); } t = 'Kommer oftast kl. ' + sp.join(' och ') + ', ungefär ' + n1(top) + ' kW som mest.'; }
  }
  h += '<p class="mut small" style="margin:0 0 8px">' + t + '</p>';
  if (!B.low || B.low.few) h += '<p class="small" style="margin:0 0 8px"><b>Osäkert: för få dygn utan eldning.</b> Värmebehovet står kvar på ett startvärde.</p>';
  return h;
}
function boxDays() { return (BOX.data.days || []).filter(function (d) { return d.x; }); }
function boxDay(n) { BOX.day = Math.max(0, BOX.day + n); boxDraw(); }
function boxLv(l) { if (BOX.data.set.lv === l) return; BOX.data.set.lv = l; boxDraw(); call('saveBox', { lv: l }).catch(function (e) { toast(e.message); }); }
function boxOpen() { BOX.open = !BOX.open; BOX.own = BOX.open ? BOX.data.set.own.map(function (o) { return o.slice(); }) : null; boxDraw(); }
function boxForm() {
  var s = BOX.data.set, h = '<h3 class="bxh">Tider med egna gränser</h3><p class="mut small" style="margin:0">Gränser, inte order: är elen billigast då får den värma mer, upp till Högst.</p>';
  BOX.own.forEach(function (o, i) {
    h += '<div class="bxo"><div class="row"><div><label>Från</label>' + hourSel('bo_a' + i, o[0]) + '</div><div><label>Till</label>' + hourSel('bo_b' + i, o[1]) + '</div></div><div class="row"><div>' + numField('bo_c' + i, 'Lägst (°)', o[2]) + '</div><div>' + numField('bo_d' + i, 'Högst (°)', o[3]) + '</div></div><button class="ghost" onclick="boxOwn(' + i + ')">Ta bort tiden</button></div>';
  });
  if (BOX.own.length < 3) h += '<button class="ghost" onclick="boxOwn(-1)">+ Lägg till tid</button>';
  return h + '<label>Pump</label><select id="bo_p">' + BOX.data.pumps.map(function (p) { return '<option value="' + p[0] + '"' + (p[0] === s.pump ? ' selected' : '') + '>' + esc(p[1]) + '</option>'; }).join('') + '</select>' +
    numField('bo_g', 'Elnät och elskatt (öre per kWh, inkl. moms)', s.grid, 1) +
    chk('bo_t', s.tank, 'Eldar med ackumulatortank') + '<p class="mut small" style="margin:4px 0 0">Lådan uppskattar då själv hur mycket extra värme huset får.</p>' +
    '<label>Ort (för väder)</label><input id="bo_o" value="' + esc(s.ort) + '" placeholder="' + (BOX.data.place === 'från Sensibo' ? 'Hämtas från Sensibo' : 'Till exempel Nynäshamn') + '">' +
    '<button class="full" onclick="boxSave(this)">Spara</button><button class="danger full" onclick="boxReset(this)">Börja om inlärningen</button>';
}
function boxRead() { BOX.own = BOX.own.map(function (o, i) { return [+val('bo_a' + i), +val('bo_b' + i), val('bo_c' + i), val('bo_d' + i)]; }); }
function boxOwn(i) {
  boxRead(); var k = { p: val('bo_p'), g: val('bo_g'), o: val('bo_o'), t: $('bo_t').checked };
  if (i < 0) BOX.own.push([22, 6, 18, 22]); else BOX.own.splice(i, 1);
  boxDraw(); $('bo_p').value = k.p; $('bo_g').value = k.g; $('bo_o').value = k.o; $('bo_t').checked = k.t;
}
function boxSave(btn) {
  boxRead(); busy(btn, call('saveBox', { own: BOX.own, pump: val('bo_p'), grid: val('bo_g'), ort: val('bo_o'), tank: $('bo_t').checked }), 'Sparat för ' + houseName()).then(function (d) { BOX.data = d; BOX.open = false; boxDraw(); }).catch(function () {});
}
function boxReset(btn) {
  if (!confirm('Börja om inlärningen för ' + houseName() + '? Historiken och tidigare dygn finns kvar.')) return;
  busy(btn, call('saveBox', { reset: 1 }), 'Inlärningen börjar om').then(function (d) { BOX.data = d; BOX.open = false; boxDraw(); }).catch(function () {});
}
/* Temperatur överst och pris under, samma tidslinje. o: { el, tip, h0, n, me, box, p, hh(i) } */
function boxGraph(o) {
  var el = $(o.el); if (!el) return; var W = el.clientWidth || 300, H = 200, L = 30, R = 6, T = 8, h1 = 112, y2 = 138, h2 = 40, iw = W - L - R, n = o.n, all = (o.me || []).concat(o.box || []).filter(function (v) { return v !== null; }), g = '';
  if (!all.length) { el.innerHTML = '<p class="mut">Mätningar saknas det här dygnet.</p>'; return; }
  var lo = Math.floor(Math.min.apply(null, all) / 10 - 0.2), hi = Math.ceil(Math.max.apply(null, all) / 10 + 0.2), st = hi - lo > 5 ? 2 : 1, ps = o.p.filter(function (v) { return v !== null; }), pm = ps.length ? Math.max.apply(null, ps.concat([50])) : 100, bw = iw / n;
  var X = function (i) { return L + (i + 0.5) * bw; }, Y = function (v) { return T + (hi - v / 10) / (hi - lo) * h1; };
  for (var t = lo; t <= hi; t += st) g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(t * 10) + '" y2="' + Y(t * 10) + '" stroke="var(--line)"/><text x="' + (L - 5) + '" y="' + (Y(t * 10) + 4) + '" text-anchor="end">' + t + '°</text>';
  g += '<text x="' + (L - 5) + '" y="' + (y2 + 9) + '" text-anchor="end">' + n1(pm / 100) + '</text><text x="' + (L - 5) + '" y="' + (y2 + h2) + '" text-anchor="end">0</text>';
  o.p.forEach(function (v, i) { if (v === null) return; var b = Math.max(1, Math.max(0, v) / pm * h2); g += '<rect x="' + (L + i * bw + 0.75).toFixed(1) + '" y="' + (y2 + h2 - b).toFixed(1) + '" width="' + Math.max(1, bw - 1.5).toFixed(1) + '" height="' + b.toFixed(1) + '" rx="1.5" fill="var(--norm)"/>'; });
  var line = function (a, c) { var p = '', on = false; a.forEach(function (v, i) { if (v === null) { on = false; return; } p += (on ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1); on = true; }); return '<path d="' + p + '" fill="none" stroke="' + c + '" stroke-width="2.25" stroke-linejoin="round" stroke-linecap="round"/>'; };
  if (o.me) g += line(o.me, 'var(--acc)'); if (o.box && o.box.length) g += line(o.box, 'var(--gs)');
  for (var i = 0; i < n; i++) if (o.hh(i) % 6 === 0) g += '<text x="' + Math.min(W - 14, Math.max(L, L + i * bw)).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle">' + pad2(o.hh(i)) + '</text>';
  g += '<line id="' + o.el + 'c" y1="' + T + '" y2="' + (y2 + h2) + '" stroke="var(--fg)" style="display:none"/>';
  el.innerHTML = '<svg width="' + W + '" height="' + H + '" style="display:block;font-size:12px;fill:var(--mut)" role="img" aria-label="Innetemperatur och elpris per timme">' + g + '</svg>';
  el.onpointerdown = el.onpointermove = function (e) {
    var k = Math.floor((e.clientX - el.getBoundingClientRect().left - L) / bw); if (k < 0 || k >= n) return; var c = $(o.el + 'c'); c.style.display = ''; c.setAttribute('x1', X(k)); c.setAttribute('x2', X(k));
    $(o.tip).innerHTML = 'Kl. ' + pad2(o.hh(k)) + ': ' + (o.me ? 'du <b>' + (o.me[k] === null ? '–' : n1(o.me[k] / 10) + '°') + '</b>, ' : '') + (o.box && o.box.length ? 'den <b>' + n1(o.box[k] / 10) + '°</b>, ' : '') + '<b>' + (o.p[k] === null ? '–' : krs(o.p[k])) + '</b> kr/kWh';
  };
}
function boxGraphs() {
  var B = BOX.data, l = B.set.lv, V = boxDays(), d = V[V.length - 1 - BOX.day], P = B.plan;
  if (d) { var k0 = d.x.t.length; boxGraph({ el: 'bxg1', tip: 'bxt1', n: k0, me: d.x.t, box: d.x.b[l] || null, p: d.x.p, hh: function (i) { return k0 === 24 ? i : k0 === 23 ? (i < 2 ? i : i + 1) : (i < 3 ? i : i - 1); } }); }
  if (P) boxGraph({ el: 'bxg2', tip: 'bxt2', n: P.n, box: P.t[l], p: P.pr, hh: function (i) { return +hh((P.h0 + i) * 36e5); } });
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
    '<p class="mut small">En mätpunkt sparas var 15:e minut. Den här grafen visar 3 dygn.</p>' + boxCard();
  render(h, true);
  if (BOX.data && BOX.house === S.house && OPEN && OPEN.box) boxGraphs(); boxLoad();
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
window.addEventListener('resize', function () { if (S.tab === 'history' && HIST.data) drawHist(); if (S.tab === 'history' && BOX.data && $('bxg2')) boxGraphs(); });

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
  h += chgCard(st);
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
  render(h, true);
  if (st.fc && st.fc.v3 && st.fc.K) {
    if (FCH.house && FCH.house !== st.house) FO = { s: 0, m1: 0, m2: 0, m3: 0, m4: 0 };
    FS.forEach(function (f) { if (FO[f[0]]) fsLoad(); fsDraw(f[0]); });
  }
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
  if (fc.v3) return fc3Cards(fc);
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

/* ---------- SE3: laddråd, fyra grafer och uppföljning (2.8.0). Visas bara – styr aldrig pumpen. ---------- */
var FS = [['s', 'Sammanvägd'], ['m1', 'Modell 1'], ['m2', 'Modell 2'], ['m3', 'Modell 3 (öppen)'], ['m4', 'Modell 4 (Chronos)']];
var FO = { s: 0, m1: 0, m2: 0, m3: 0, m4: 0 };                 // så många dygn bakåt varje graf är bläddrad (0 = startläget)
var FSEL = {};                                          // vald timme i varje graf: { d: dag, h: timme }
var FCH = { key: '', house: '', data: null, busy: false, err: '' };   // historiken hämtas först när någon bläddrar bakåt
function dMs(k) { return Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)); }
function dAdd(k, n) { return new Date(dMs(k) + n * 864e5).toISOString().slice(0, 10); }
function dDiff(a, b) { return Math.round((dMs(b) - dMs(a)) / 864e5); }
function dFmt(k, o) { o.timeZone = 'UTC'; return new Date(dMs(k) + 432e5).toLocaleDateString('sv-SE', o).replace(/\./g, ''); }
function krp(v) { return krs(v).replace('-', '−'); }
function dDay(k) { return dFmt(k, { weekday: 'short' }) + ' ' + dFmt(k, { day: 'numeric', month: 'short' }); }
function hNow() { return +new Date().toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Stockholm' }).slice(0, 2); }
function hSpan(h) { return 'kl. ' + pad2(h) + '–' + pad2(h + 1); }
function fsIdx(key) { for (var i = 0; i < FS.length; i++) if (FS[i][0] === key) return i; }
function fsMax() { var d = FCH.data && FCH.data.days, m = 60; if (d) Object.keys(d).forEach(function (k) { if (d[k].g) m = Math.max(m, dDiff(k, dayK(Date.now()))); }); return m; }

/* Dygnen en graf visar: d dag, a verkligt pris, g gissat pris, t 0 testat bakåt / 1 skarpt / 2 gissningen just nu, at när den gjordes, lo–hi osäkerhet. */
function fsWin(key, off) {
  var fc = S.st.fc, hist = off ? FCH.data : null, out = [], t0 = dayK(Date.now()), q = fsIdx(key);
  for (var i = 0; i < 7; i++) {
    var d = dAdd(t0, i - off), H = hist && hist.days[d], x = { d: d, a: fc.known[d] || (H && H.a) || null, g: null };
    if (x.a) { if (H && H.g) { x.at = H.g[0]; x.t = H.g[1]; x.g = H.g[2 + q] || null; } }
    else if (fc.p[key] && fc.p[key][d]) {
      x.g = fc.p[key][d]; x.t = 2; x.at = fc.at / 60000;
      var b = fc.band && fc.band[key], l = Math.min(6, Math.max(1, dDiff(fc.K, d)));
      if (b) {
        var edge = function (s) { return x.g.map(function (v, h) { return (fc.scale * Math.sinh(Math.asinh((v / fc.vk - fc.mk) / fc.scale) + s * b[(l - 1) * 6 + (h >> 2)] / 1000) + fc.mk) * fc.vk; }); };
        x.lo = edge(-1); x.hi = edge(1);
      }
    }
    x.h0 = off || i ? 0 : hNow();   // startläget: bara timmar som är kvar idag
    out.push(x);
  }
  return out;
}
/* Skalan räknas på alla modellerna, så att graferna har samma y-axel när de visar samma dygn. */
function fsGeo(off) {
  var lo = Infinity, hi = -Infinity;
  FS.forEach(function (f) {
    fsWin(f[0], off).forEach(function (x) {
      [x.a, x.g, x.lo, x.hi].forEach(function (s) { if (s) for (var h = x.h0; h < 24; h++) { lo = Math.min(lo, s[h]); hi = Math.max(hi, s[h]); } });
    });
  });
  if (lo === Infinity) return null;
  var step = [5, 10, 20, 25, 50, 100, 200, 500].filter(function (s) { return Math.ceil(hi / s) - Math.floor(lo / s) <= 7; })[0] || 1000;
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step; if (hi <= lo) hi = lo + step;
  var W = 340, H = 214, L = 34, R = 4, T = 16, B = 32, i0 = off ? 0 : hNow();
  return { W: W, H: H, L: L, R: R, T: T, B: B, step: step, lo: lo, hi: hi, i0: i0,
    X: function (i) { return L + (i - i0) / (168 - i0) * (W - L - R); }, Y: function (v) { return T + (hi - v) / (hi - lo) * (H - T - B); } };
}
function fsSvg(key) {
  var off = FO[key], g = fsGeo(off), w = fsWin(key, off), s = '', sel = FSEL[key], t0 = dayK(Date.now()), bot;
  if (!g) return '<p class="mut">Inga priser än.</p>';
  bot = g.H - g.B;
  var pt = function (i, v) { return g.X(i + 0.5).toFixed(1) + ' ' + g.Y(v).toFixed(1); };
  var path = function (a, c, wd, dash) { return a.length ? '<path d="M' + a.map(function (q) { return pt(q[0], q[1]); }).join('L') + '" fill="none" stroke="' + c + '" stroke-width="' + wd + '" stroke-linejoin="round"' + (dash ? ' stroke-dasharray="' + dash + '"' : '') + '/>' : ''; };
  if (sel && off) w.forEach(function (x, i) { if (x.d === sel.d) s += '<rect x="' + g.X(i * 24) + '" y="' + g.T + '" width="' + (g.X(24) - g.X(0)) + '" height="' + (bot - g.T) + '" fill="var(--bg)"/>'; });
  for (var v = g.lo; v <= g.hi + 0.01; v += g.step) s += '<line x1="' + g.L + '" x2="' + (g.W - g.R) + '" y1="' + g.Y(v) + '" y2="' + g.Y(v) + '" stroke="var(--line)"/><text x="' + (g.L - 4) + '" y="' + (g.Y(v) + 3.5) + '" text-anchor="end" font-size="10.5" fill="var(--mut)">' + krp(v) + '</text>';
  s += '<text x="0" y="8" font-size="9.5" fill="var(--mut)">kr/kWh</text>';
  var act = [], cur = [], old = '', up = [], dn = [], end = 0, last = null;
  w.forEach(function (x, i) {
    var a = Math.max(i * 24 + x.h0, g.i0), b = i * 24 + 24, m = (g.X(a) + g.X(b)) / 2, today = x.d === t0;
    if (a > g.i0) s += '<line x1="' + g.X(a) + '" x2="' + g.X(a) + '" y1="' + g.T + '" y2="' + bot + '" stroke="var(--line)"/>';
    if (b - a >= 5) s += '<text x="' + m + '" y="' + (bot + 14) + '" text-anchor="middle" font-size="10.5" fill="var(--' + (today ? 'fg' : 'mut') + ')"' + (today ? ' font-weight="700"' : '') + '>' + (today ? 'idag' : dFmt(x.d, { weekday: 'short' })) + '</text>' +
      '<text x="' + m + '" y="' + (bot + 27) + '" text-anchor="middle" font-size="10" fill="var(--mut)">' + (+x.d.slice(8)) + '/' + (+x.d.slice(5, 7)) + '</text>';
    if (!x.g && (!x.a || (off && FCH.data)) && b - a >= 12) s += '<text x="' + m + '" y="' + (bot - 6) + '" text-anchor="middle" font-size="9.5" fill="var(--mut)">saknas</text>';
    var one = [];
    for (var h = x.h0; h < 24; h++) {
      var n = i * 24 + h;
      if (x.a) { act.push([n, x.a[h]]); last = [n, x.a[h]]; end = b; if (x.g) one.push([n, x.g[h]]); }
      else if (x.g) {
        if (!cur.length && last) { cur.push(last); up.push(last); dn.push(last); }
        cur.push([n, x.g[h]]); if (x.lo) { up.push([n, x.hi[h]]); dn.push([n, x.lo[h]]); }
      }
    }
    old += path(one, x.t ? 'var(--gs)' : 'var(--gb)', 1.8, '4 3');
  });
  if (up.length > 1) s += '<path d="M' + up.concat(dn.reverse()).map(function (q) { return pt(q[0], q[1]); }).join('L') + 'Z" fill="var(--gs)" opacity=".15"/>';
  if (cur.length && end) s += '<line x1="' + g.X(end) + '" x2="' + g.X(end) + '" y1="' + g.T + '" y2="' + bot + '" stroke="var(--fg)" stroke-width="1.2" stroke-dasharray="2 2"/><text x="' + Math.min(g.X(end) + 3, g.W - 50) + '" y="' + (g.T - 5) + '" font-size="9.5" fill="var(--mut)">gissning →</text>';
  s += path(act, 'var(--acc)', 2) + old + path(cur, 'var(--gs)', 1.8, '4 3');
  var ti = dDiff(w[0].d, t0), tx = w[ti];
  if (tx && tx.a) s += '<circle cx="' + g.X(ti * 24 + hNow() + 0.5) + '" cy="' + g.Y(tx.a[hNow()]) + '" r="4" fill="var(--card)" stroke="var(--acc)" stroke-width="2"/>';
  if (sel) {
    var si = dDiff(w[0].d, sel.d), sx = w[si], cx = sx ? g.X(si * 24 + sel.h + 0.5) : 0;
    if (sx) {
      s += '<line x1="' + cx + '" x2="' + cx + '" y1="' + g.T + '" y2="' + bot + '" stroke="var(--fg)"/>';
      if (sx.g) s += '<circle cx="' + cx + '" cy="' + g.Y(sx.g[sel.h]) + '" r="4.5" fill="' + (sx.t ? 'var(--gs)' : 'var(--gb)') + '" stroke="var(--card)" stroke-width="2"/>';
      if (sx.a) s += '<circle cx="' + cx + '" cy="' + g.Y(sx.a[sel.h]) + '" r="4.5" fill="var(--acc)" stroke="var(--card)" stroke-width="2"/>';
    }
  }
  var ev = function (e, a) { return ' ' + e + '="fsTouch(' + a + ',\'' + key + '\')"'; };
  return '<svg id="svg_' + key + '" viewBox="0 0 ' + g.W + ' ' + g.H + '" role="img" aria-label="' + FS[fsIdx(key)][1] + ', elpris per timme" style="width:100%;height:auto;touch-action:pan-y;display:block;cursor:crosshair;-webkit-user-select:none;user-select:none"' +
    ev('onpointerdown', 'event') + ' onpointermove="if(event.buttons||event.pointerType!==\'mouse\')fsTouch(event,\'' + key + '\')"' + ev('onclick', 'event') + ev('ontouchstart', 'event.touches[0]') + ev('ontouchmove', 'event.touches[0]') + '>' + s +
    '<rect x="' + g.L + '" y="0" width="' + (g.W - g.L - g.R) + '" height="' + g.H + '" fill="transparent"/></svg>';
}
/* Texten ovanför grafen. Alltid lika många rader, så att grafen inte hoppar när man trycker. */
function fsTip(key) {
  var off = FO[key], sel = FSEL[key], w = fsWin(key, off), k = function (v) { return '<b>' + krp(v) + '</b> kr'; };
  var x = sel && w.filter(function (q) { return q.d === sel.d; })[0];
  if (!x || (!x.a && !x.g)) {
    if (!off) return '<b>Kommande 7 dygn</b><br><span class="mut">Tryck på grafen för pris och tid.</span>';
    return '<b>' + dFmt(w[0].d, { day: 'numeric', month: 'short' }) + ' – ' + dFmt(w[6].d, { day: 'numeric', month: 'short' }) + '</b><br><span class="mut">' +
      (FCH.busy && !FCH.data ? 'Hämtar historiken …' : FCH.err ? esc(FCH.err) + ' Bläddra igen för nytt försök.' : 'Tryck på ett dygn för verkligt och gissat pris.<br>Håll inne ‹ för att bläddra fortare.') + '</span>';
  }
  var tag = off && x.a && x.g ? ' <span class="fst' + (x.t ? ' sk' : '') + '">' + (x.t ? 'skarpt' : 'testat bakåt') + '</span>' : '';
  var s = '<b>' + dDay(x.d) + ' ' + hSpan(sel.h) + '</b>' + tag + '<br>';
  if (!x.a) return s + 'Gissat ' + k(x.g[sel.h]) + ' <span class="mut">' + (x.lo ? '· troligen ' + krp(x.lo[sel.h]) + '–' + krp(x.hi[sel.h]) : '') + '</span>';
  s += 'Verkligt ' + k(x.a[sel.h]);
  if (!off) return s;
  if (!x.g) return s + '<br><span class="mut">' + (FCH.data ? 'Gissning saknas för det här dygnet.' : 'Hämtar historiken …') + '</span>';
  var e = 0; for (var h = 0; h < 24; h++) e += Math.abs(x.g[h] - x.a[h]) / 24;
  return s + ' · gissat ' + k(x.g[sel.h]) + '<br><span class="mut small">Gjord ' + dFmt(dayK(x.at * 60000), { day: 'numeric', month: 'short' }) + ' kl. ' + fmtT(x.at * 60000) + ' · dygnets medelfel ' + Math.round(e) + ' öre</span>';
}
function fsLegend(key) {
  var w = fsWin(key, FO[key]), has = function (t) { return w.some(function (x) { return x.g && x.t === t; }); };
  return '<span><i class="ln"></i>Verkligt pris</span>' + (has(0) ? '<span><i class="dash gb up"></i>Gissat, testat bakåt</span>' : '') + (has(1) ? '<span><i class="dash up"></i>Gissat, skarpt</span>' : '') +
    (has(2) ? (has(1) ? '' : '<span><i class="dash up"></i>Gissning</span>') + '<span><i style="background:var(--gs);opacity:.25"></i>Osäkerhet (80 %)</span>' : '');
}
function fsDraw(key) {
  if (!$('fs_' + key)) return;
  $('fs_' + key).innerHTML = fsSvg(key); $('tip_' + key).innerHTML = fsTip(key); $('tip_' + key).className = 'fst3' + (FO[key] ? ' b' : ''); $('leg_' + key).innerHTML = fsLegend(key);
  var b = $('nav_' + key).children; b[0].disabled = FO[key] >= fsMax(); b[1].disabled = b[2].disabled = !FO[key];
}
function fsTouch(ev, key) {
  var svg = $('svg_' + key), g = fsGeo(FO[key]); if (!svg || !g || !ev) return;
  var r = svg.getBoundingClientRect(), i = Math.floor(((ev.clientX - r.left) / r.width * g.W - g.L) / (g.W - g.L - g.R) * (168 - g.i0) + g.i0);
  i = Math.max(g.i0, Math.min(167, i));
  var d = dAdd(dayK(Date.now()), (i / 24 | 0) - FO[key]), h = i % 24, o = FSEL[key];
  if (o && o.d === d && o.h === h) return;
  FSEL[key] = { d: d, h: h }; fsDraw(key);
}
/* Knapparna: ett tryck = ett dygn. Hålls en pil inne bläddrar den vidare. */
var HOLD = { t: 0, on: false };
function fsHold(key, dir) { fsStop(); HOLD.on = false; HOLD.t = setTimeout(function rep() { HOLD.on = true; fsGo(key, dir); HOLD.t = setTimeout(rep, 140); }, 500); }
function fsStop() { clearTimeout(HOLD.t); HOLD.t = 0; }
['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'scroll', 'blur'].forEach(function (e) { window.addEventListener(e, fsStop, true); });
function fsTap(key, dir) { if (HOLD.on) { HOLD.on = false; return; } fsGo(key, dir); }
function fsGo(key, dir) {
  var n = dir ? Math.max(0, Math.min(fsMax(), FO[key] + dir)) : 0;
  if (n === FO[key]) return fsStop();
  FO[key] = n; FSEL[key] = null; if (n) fsLoad(); fsDraw(key);
}
/* Verkliga priser och låsta gissningar bakåt. Hämtas en gång, och på nytt när det kommit nya priser. */
function fsLoad() {
  var st = S.st, k = st.house + '|' + st.fc.at + '|' + st.fc.vk + '|' + st.fc.mk;
  if (FCH.key === k && (FCH.data || FCH.busy)) return;
  if (FCH.house !== st.house) FCH.data = null;
  FCH.key = k; FCH.house = st.house; FCH.busy = true; FCH.err = '';
  var all = function () { FS.forEach(function (f) { if (FO[f[0]]) fsDraw(f[0]); }); };
  call('fcHistory').then(function (r) { if (FCH.key === k) { FCH.data = r; FCH.busy = false; all(); } })
    .catch(function (e) { if (FCH.key === k) { FCH.key = ''; FCH.busy = false; FCH.err = e.message; all(); } });
}
function fsCard(f, extra, inner) {
  var key = f[0], b = function (dir, txt, lab) { return '<button class="sec' + (dir ? ' ar' : '') + '"' + (dir ? ' aria-label="' + lab + '" onpointerdown="fsHold(\'' + key + '\',' + dir + ')"' : '') + ' onclick="fsTap(\'' + key + '\',' + dir + ')">' + txt + '</button>'; };
  return '<div class="' + (inner ? 'foldg' : 'card') + '"><div class="fsh"><h2>' + f[1] + '</h2><div class="fsn" id="nav_' + key + '">' + b(1, '‹', 'Ett dygn bakåt') + b(0, 'Idag') + b(-1, '›', 'Ett dygn framåt') + '</div></div>' +
    '<div class="fst3" id="tip_' + key + '"></div><div id="fs_' + key + '"></div><div class="legend" id="leg_' + key + '" style="flex-wrap:wrap;row-gap:4px"></div>' + (extra || '') + '</div>';
}
function fcBusyTxt(fc) {
  if (!fc.busy) return '';
  return '<div class="banner ok">' + ((S.fcTry || 0) > 8 ? 'Det tar längre tid än vanligt att räkna fram gissningarna' + (fc.err || fc.fileErr ? ' (' + esc(fc.err || fc.fileErr) + ')' : '') + '. Nytt försök görs automatiskt var 5:e minut.'
    : '<span class="spin"></span> Räknar fram gissningarna … Det tar några sekunder och visas sedan av sig självt.') + '</div>';
}
function modelsTxt(fc) {
  var nm = { m1: '1', m2: '2', m3: '3', m4: '4' }, w = fc.why || {}, have = Object.keys(nm).filter(function (m) { return !w[m]; }), miss = Object.keys(nm).filter(function (m) { return w[m]; });
  var l = have.map(function (m) { return nm[m]; });
  return '<p style="margin:12px 0 0"><b>Med just nu:</b> ' + (l.length ? (l.length > 1 ? 'modell ' + l.slice(0, -1).join(', ') + ' och ' + l[l.length - 1] : 'bara modell ' + l[0]) : 'ingen modell') + '</p>' +
    miss.map(function (m) { return '<p class="mut small" style="margin:2px 0 0">Modell ' + nm[m] + ' är inte med: ' + esc(w[m]) + '.</p>'; }).join('');
}
function caKr(v, g) { return (g ? 'ca&nbsp;' : '') + krp(v) + '&nbsp;kr'; }
/* Rutans färg: mörkgrön (lägst) → mörkgul → mörkröd (högst), jämnt efter priset. Under 10 öre skillnad: grå. Vit text syns på alla. */
function priceCol(v, lo, hi) {
  if (hi - lo < 10) return '#4b5563';
  var C = [[21, 111, 54], [138, 98, 0], [170, 28, 28]], t = (v - lo) / (hi - lo) * 2, i = t < 1 ? 0 : 1;
  return 'rgb(' + C[i].map(function (a, j) { return Math.round(a + (C[i + 1][j] - a) * (t - i)); }).join(',') + ')';
}
function fc3Cards(fc) {
  var h = fcBusyTxt(fc);
  if (!fc.K || !Object.keys((fc.p || {}).s || {}).length) return h + '<div class="card"><h2>Gissat elpris</h2><p class="mut">' + esc(fc.err || 'Gissningen räknas fram inom 5 minuter') + '.' +
    (fc.fileErr ? ' Startfilen gick inte att hämta (' + esc(fc.fileErr) + ').' : '') + ' Nytt försök görs automatiskt.</p></div>';
  var x = modelsTxt(fc);
  if (fc.wxNote) x += '<div class="banner" style="margin:10px 0 0">' + esc(fc.wxNote) + '</div>';
  else if (fc.wxAt) x += '<p class="mut small" style="margin:8px 0 0">Väder från ' + esc(fc.wxAt.indexOf(' ') > 0 ? fc.wxAt.replace(' ', ' kl. ') : 'kl. ' + fc.wxAt) + '</p>';
  var bi = (fc.bias || {}).s || (fc.bias || {}).b;
  if (bi) x += biasTxt(bi[0], 'dygn 1, senaste ' + bi[1] + ' dygnen, ' + (fc.bias.s ? 'skarpt' : 'testat bakåt'));
  if (fc.cheapDay) {
    var cd = fc.cheapDay;
    x += '<p style="margin:14px 0 2px"><b>Troligen billigaste dygn</b></p><p style="margin:0">' +
      (cd.sure ? esc(dayName(cd.ms)) + ' <span class="mut">· snitt ' + krp(cd.avg) + ' kr/kWh</span>'
               : 'Osäkert <span class="mut">– ' + esc(dayName(cd.ms)) + ' (' + caKr(cd.avg, cd.g) + ') eller ' + esc(dayName(cd.alt).toLowerCase()) + ' (' + caKr(cd.altAvg, cd.altG) + '), skillnaden är mindre än det normala felet</span>') + '</p>';
  }
  if (fc.cheapHours && fc.cheapHours.length) {
    var av = fc.cheapHours.map(function (c) { return c.avg; }), lo = Math.min.apply(null, av), hi = Math.max.apply(null, av);
    x += '<p style="margin:14px 0 4px"><b>Billigaste 4 timmar</b></p><ul class="list cheaph">' + fc.cheapHours.map(function (c) {
      return '<li class="row between"><span>' + esc(dayName(c.ms)) + '</span><span><b>' + hoursTxt(c.h) + '</b></span><span class="chp"><b style="background:' + priceCol(c.avg, lo, hi) + '">' + caKr(c.avg, c.g) + '</b>' +
        (c.g ? '<small>' + (c.sure ? 'gissning' : 'osäkert') + '</small>' : '') + '</span></li>';
    }).join('') + '</ul>';
  }
  x += '<p class="mut small">Snittet av modellerna nedan, och det som alla råd bygger på. Räknas om när nya priser eller nytt väder kommer' + (fc.at ? ' (senast ' + fmtDT(fc.at) + ')' : '') + '. Gissningen styr aldrig pumpen.</p>';
  var cdy = fc.cheapDay, low = function (s) { return esc(s.charAt(0).toLowerCase() + s.slice(1)); }, line = 'Modeller och billigaste timmar';
  if (cdy) line = 'Billigast: ' + (cdy.sure ? (cdy.g ? 'troligen ' : '') + low(dayName(cdy.ms)) + ', ' + caKr(cdy.avg, cdy.g) : 'osäkert, ' + low(dayName(cdy.ms)) + ' eller ' + low(dayName(cdy.alt)));
  if (fc.old === 2) line = 'Osäkert: gammalt väder';
  h += fsCard(FS[0], fold('mer', 'Mer om gissningen', 'Mer om gissningen', line, function () { return x; }, true, !!fc.wxNote));
  h += fold('mod', 'De fyra modellerna', 'De fyra modellerna', 'Modell 1–4, var sin graf', function () { return modelCards(fc); });
  return h + perfCard(fc);
}
function modelCards(fc) {
  var h = '';
  var e = fc.eff || {}, sg = function (v, inv) { if (v == null) return '–'; var y = inv ? -v : v; return (y < 0 ? '−' : '+') + String(Math.abs(Math.round(y * 10) / 10)).replace('.', ','); }, w = fc.why || {};
  var no = function (m) { return w[m] ? '<p class="mut" style="margin:10px 0 0">' + (Object.keys(fc.p[m] || {}).length ? 'Inte med i Sammanvägd: ' : 'Saknas just nu: ') + esc(w[m]) + '.' + ((m === 'm3' || m === 'm4') && fc.openErr ? ' <span class="small">(' + esc(fc.openErr) + ')</span>' : '') + '</p>' : ''; };
  h += fsCard(FS[1], no('m1') + '<p class="mut small">Samma modell som i 2.7.2: dygnsmedel senaste 90 dygnen, dygnsform för vardag och helg, och väder.' +
    (fc.eff ? ' Inlärt just nu (öre/kWh i dygnets snitt, exkl. moms): 1° kallare i Stockholm ' + sg(e.tS, true) + ', 1 m/s mer vind i Göteborg/Karlstad ' + sg(e.wS) + ', i Sundsvall ' + sg(e.wN) + ', i Nordtyskland ' + sg(e.wDE) + ', helg eller röd dag ' + sg(e.off) + '.' : '') + '</p>', true);
  h += fsCard(FS[2], no('m2') + '<p class="mut small">Räknar varje timme för sig med priser, kalender, temperatur, vind och sol i Sverige, Danmark och Tyskland senaste 270 dygnen. Väder från <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo.com</a> (CC BY 4.0).</p>', true);
  h += fsCard(FS[3], no('m3') + '<p class="mut small">Källa: <a href="https://8bitcat.github.io/elprisprognos/" target="_blank" rel="noopener">8bitcat Elprisprognos</a> (CC BY 4.0), här justerad mot det senaste kända priset.' + (fc.open ? ' Prognosen gjordes ' + fmtDT(fc.open.at) + '.' : '') + '</p>', true);
  h += fsCard(FS[4], no('m4') + '<p class="mut small">Chronos-2 från Amazon, en färdigtränad AI för tidsserier. Räknas ut varje dag av <a href="https://8bitcat.github.io/elprisprognos/" target="_blank" rel="noopener">8bitcat Elprisprognos</a> (CC BY 4.0), här justerad mot det senaste kända priset.' + (fc.open ? ' Prognosen gjordes ' + fmtDT(fc.open.at) + '.' : '') + '</p>', true);
  return h;
}
function perfCard(fc) {
  var su = fc.sum || {}, N = S.fcN === 30 ? 1 : 0, line = 'Första siffran kommer om ett par dygn';
  [['s', 1, ''], ['b', 1, ' (testat bakåt)'], ['s', 0, ''], ['b', 0, ' (testat bakåt)']].some(function (q) {
    var r = su[q[0]] && su[q[0]].t[N][q[1]][0]; if (!r || r[4] < 3) return false;
    line = 'Fel ' + oreTxt(r[0]) + ' öre, ' + (q[1] ? '3' : '1') + ' dygn fram' + q[2]; return true;
  });
  return fold('perf', 'Så bra har den gissat', 'Så bra har den gissat', line, function () { return perfBody(fc); });
}
function perfBody(fc) {
  var L = S.fcLead || 1, li = { 1: 0, 3: 1, 5: 2 }[L], N = S.fcN === 30 ? 1 : 0, nm = ['Sammanvägd', 'Modell 1', 'Modell 2', 'Modell 3', 'Modell 4', 'Snitt 7 dygn'];
  var seg = function (n, list, on, set) { return '<div class="seg" style="grid-template-columns:repeat(' + n + ',1fr);margin-bottom:8px">' + list.map(function (q) { return '<button class="' + (q[0] === on ? 'on' : '') + '" onclick="S.' + set + '=' + q[0] + ';viewPrices()">' + q[1] + '</button>'; }).join('') + '</div>'; };
  var sgn = function (v) { var r = Math.round(v); return (r > 0 ? '+' : r < 0 ? '−' : '±') + Math.abs(r); };
  var tab = function (sum) {
    var T0 = sum.t[N][li], T = T0.slice(0, 4).concat([T0[5], T0[4]]), p = sum.p[N], mx = Math.max.apply(null, T.map(function (r) { return r ? r[4] : 0; }));
    if (!mx) return '<p class="mut small" style="margin:0">Inga jämförelser än för ' + L + ' dygn fram.</p>';
    var few = [3, 4].map(function (i) { var n = T[i] ? T[i][4] : 0; return n < mx ? ' Modell ' + i + ' saknades ' + (mx - n) + ' av dygnen, så dess siffror går inte att jämföra rakt av.' : ''; }).join('');
    return '<p class="mut small" style="margin:0 0 4px">' + (mx < 2 ? '1 dygn' : dFmt(p[0], { day: 'numeric', month: 'short' }) + ' – ' + dFmt(p[1], { day: 'numeric', month: 'short' }) + ', ' + mx + ' dygn') + '.' + few + '</p>' +
      '<table class="tbl"><tr><th></th><th>Fel</th><th>00–08</th><th>Medelfel</th><th>Träff</th></tr>' + T.map(function (r, i) {
        var b = i ? '' : 'b'; return '<tr class="' + b + '"><td>' + nm[i] + '</td>' + (r ? '<td>' + oreTxt(r[0]) + '</td><td>' + oreTxt(r[1]) + '</td><td>' + sgn(r[2]) + '</td><td>' + String(r[3].toFixed(1)).replace('.', ',') + '</td>' : '<td>–</td><td>–</td><td>–</td><td>–</td>') + '</tr>';
      }).join('') + '</table>';
  };
  var su = fc.sum || {};
  return seg(3, [[1, '1 dygn fram'], [3, '3 dygn'], [5, '5 dygn']], L, 'fcLead') + seg(2, [[14, 'Senaste 14'], [30, 'Senaste 30']], N ? 30 : 14, 'fcN') +
    '<h3 class="tag skarp">Skarpt</h3>' + (su.s ? tab(su.s) : '<p class="mut small" style="margin:0">Börjar räknas nu. Varje dag sparas gissningen när morgondagens pris kommer, och jämförs när facit finns. Första siffran kommer om ett par dygn.</p>') +
    '<h3 class="tag">Testat bakåt</h3>' + (su.b ? tab(su.b) : '<p class="mut small" style="margin:0">Hämtas …</p>') +
    '<p class="mut small" style="margin:10px 0 0">Fel = snittfel per timme i öre/kWh. 00–08 = samma sak på natten. Medelfel: + betyder att den gissat för högt, − för lågt. Träff = hur många av dygnets 4 billigaste timmar den pekade ut.</p>';
}
function biasTxt(v, what) {
  var r = Math.round(v);
  return '<p style="margin:10px 0 0"><b>Gissar just nu i snitt ' + (r === 0 ? 'rätt nivå' : Math.abs(r) + ' öre för ' + (r > 0 ? 'högt' : 'lågt')) + '</b> <span class="mut small">(' + esc(what) + ')</span></p>';
}
/* Efter en uppdatering räknas gissningarna fram direkt och visas utan omladdning. */
function fcStart() {
  var fc = S.st && S.st.fc;
  if (!fc || !fc.v3 || !fc.busy || S.fcRun || (S.fcTry || 0) > 8) return;
  S.fcRun = true; S.fcTry = (S.fcTry || 0) + 1;
  call('fcRun').catch(function () { return false; }).then(function (r) {
    setTimeout(function () {
      call('status', { v: BOOT.v || 1 }).then(function (st) { S.fcRun = false; S.st = st; if (S.tab === 'prices' && !S.guide && !S.chgEdit) viewPrices(); fcStart(); }).catch(function () { S.fcRun = false; });
    }, r ? 0 : 5000);
  });
}

/* ---------- Laddråd: i natt eller vänta? Bara råd, styr ingenting. ---------- */
function nightName(q, inTxt) { return q.now ? (inTxt ? 'i natt' : 'I natt') : (inTxt ? 'natten mot ' : 'Natten mot ') + new Date(q.m + 12 * 3600e3).toLocaleDateString('sv-SE', { weekday: 'long', timeZone: 'Europe/Stockholm' }); }
function hh(ms) { return fmtT(ms).slice(0, 2); }
function span(q) { var t = hh(q.t); return 'kl. ' + hh(q.s) + '–' + (t === '00' ? '24' : t); }
function krTxt(v) { return (v >= 10 ? String(Math.round(v)) : v.toFixed(1).replace('.0', '').replace('.', ',')) + '&nbsp;kr'; }
function chgCard(st) {
  var c = st.fc && st.fc.chg; if (!c) return '';
  var q = c.i >= 0 ? c.nights[c.i] : null, t = 'Ladda bilen', s = st.fc.busy ? 'Räknar …' : 'Elpris saknas just nu';
  if (q) {
    var a = chgAlt(c), small = c.diff !== null && c.diff < 5, d = Math.round(c.diff || 0);
    t = small ? 'Ladda när det passar' : 'Ladda ' + esc(nightName(q, 1)) + ' ' + span(q);
    s = small ? 'Bara ' + d + ' öre skiljer mellan nätterna' : (q.g ? 'ca ' : '') + krp(q.p) + ' kr' + (c.diff !== null && a ? ', ' + d + ' öre billigare än ' + esc(nightName(a, 1)) : '');
  }
  return fold('chg', 'Ladda bilen – i natt eller vänta?', t, s, function () { return chgBody(st); });
}
function chgAlt(c) { return c.i ? c.nights[0] : c.sure ? c.nights[c.sure[3]] : c.nights.slice(1).filter(function (x) { return x.p !== null; }).sort(function (a, b) { return a.p - b.p; })[0]; }
function chgBody(st) {
  var c = st.fc && st.fc.chg, cf = st.cfg; if (!c) return '';
  var h = '', q = c.i >= 0 ? c.nights[c.i] : null, small = c.diff !== null && c.diff < 5, d = c.diff === null ? 0 : Math.round(c.diff);
  if (S.chgEdit) return h + chgForm(cf) + '<div class="row"><button class="sec full" onclick="S.chgEdit=false;viewPrices()">Avbryt</button><button class="full" onclick="saveChg(this)">Spara</button></div>';
  if (!q) h += '<p>' + (st.fc.busy ? '<span class="spin"></span> Räknar …' : 'Elpris för ' + esc(c.nights.length ? nightName(c.nights[0], 1) : 'i natt') + ' saknas just nu. Rådet kommer när priset finns.') + '</p>';
  else {
    var alt = chgAlt(c);
    h += '<p class="adv">' + (small ? 'Spelar ingen roll, ladda när det passar' : c.i ? 'Vänta till ' + esc(nightName(q, 1)) + ', ' + span(q) : 'Ladda ' + esc(nightName(q, 1)) + (q.now ? ' ' : ', ') + span(q)) + '</p>';
    if (c.diff !== null && alt) h += '<p style="margin:0">' + (small ? 'Bara ' + d + ' öre/kWh skiljer mellan nätterna, ungefär ' + krTxt(c.kr) + '.' : '<b>' + d + ' öre/kWh</b> billigare än ' + esc(nightName(alt, 1)) + ', ungefär <b>' + krTxt(c.kr) + '</b>.') + '</p>';
    if (c.diff !== null && !small) h += '<p class="mut" style="margin:4px 0 0">Säkerhet: ' + (c.sure && c.sure[0] >= 20 ? 'rätt natt ' + Math.round(c.sure[1] / c.sure[0] * 100) + ' % av gångerna i testet (' + c.sure[1] + ' av ' + c.sure[0] + ' liknande fall).' : '<b>Osäkert</b>, för få liknande fall i testet.') + '</p>';
    var g = c.nights.some(function (x) { return x.g; });
    if (c.miss) h += '<p class="mut" style="margin:4px 0 0">' + (g ? 'Gissning saknas för någon natt – jämför bara nätterna som har pris.' : 'Gissning saknas – jämför bara kända priser.') + '</p>';
    if (!c.tom) h += '<p class="mut" style="margin:4px 0 0">Rådet är säkrast efter kl. 13:30.</p>';
    h += '<ul class="list chgl">' + c.nights.map(function (x, i) {
      return '<li' + (i === c.i && !small ? ' class="on"' : '') + '><span><b>' + esc(nightName(x)) + '</b>' + (x.p === null ? '' : '<br><span class="mut">' + span(x) + '</span>') + '</span><span>' +
        (x.p === null ? '<span class="mut">pris saknas</span>' : '<b>' + krp(x.p) + ' kr</b><br><span class="mut">' + (x.g ? 'gissning' : 'känt pris') + '</span>') + '</span></li>';
    }).join('') + '</ul>';
  }
  if (c.need > c.n) h += '<p class="mut small" style="margin:8px 0 0">Hela laddningen (' + c.need + ' timmar) ryms inte på en natt – räknar på ' + c.n + ' timmar.</p>';
  var L = c.log;
  h += '<p style="margin:10px 0 0">' + (L && L[1] ? '<b>Rätt natt ' + L[0] + ' av ' + L[1] + ' kvällar</b>' + (L[2] ? ' <span class="mut small">(' + L[2] + (L[2] > 1 ? ' kvällar' : ' kväll') + ' till spelade det ingen roll)</span>' : '')
    : '<span class="mut">Rätt natt: räknas från och med ikväll. Rådet sparas varje kväll och jämförs när priserna är kända.</span>') + '</p>' +
    '<div class="row between" style="margin-top:8px"><span class="mut small" style="flex:3">Ladda ' + deg(cf.chgNeed) + ' % med ' + deg(cf.chgRate) + ' % i timmen = ' + c.need + (c.need > 1 ? ' timmar' : ' timme') + ', natt kl. ' + pad2(c.from) + '–' + pad2(c.to) + '. Bara ett råd, styr ingenting.</span>' +
    '<button class="sec" style="flex:1" onclick="S.chgEdit=true;viewPrices()">Ändra</button></div>';
  return h;
}
function hourSel(id, v) { var o = ''; for (var i = 0; i < 24; i++) o += '<option value="' + i + '"' + (i === Number(v) ? ' selected' : '') + '>' + pad2(i) + ':00</option>'; return '<select id="' + id + '">' + o + '</select>'; }
function chgForm(c) {
  return chk('c_on', c.chgOn, 'Visa laddråd för ' + esc(c.name)) + numField('c_need', 'Laddbehov (%)', c.chgNeed, 1) + numField('c_rate', 'Laddar så här många % i timmen', c.chgRate, 0.1) +
    '<label>Kan vänta</label><select id="c_wait">' + [1, 2, 3].map(function (n) { return '<option value="' + n + '"' + (n === Number(c.chgWait) ? ' selected' : '') + '>' + n + (n > 1 ? ' nätter' : ' natt') + ' till</option>'; }).join('') + '</select>' +
    '<div class="row"><div><label>Natten börjar</label>' + hourSel('c_from', c.chgFrom) + '</div><div><label>Natten slutar</label>' + hourSel('c_to', c.chgTo) + '</div></div>';
}
function saveChg(btn) {
  busy(btn, call('saveCharge', { chgOn: $('c_on').checked, chgNeed: val('c_need'), chgRate: val('c_rate'), chgWait: val('c_wait'), chgFrom: val('c_from'), chgTo: val('c_to') }), 'Sparat för ' + houseName())
    .then(function () { S.chgEdit = false; refresh(); }).catch(function () {});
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
    if (c.area === 'SE3') h += '<div class="card"><h2>' + nm + ' – laddråd för bilen</h2>' + chgForm(c) +
      '<p class="mut small">Kortet visas högst upp i Elpris. Det är bara ett råd och styr varken laddningen eller pumpen.</p><button class="full" onclick="saveChg(this)">Spara laddråd för ' + nm + '</button></div>';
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
  // Ett enda försök. Stoppar webbläsaren det är sidan kvar med en knapp. Ladda aldrig om ramen själv: den är tom hos Google (vit sida).
  S.newVer = true;
  try { if (u) window.top.location.href = u; } catch (e) { /* knappen visas */ }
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

/* Uppdatera Hem och Elpris var 5:e minut när appen är synlig (samma takt som automatiken läser av) */
setInterval(function () {
  if (document.visibilityState === 'visible' && T && S.st && !S.guide && (S.tab === 'home' || (S.tab === 'prices' && !S.chgEdit)) && !S.draftDirty) refresh();
}, 5 * 60000);
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'visible' && T && S.st && !S.guide && (S.tab === 'home' || (S.tab === 'prices' && !S.chgEdit))) refresh();
});

boot();
</script>
</body>
</html>`;
// ==== SLUT PÅ APPEN ====
