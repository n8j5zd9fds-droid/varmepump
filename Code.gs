/**
 * Värmepumpen – styr en luftvärmepump via Sensibo med elprisstyrning via Tibber.
 * All kod i en fil. Se README.md för installation.
 *
 * Säkerhet: alla interna funktioner slutar med "_" så att de inte kan anropas
 * från webbläsaren. Det enda webbläsaren kan anropa är api(), doGet() samt de
 * ofarliga trigger-funktionerna tick(), dailyCleanup() och setup().
 */

const APP_VERSION = '1.8.1';
const TZ = 'Europe/Stockholm';
const SENSIBO_URL = 'https://home.sensibo.com/api/v2';
const TIBBER_URL = 'https://api.tibber.com/v1-beta/gql';
const SESSION_DAYS = 90; // förlängs automatiskt varje dag appen används
const PBKDF2_ITER = 3000;
const MAX_LOG = 60;

const DEFAULT_CFG = {
  podId: '', podName: '', homeId: '', homeName: '',
  mode: 'manual',          // smart | manual | away | off
  pumpMode: 'heat',        // heat | cool
  comfort: 21,             // grundtemperatur
  boost: 1,                // höjning vid billigt elpris
  lower: 2,                // sänkning vid dyrt elpris
  minTemp: 17,             // aldrig lägre än detta vid dyrt (värme)
  awayTemp: 16,            // borta-läge
  fallbackTemp: 20,        // läget Elpris när elpris saknas
  cheapHours: 4,           // antal billigaste timmar per dygn
  expHours: 4,             // antal dyraste timmar per dygn
  lowerOnlyAbove: 0,       // sänk bara om priset är över X öre/kWh
  overrideHours: 3,        // paus efter manuell ändring
  coldBoost: 2,            // "Jag fryser": så här många grader extra
  coldHours: 2,            // "Jag fryser": så här länge
  hotDrop: 2,              // "Jag svettas": så här många grader lägre
  hotHours: 2,             // "Jag svettas": så här länge
  respectExternal: true,   // pausa om någon ändrar med fjärrkontroll/Sensibo-appen
  alertEmails: '',         // mottagare av varningar, kommaseparerade
  alertLowTemp: 15,        // varna om det blir kallare än så här inne (0 = av)
  githubRepo: 'n8j5zd9fds-droid/varmepump', // ägare/repo som uppdateringar hämtas från
  githubBranch: 'main'
};

/* ============================================================
 *  Ingångar
 * ============================================================ */

function doGet(e) {
  // ?k=<token> i adressen: inloggningen följer med adressen (Safari raderar lagring i appens ram).
  const k = e && e.parameter && e.parameter.k;
  const boot = { k: (typeof k === 'string' && /^[0-9a-f]{64}$/.test(k)) ? k : '', url: ScriptApp.getService().getUrl() || '' };
  const html = HTML_.replace('/*BOOT*/', function () { return 'BOOT = ' + JSON.stringify(boot).replace(/</g, '\\u003c') + ';'; });
  return HtmlService.createHtmlOutput(html)
    .setTitle('Värmepumpen')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
}

/** Körs en gång från redigeraren. Skapar triggers och visar installationskoden. */
function setup() {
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

/** Tidsstyrd trigger var 5:e minut. */
function tick() {
  const st = getJson_('state', {});
  if (st.lastTick && Date.now() - st.lastTick < 60 * 1000) return; // skydd mot spam
  // Efter en uppdatering: skapa om triggers om schemat ändrats.
  if (props_().getProperty('ver') !== APP_VERSION) {
    try { ensureTriggers_(); props_().setProperty('ver', APP_VERSION); } catch (e) {}
  }
  try {
    withLock_(function () {
      runAutomation_('auto');
      try { monitor_(); } catch (e) { log_('Fel i övervakningen: ' + cleanErr_(e), 'auto'); }
    });
  } catch (e) {
    log_('Fel i automatiken: ' + cleanErr_(e), 'auto');
  }
}

/** Daglig städning av utgångna sessioner. */
function dailyCleanup() {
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
  const cfg = cfg_();
  const st = getJson_('state', {});
  if (isConfigured_(cfg) && (!st.lastTick || now - st.lastTick > 2 * 3600 * 1000)) {
    ensureTriggers_();
    log_('Automatiken hade stannat – triggers återskapade', 'auto');
    sendAlert_('Automatiken hade stannat', 'Automatiken hade inte körts sedan ' +
      (st.lastTick ? Utilities.formatDate(new Date(st.lastTick), TZ, 'd/M HH:mm') : 'start') +
      '. Triggers har återskapats automatiskt. Kontrollera att appen fungerar.');
  }
  if (cfg.githubRepo) dailyUpdateCheck_();
}

/** Enda API:t som webbläsaren anropar. */
function api(token, action, payload) {
  try {
    payload = (payload && typeof payload === 'object') ? payload : {};
    action = String(action || '');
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
  setMode:       { fn: function (p, u) { return setMode_(p, u); } },
  manual:        { fn: function (p, u) { return manual_(p, u); } },
  resume:        { fn: function (p, u) { return resume_(u); } },
  cold:          { fn: function (p, u) { return cold_(p, u); } },
  runNow:        { fn: function (p, u) { return withLock_(function () { return runAutomation_(u.n); }); } },
  saveSettings:  { fn: function (p, u) { return saveSettings_(p, u); } },
  changePassword:{ fn: function (p, u) { return changePassword_(p, u); } },
  logout:        { fn: function (p, u) { props_().deleteProperty(u.key); return true; } },
  log:           { fn: function () { return getJson_('log', []); } },
  history:       { fn: function () { return getJson_('hist', []); } },

  setKey:        { admin: true, fn: function (p, u) { return setKey_(p, u); } },
  listPods:      { admin: true, fn: function () { return listPods_(); } },
  selectPod:     { admin: true, fn: function (p, u) { return selectPod_(p, u); } },
  listHomes:     { admin: true, fn: function () { return listHomes_(); } },
  selectHome:    { admin: true, fn: function (p, u) { return selectHome_(p, u); } },
  skipTibber:    { admin: true, fn: function () { updateCfg_({ homeId: '', homeName: '' }); props_().deleteProperty('TIBBER_TOKEN'); props_().deleteProperty('prices'); return true; } },
  finishSetup:   { admin: true, fn: function (p, u) { return finishSetup_(u); } },
  users:         { admin: true, fn: function () { return listUsers_(); } },
  addUser:       { admin: true, fn: function (p, u) { return addUser_(p, u); } },
  deleteUser:    { admin: true, fn: function (p, u) { return deleteUser_(p, u); } },
  resetPassword: { admin: true, fn: function (p, u) { return resetPassword_(p, u); } },
  ensureTriggers:{ admin: true, fn: function () { ensureTriggers_(); return triggerInfo_(); } },
  checkUpdate:   { admin: true, fn: function () { return checkUpdate_(); } },
  doUpdate:      { admin: true, fn: function (p, u) { return doUpdate_(u); } },
  testMail:      { admin: true, fn: function () { return testMail_(); } },
  getCode:       { admin: true, fn: function () { const src = github_('Code.gs'); return { version: versionOf_(src), src: src }; } }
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

function log_(msg, who) {
  const log = getJson_('log', []);
  const now = Date.now();
  const last = log[0];
  if (last && last.m === msg && now - last.t < 12 * 3600 * 1000) {
    last.t = now; last.c = (last.c || 1) + 1;
  } else {
    log.unshift({ t: now, m: msg, u: who || '' });
  }
  setJson_('log', log.slice(0, MAX_LOG));
}

function cleanErr_(e) {
  let m = String((e && e.message) || e || 'Okänt fel');
  m = m.replace(/apiKey=[^&\s"']+/gi, 'apiKey=***').replace(/Bearer\s+[\w.\-]+/gi, 'Bearer ***');
  return m.slice(0, 1500);
}

function fmtTime_(ms) { return Utilities.formatDate(new Date(ms), TZ, 'HH:mm'); }
function dayKey_(ms) { return Utilities.formatDate(new Date(ms), TZ, 'yyyy-MM-dd'); }

function num_(v, min, max, def) {
  const n = Number(v);
  if (!isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n * 2) / 2));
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

function selectPod_(p, me) {
  const pods = listPods_();
  const pod = pods.filter(function (x) { return x.id === p.id; })[0];
  if (!pod) throw new Error('Hittade inte pumpen');
  setJson_('caps', pod.caps);
  const cfg = updateCfg_({ podId: pod.id, podName: pod.name });
  if (!pod.caps[cfg.pumpMode]) {
    const m = pod.caps.heat ? 'heat' : Object.keys(pod.caps)[0];
    if (m) updateCfg_({ pumpMode: m === 'cool' ? 'cool' : 'heat' });
  }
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

function applyAc_(podId, cur, target) {
  const caps = getJson_('caps', {});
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

function sameState_(a, b) {
  if (!a || !b) return false;
  if (!!a.on !== !!b.on) return false;
  if (!b.on) return true;
  if (b.mode && a.mode !== b.mode) return false;
  if (b.targetTemperature !== undefined && Number(a.targetTemperature) !== Number(b.targetTemperature)) return false;
  return true;
}

/* ============================================================
 *  Tibber
 * ============================================================ */

function tibber_(query, variables, token) {
  token = token || props_().getProperty('TIBBER_TOKEN');
  if (!token) throw new Error('Tibber-token saknas');
  let r;
  try {
    r = UrlFetchApp.fetch(TIBBER_URL, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify({ query: query, variables: variables || {} })
    });
  } catch (e) { throw new Error('Kunde inte nå Tibber: ' + cleanErr_(e)); }
  const code = r.getResponseCode();
  let j = null;
  try { j = JSON.parse(r.getContentText()); } catch (e) {}
  if (code === 401 || code === 403) throw new Error('Tibber nekade token – kontrollera den');
  if (code >= 300 || !j) throw new Error('Tibber svarade ' + code);
  if (j.errors && j.errors.length) throw new Error('Tibber: ' + j.errors[0].message);
  return j.data;
}

function listHomes_(token) {
  const d = tibber_('{ viewer { homes { id appNickname address { address1 city } } } }', null, token);
  return ((d.viewer && d.viewer.homes) || []).map(function (h) {
    const a = h.address || {};
    return { id: h.id, name: h.appNickname || [a.address1, a.city].filter(String).join(', ') || h.id };
  });
}

function selectHome_(p, me) {
  const home = listHomes_().filter(function (h) { return h.id === p.id; })[0];
  if (!home) throw new Error('Hittade inte hemmet');
  updateCfg_({ homeId: home.id, homeName: home.name });
  props_().deleteProperty('prices');
  ensurePrices_(true);
  log_('Valt Tibber-hem: ' + home.name, me.n);
  return home;
}

/** Hämtar och cachar elpriser. Hämtar bara när det behövs (få anrop per dygn). */
function ensurePrices_(force) {
  const cfg = cfg_();
  if (!cfg.homeId || !hasProp_('TIBBER_TOKEN')) return null;
  const now = Date.now();
  let pc = getJson_('prices', null);
  const covers = function (pc, t) {
    return pc && pc.list.some(function (x) { return x[0] <= t && t < x[0] + pc.len; });
  };
  // Hämtar bara när det behövs: en gång per dygn från kl. 18 (då finns morgondagens priser
  // med god marginal). Saknas de: nytt försök en gång i timmen, aldrig oftare.
  const fresh = !!pc && pc.homeId === cfg.homeId;
  let need = force || !fresh;
  if (!need && now - pc.fetched >= 60 * 60 * 1000) {
    if (!covers(pc, now)) need = true;
    else if (Utilities.formatDate(new Date(now), TZ, 'HH:mm') >= PRICE_FETCH_FROM_ && !hasTomorrow_(pc, now)) need = true;
  }
  if (!need) return pc;
  const cache = CacheService.getScriptCache();
  if (!force && cache.get('price_fail')) {
    if (pc && covers(pc, now)) return pc;
    throw new Error('Tibber svarade inte – nytt försök om en stund');
  }
  try { return fetchPrices_(cfg, now); }
  catch (e) {
    cache.put('price_fail', '1', 60 * 60);
    if (pc && covers(pc, now)) return pc;
    throw e;
  }
}

const PRICE_FETCH_FROM_ = '18:00';   // första försöket att hämta morgondagens priser
const PRICE_ALERT_FROM_ = '22:00';   // mejla om morgondagens priser fortfarande saknas

function hasTomorrow_(pc, now) {
  const k = dayKey_(now + 864e5);
  return !!pc && pc.list.some(function (x) { return dayKey_(x[0]) === k; });
}

function fetchPrices_(cfg, now) {
  const q = 'query($id: ID!) { viewer { home(id: $id) { currentSubscription { priceInfo { ' +
    'today { total startsAt level } tomorrow { total startsAt level } } } } } }';
  const d = tibber_(q, { id: cfg.homeId });
  const sub = d.viewer && d.viewer.home && d.viewer.home.currentSubscription;
  if (!sub || !sub.priceInfo) throw new Error('Inget aktivt Tibber-avtal hittades för hemmet');
  const raw = (sub.priceInfo.today || []).concat(sub.priceInfo.tomorrow || []);
  const list = raw.map(function (x) {
    return [new Date(x.startsAt).getTime(), Math.round(Number(x.total) * 10000) / 100, x.level || ''];
  }).filter(function (x) { return isFinite(x[0]) && isFinite(x[1]); })
    .sort(function (a, b) { return a[0] - b[0]; });
  let len = 3600 * 1000;
  for (let i = 1; i < list.length; i++) len = Math.min(len, list[i][0] - list[i - 1][0]);
  if (!(len > 0)) len = 3600 * 1000;
  const pc = { fetched: now, homeId: cfg.homeId, len: len, list: list };
  setJson_('prices', pc);
  return pc;
}

/**
 * Plan: för varje dygn markeras de billigaste "cheapHours" timmarna som billiga
 * och de dyraste "expHours" timmarna som dyra. Returnerar [start, öre, klass, måltemp].
 * klass: c = billigt, n = normalt, e = dyrt
 */
function plan_(cfg, pc) {
  if (!pc || !pc.list.length) return [];
  const len = pc.len;
  const perHour = 3600 * 1000 / len;
  const days = {};
  pc.list.forEach(function (x, i) { const k = dayKey_(x[0]); (days[k] = days[k] || []).push(i); });
  const cls = pc.list.map(function () { return 'n'; });
  Object.keys(days).forEach(function (k) {
    const idx = days[k].slice().sort(function (a, b) { return pc.list[a][1] - pc.list[b][1]; });
    const nC = Math.min(idx.length, Math.round(cfg.cheapHours * perHour));
    const nE = Math.min(idx.length - nC, Math.round(cfg.expHours * perHour));
    for (let i = 0; i < nC; i++) cls[idx[i]] = 'c';
    for (let i = 0; i < nE; i++) {
      const j = idx[idx.length - 1 - i];
      if (pc.list[j][1] >= cfg.lowerOnlyAbove) cls[j] = 'e';
    }
  });
  return pc.list.map(function (x, i) { return [x[0], x[1], cls[i], targetFor_(cfg, cls[i])]; });
}

function targetFor_(cfg, c) {
  const heat = cfg.pumpMode !== 'cool';
  if (c === 'c') return heat ? cfg.comfort + cfg.boost : cfg.comfort - cfg.boost;
  if (c === 'e') return heat ? Math.max(cfg.minTemp, cfg.comfort - cfg.lower) : cfg.comfort + cfg.lower;
  return cfg.comfort;
}

function planNow_(plan, len, now) {
  for (let i = 0; i < plan.length; i++) if (plan[i][0] <= now && now < plan[i][0] + len) return plan[i];
  return null;
}

/* ============================================================
 *  Automatik
 * ============================================================ */

function isConfigured_(cfg) { return !!(cfg.podId && hasProp_('SENSIBO_KEY')); }

const CLS_TXT_ = { c: 'Billigt elpris', n: 'Normalt elpris', e: 'Dyrt elpris' };

/** Vad pumpen borde göra just nu, eller null i manuellt läge. */
function desired_(cfg, pc, now) {
  const caps = getJson_('caps', {});
  if (cfg.mode === 'off') return { ac: { on: false }, why: 'Läge Av' };
  if (cfg.mode === 'away') {
    return { ac: { on: true, mode: cfg.pumpMode, targetTemperature: clampTemp_(caps, cfg.pumpMode, cfg.awayTemp) }, why: 'Borta-läge' };
  }
  if (cfg.mode === 'smart') {
    const plan = plan_(cfg, pc);
    const cur = pc ? planNow_(plan, pc.len, now) : null;
    const t = cur ? cur[3] : cfg.fallbackTemp;
    return {
      ac: { on: true, mode: cfg.pumpMode, targetTemperature: clampTemp_(caps, cfg.pumpMode, t) },
      why: cur ? CLS_TXT_[cur[2]] : 'Elpris saknas – reservtemperatur'
    };
  }
  return null;
}

function describeAc_(ac) {
  if (!ac || !ac.on) return 'Av';
  const m = { heat: 'Värme', cool: 'Kyla', fan: 'Fläkt', dry: 'Avfuktning', auto: 'Auto' }[ac.mode] || ac.mode;
  return m + (ac.targetTemperature !== undefined ? ' ' + ac.targetTemperature + '°' : '');
}

/** Körs av triggern och efter ändringar. Anropas inom lås. Returnerar statustext. */
function runAutomation_(who) {
  const cfg = cfg_();
  const st = getJson_('state', {});
  const now = Date.now();
  st.lastTick = now;
  let msg = '';
  try {
    if (!isConfigured_(cfg)) { msg = 'Inte färdigkonfigurerad'; return msg; }
    let pc = null;
    try { pc = ensurePrices_(false); }
    catch (e) { log_('Kunde inte hämta elpris: ' + cleanErr_(e), 'auto'); pc = getJson_('prices', null); }

    const cold = !!(st.coldUntil && now < st.coldUntil);
    if (st.coldUntil && !cold) {
      st.coldUntil = 0;
      const prev = st.coldPrev; st.coldPrev = null; st.lastApplied = null;
      if (cfg.mode === 'manual' && prev) {
        const p0 = getPod_(cfg.podId, true);
        const sent = applyAc_(cfg.podId, p0.acState || {}, prev);
        st.lastApplied = sent.on ? { on: true, mode: sent.mode, targetTemperature: sent.targetTemperature } : { on: false };
        msg = '"' + QUICK_TXT_[st.coldDir || 'cold'] + '" är slut – tillbaka till ' + describeAc_(sent);
        log_(msg, who);
        return msg;
      }
      log_('"' + QUICK_TXT_[st.coldDir || 'cold'] + '" är slut – automatiken tar över igen', who);
    }

    if (!cold && cfg.mode === 'manual') { msg = 'Manuellt läge – automatiken väntar'; return msg; }
    if (!cold && st.overrideUntil && now < st.overrideUntil) { msg = 'Pausad till ' + fmtTime_(st.overrideUntil); return msg; }
    if (st.overrideUntil && now >= st.overrideUntil) {
      st.overrideUntil = 0; st.lastApplied = null;
      log_('Pausen är slut – automatiken tar över igen', 'auto');
    }

    const d = cold ? coldDesired_(cfg, pc, st, now) : desired_(cfg, pc, now);
    const pod = getPod_(cfg.podId, true);
    const cur = pod.acState || {};

    if (cfg.respectExternal && cfg.overrideHours > 0 && st.lastApplied && !sameState_(cur, st.lastApplied)) {
      st.overrideUntil = now + cfg.overrideHours * 3600 * 1000;
      st.lastApplied = null;
      if (cold) { st.coldUntil = 0; st.coldPrev = null; }
      msg = 'Ändring utanför appen (' + describeAc_(cur) + ') – pausar till ' + fmtTime_(st.overrideUntil);
      log_(msg, 'auto');
      return msg;
    }

    if (sameState_(cur, d.ac)) {
      st.lastApplied = d.ac;
      msg = d.why + ' → ' + describeAc_(d.ac) + ' (redan inställt)';
    } else {
      const sent = applyAc_(cfg.podId, cur, d.ac);
      st.lastApplied = { on: !!sent.on, mode: sent.mode, targetTemperature: sent.targetTemperature };
      if (!d.ac.on) st.lastApplied = { on: false };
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
    setJson_('state', st);
  }
}

const QUICK_TXT_ = { cold: 'Jag fryser', hot: 'Jag svettas' };

/**
 * "Jag fryser" höjer och "Jag svettas" sänker temperaturen tillfälligt, oavsett elpris.
 * Utgår från grundtemperaturen, eller från elprisplanen om den redan ligger åt rätt håll.
 */
function coldDesired_(cfg, pc, st, now) {
  const caps = getJson_('caps', {});
  const hot = st.coldDir === 'hot';
  const base = desired_(cfg, pc, now);
  const bt = cfg.mode === 'smart' && base && base.ac.targetTemperature !== undefined ? base.ac.targetTemperature : cfg.comfort;
  const t = hot ? Math.min(cfg.comfort, bt) - cfg.hotDrop : Math.max(cfg.comfort, bt) + cfg.coldBoost;
  return {
    ac: { on: true, mode: cfg.pumpMode, targetTemperature: clampTemp_(caps, cfg.pumpMode, t) },
    why: QUICK_TXT_[hot ? 'hot' : 'cold'] + ' (till ' + fmtTime_(st.coldUntil) + ')'
  };
}

function cold_(p, user) {
  return withLock_(function () {
    const cfg = cfg_();
    if (!isConfigured_(cfg)) throw new Error('Ingen pump vald');
    const st = getJson_('state', {});
    const now = Date.now();
    const dir = p.dir === 'hot' ? 'hot' : 'cold';
    const active = st.coldUntil > now;
    if (p.on) {
      const heat = cfg.pumpMode !== 'cool';
      if (dir === 'hot' && heat && !active) {
        const ac0 = getPod_(cfg.podId, true).acState || {};
        if (cfg.mode === 'off' || (cfg.mode === 'manual' && !ac0.on)) throw new Error('Pumpen är redan avstängd – den värmer inte.');
      }
      if (cfg.mode === 'manual' && !active) {
        const ac = getPod_(cfg.podId, true).acState || {};
        st.coldPrev = ac.on ? { on: true, mode: ac.mode, targetTemperature: ac.targetTemperature, fanLevel: ac.fanLevel } : { on: false };
      }
      const hours = dir === 'hot' ? cfg.hotHours : cfg.coldHours;
      // Samma knapp igen förlänger; byte av riktning startar om tiden.
      const from = active && st.coldDir === dir ? st.coldUntil : now;
      st.coldUntil = Math.min(from + hours * 3600 * 1000, now + 12 * 3600 * 1000);
      st.coldDir = dir;
      st.overrideUntil = 0;
      log_(QUICK_TXT_[dir] + '! ' + (dir === 'hot' ? '−' + cfg.hotDrop : '+' + cfg.coldBoost) + '° till ' + fmtTime_(st.coldUntil), user.n);
    } else {
      if (!active) return 'Inte aktivt';
      st.coldUntil = 1; // räknas som slut vid nästa körning
      log_('"' + QUICK_TXT_[st.coldDir || 'cold'] + '" avbrutet', user.n);
    }
    st.lastApplied = null;
    setJson_('state', st);
    return runAutomation_(user.n);
  });
}

function setMode_(p, user) {
  const mode = String(p.mode || '');
  if (['smart', 'manual', 'away', 'off'].indexOf(mode) < 0) throw new Error('Okänt läge');
  return withLock_(function () {
    const cfg = cfg_();
    if (mode === 'smart' && !(cfg.homeId && hasProp_('TIBBER_TOKEN'))) throw new Error('Elprisstyrning kräver Tibber. Lägg till under Inställningar.');
    updateCfg_({ mode: mode });
    const st = getJson_('state', {});
    st.overrideUntil = 0; st.lastApplied = null; st.lastTick = 0; st.coldUntil = 0; st.coldPrev = null;
    setJson_('state', st);
    log_('Läge: ' + { smart: 'Elpris', manual: 'Manuell', away: 'Borta', off: 'Av' }[mode], user.n);
    return runAutomation_(user.n);
  });
}

function resume_(user) {
  return withLock_(function () {
    const st = getJson_('state', {});
    st.overrideUntil = 0; st.lastApplied = null;
    setJson_('state', st);
    log_('Automatiken återupptagen', user.n);
    return runAutomation_(user.n);
  });
}

function manual_(p, user) {
  return withLock_(function () {
    const cfg = cfg_();
    if (!isConfigured_(cfg)) throw new Error('Ingen pump vald');
    const caps = getJson_('caps', {});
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
    const pod = getPod_(cfg.podId, true);
    const sent = applyAc_(cfg.podId, pod.acState || {}, target);
    const st = getJson_('state', {});
    st.coldUntil = 0; st.coldPrev = null;
    let extra = '';
    if (cfg.mode !== 'manual' && cfg.overrideHours > 0) {
      st.overrideUntil = Date.now() + cfg.overrideHours * 3600 * 1000;
      extra = ' – automatiken pausad till ' + fmtTime_(st.overrideUntil);
    }
    st.lastApplied = sent.on ? { on: true, mode: sent.mode, targetTemperature: sent.targetTemperature } : { on: false };
    setJson_('state', st);
    log_('Manuellt: ' + describeAc_(sent) + extra, user.n);
    return true;
  });
}

/* ============================================================
 *  Övervakning: historik och mejlvarningar
 * ============================================================ */

/** Körs efter varje automatikkörning: sparar historik och skickar varningar. */
function monitor_() {
  const cfg = cfg_();
  if (!isConfigured_(cfg)) return;
  const now = Date.now();
  let pod = null, podErr = '';
  try { pod = getPod_(cfg.podId, 60 * 1000); } catch (e) { podErr = cleanErr_(e); }
  const pc = getJson_('prices', null);
  const cur = pc ? planNow_(pc.list.map(function (x) { return [x[0], x[1]]; }), pc.len, now) : null;
  const st = getJson_('state', {});

  if (pod) addHistory_(now, pod, cur ? cur[1] : null);

  const al = st.alerts || {};
  const tibberOn = !!(cfg.homeId && hasProp_('TIBBER_TOKEN'));
  checkAlert_(al, 'sensibo', !!podErr || !!(pod && !pod.alive), 30,
    'Sensibo svarar inte',
    podErr ? 'Appen får inte kontakt med Sensibo: ' + podErr : 'Sensibo-enheten är offline. Kontrollera ström och wifi.');
  const late = Utilities.formatDate(new Date(now), TZ, 'HH:mm') >= PRICE_ALERT_FROM_ && !hasTomorrow_(pc, now);
  checkAlert_(al, 'price', tibberOn && cfg.mode === 'smart' && (!cur || late), 0,
    'Elpris saknas',
    (cur ? 'Morgondagens elpris har inte gått att hämta från Tibber (försökt varje timme sedan kl. ' + PRICE_FETCH_FROM_.slice(0, 2) + ').'
         : 'Det finns inget elpris för just nu.') +
    ' Appen fortsätter försöka en gång i timmen. Så länge priser saknas går pumpen på reservtemperaturen ' +
    cfg.fallbackTemp + '° i läget Elpris. Kontrollera gärna Tibber-token under Inställningar.');
  const t = pod && pod.temp;
  checkAlert_(al, 'lowtemp', cfg.alertLowTemp > 0 && t != null && t < cfg.alertLowTemp, 30,
    'Kallt inne (' + (t != null ? String(Math.round(t * 10) / 10).replace('.', ',') : '?') + '°)',
    'Innetemperaturen har legat under ' + cfg.alertLowTemp + '° i minst en halvtimme. Pumpen står på: ' +
    (pod ? describeAc_(pod.acState) : 'okänt') + '.');
  st.alerts = al;
  setJson_('state', st);
}

/** Historik: [minut, inne*10, inställt*10 (0 = av), öre]. Max 3 dygn, ryms i en egenskap (9 kB). */
function addHistory_(now, pod, ore) {
  const h = getJson_('hist', []);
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
  props_().setProperty('hist', json);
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
  const cfg = cfg_();
  const st = getJson_('state', {});
  const now = Date.now();
  const out = {
    version: APP_VERSION,
    me: { n: user.n, a: user.a },
    configured: isConfigured_(cfg),
    keys: { sensibo: hasProp_('SENSIBO_KEY'), tibber: hasProp_('TIBBER_TOKEN'), github: hasProp_('GITHUB_TOKEN') },
    cfg: cfg,
    caps: getJson_('caps', {}),
    state: { overrideUntil: st.overrideUntil || 0, coldUntil: st.coldUntil > now ? st.coldUntil : 0, coldDir: st.coldDir || 'cold', lastTick: st.lastTick || 0, msg: st.lastTickMsg || '' },
    pod: null, podErr: '', plan: [], len: 3600000, priceErr: '', now: null, desired: null
  };
  if (out.configured) {
    try { out.pod = getPod_(cfg.podId, p.fresh ? true : undefined); } catch (e) { out.podErr = cleanErr_(e); }
  }
  let pc = null;
  try { pc = ensurePrices_(false); } catch (e) { out.priceErr = cleanErr_(e); pc = getJson_('prices', null); }
  if (pc) {
    out.len = pc.len;
    out.priceFetched = pc.fetched;
    const todayKey = dayKey_(now);
    const plan = plan_(cfg, pc);
    out.plan = plan.filter(function (x) { return dayKey_(x[0]) >= todayKey; });
    out.now = planNow_(plan, pc.len, now);
  }
  const d = !out.configured ? null : (st.coldUntil > now ? coldDesired_(cfg, pc, st, now) : desired_(cfg, pc, now));
  if (d) out.desired = { text: describeAc_(d.ac), why: d.why };
  if (user.a) {
    out.triggers = triggerInfo_();
    const latest = getJson_('latest', null);
    if (latest && cmpVer_(latest.v, APP_VERSION) > 0) out.newVersion = latest.v;
  }
  return out;
}

function saveSettings_(p, user) {
  return withLock_(function () {
    const c = {};
    if (p.comfort !== undefined) c.comfort = num_(p.comfort, 10, 30, DEFAULT_CFG.comfort);
    if (p.fallbackTemp !== undefined) c.fallbackTemp = num_(p.fallbackTemp, 10, 30, DEFAULT_CFG.fallbackTemp);
    if (p.boost !== undefined) c.boost = num_(p.boost, 0, 5, DEFAULT_CFG.boost);
    if (p.lower !== undefined) c.lower = num_(p.lower, 0, 10, DEFAULT_CFG.lower);
    if (p.minTemp !== undefined) c.minTemp = num_(p.minTemp, 8, 30, DEFAULT_CFG.minTemp);
    if (p.awayTemp !== undefined) c.awayTemp = num_(p.awayTemp, 8, 30, DEFAULT_CFG.awayTemp);
    if (p.cheapHours !== undefined) c.cheapHours = num_(p.cheapHours, 0, 12, DEFAULT_CFG.cheapHours);
    if (p.expHours !== undefined) c.expHours = num_(p.expHours, 0, 12, DEFAULT_CFG.expHours);
    if (p.lowerOnlyAbove !== undefined) c.lowerOnlyAbove = num_(p.lowerOnlyAbove, 0, 2000, 0);
    if (p.coldBoost !== undefined) c.coldBoost = num_(p.coldBoost, 0.5, 5, DEFAULT_CFG.coldBoost);
    if (p.coldHours !== undefined) c.coldHours = num_(p.coldHours, 0.5, 8, DEFAULT_CFG.coldHours);
    if (p.hotDrop !== undefined) c.hotDrop = num_(p.hotDrop, 0.5, 5, DEFAULT_CFG.hotDrop);
    if (p.hotHours !== undefined) c.hotHours = num_(p.hotHours, 0.5, 8, DEFAULT_CFG.hotHours);
    if (p.overrideHours !== undefined) c.overrideHours = num_(p.overrideHours, 0, 24, DEFAULT_CFG.overrideHours);
    if (p.respectExternal !== undefined) c.respectExternal = !!p.respectExternal;
    if (user.a && p.alertEmails !== undefined) {
      const list = String(p.alertEmails).split(/[,;\s]+/).map(function (x) { return x.trim(); }).filter(String);
      if (list.length > 3) throw new Error('Högst 3 mejladresser');
      list.forEach(function (x) { if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x)) throw new Error('Ogiltig mejladress: ' + x); });
      c.alertEmails = list.join(', ');
    }
    if (user.a && p.alertLowTemp !== undefined) c.alertLowTemp = num_(p.alertLowTemp, 0, 25, DEFAULT_CFG.alertLowTemp);
    if (p.pumpMode !== undefined) {
      if (['heat', 'cool'].indexOf(p.pumpMode) < 0) throw new Error('Ogiltigt pumpläge');
      c.pumpMode = p.pumpMode;
    }
    if (user.a && p.githubRepo !== undefined) {
      const repo = String(p.githubRepo).trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, '');
      if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Repo ska skrivas som ägare/repo');
      c.githubRepo = repo || DEFAULT_CFG.githubRepo;
    }
    if (user.a && p.githubBranch !== undefined) {
      const b = String(p.githubBranch).trim() || 'main';
      if (!/^[\w.\/-]+$/.test(b)) throw new Error('Ogiltigt grennamn');
      c.githubBranch = b;
    }
    updateCfg_(c);
    log_('Inställningar sparade', user.n);
    const st = getJson_('state', {}); st.lastTick = 0; setJson_('state', st);
    return runAutomation_(user.n);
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
  if (which === 'tibber') {
    const homes = listHomes_(value);
    props_().setProperty('TIBBER_TOKEN', value);
    props_().deleteProperty('prices');
    log_('Tibber-token sparad', user.n);
    return { homes: homes };
  }
  if (which === 'github') {
    props_().setProperty('GITHUB_TOKEN', value);
    return { ok: true };
  }
  throw new Error('Okänd nyckel');
}

function finishSetup_(user) {
  const cfg = cfg_();
  if (!isConfigured_(cfg)) throw new Error('Välj en pump först');
  ensureTriggers_();
  const mode = (cfg.homeId && hasProp_('TIBBER_TOKEN')) ? 'smart' : 'manual';
  return setMode_({ mode: mode }, user);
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
 *  Självuppdatering via GitHub + Apps Script API
 * ============================================================ */

function github_(path, optional) {
  const cfg = cfg_();
  if (!cfg.githubRepo) throw new Error('Ange GitHub-repo under Uppdatering först');
  const branch = cfg.githubBranch || 'main';
  const tok = props_().getProperty('GITHUB_TOKEN');
  const tries = [];
  // Publika repon: raw.githubusercontent.com i första hand. GitHubs API tillåter bara 60 anrop/timme
  // utan token per IP-adress, och Googles servrar delas av många, så API:t svarar ofta 403.
  const raw = 'https://raw.githubusercontent.com/' + cfg.githubRepo + '/' + encodeURIComponent(branch) + '/' + path +
    '?t=' + Date.now();
  const api = 'https://api.github.com/repos/' + cfg.githubRepo + '/contents/' + path + '?ref=' + encodeURIComponent(branch);
  const apiHeaders = { Accept: 'application/vnd.github.raw', 'User-Agent': 'varmepump-app' };
  if (tok) tries.push({ url: api, headers: Object.assign({ Authorization: 'Bearer ' + tok }, apiHeaders), tok: true });
  tries.push({ url: raw, headers: { 'User-Agent': 'varmepump-app', 'Cache-Control': 'no-cache' } });
  tries.push({ url: api, headers: apiHeaders });
  let codes = [], lastErr = null;
  for (let i = 0; i < tries.length; i++) {
    let r;
    try { r = UrlFetchApp.fetch(tries[i].url, { headers: tries[i].headers, muteHttpExceptions: true }); }
    catch (e) { lastErr = e; continue; }
    const code = r.getResponseCode();
    if (code < 300) {
      if (tries[i].tok === undefined && tok && i > 0 && codes[0] === 401)
        log_('GitHub nekade den sparade token – hämtade utan. Ta bort token under Uppdatering.', 'auto');
      return r.getContentText();
    }
    codes.push(code);
  }
  if (!codes.length && lastErr) throw new Error('Kunde inte nå GitHub: ' + cleanErr_(lastErr));
  if (codes.every(function (c) { return c === 404; })) {
    if (optional) return null;
    throw new Error('Hittade inte ' + path + ' i ' + cfg.githubRepo + ' (gren ' + branch + '). Är repot privat? Lägg då till en GitHub-token.');
  }
  if (optional && codes.indexOf(404) >= 0) return null;
  throw new Error('GitHub svarade ' + codes.join(' / ') + '. Försök igen om en stund.');
}

function versionOf_(src) {
  const m = /const\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(src || '');
  return m ? m[1] : '?';
}

/** Behörigheterna i appsscript.json för den här versionen. Ändras de måste manifestet också bytas. */
const SCOPES_ = [
  'https://www.googleapis.com/auth/script.external_request',
  'https://www.googleapis.com/auth/script.scriptapp',
  'https://www.googleapis.com/auth/script.projects',
  'https://www.googleapis.com/auth/script.deployments',
  'https://www.googleapis.com/auth/script.send_mail'
];

/** 1 om a är nyare än b, -1 om äldre, 0 om samma. */
function cmpVer_(a, b) {
  const x = String(a).split('.'), y = String(b).split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (parseInt(x[i], 10) || 0) - (parseInt(y[i], 10) || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** Hämtar senaste versionen och koden (för kopiering). Kontrollerar också om manifestet ändrats. */
function checkUpdate_() {
  const src = github_('Code.gs');
  const remote = versionOf_(src);
  const newer = cmpVer_(remote, APP_VERSION) > 0;
  props_().setProperty('latest', JSON.stringify({ v: remote, at: Date.now() }));
  const out = { current: APP_VERSION, remote: remote, newer: newer, url: ScriptApp.getService().getUrl() || '' };
  if (newer) {
    out.src = src;
    let man = null;
    try { man = github_('appsscript.json', true); } catch (e) { man = null; }
    if (man) {
      try {
        const sc = (JSON.parse(man).oauthScopes || []).slice().sort().join(' ');
        if (sc !== SCOPES_.slice().sort().join(' ')) out.manifest = man;
      } catch (e) { /* trasigt manifest i repot – hoppa över */ }
    }
  }
  return out;
}

/** Nattlig koll om det finns en ny version (ett anrop per dygn). */
function dailyUpdateCheck_() {
  try {
    const v = versionOf_(github_('Code.gs'));
    if (v !== '?') props_().setProperty('latest', JSON.stringify({ v: v, at: Date.now() }));
  } catch (e) { /* GitHub nere – försök igen i morgon */ }
}

function gas_(method, path, body) {
  const opt = {
    method: method, muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }
  };
  if (body) { opt.contentType = 'application/json'; opt.payload = JSON.stringify(body); }
  const r = UrlFetchApp.fetch('https://script.googleapis.com/v1/projects/' + ScriptApp.getScriptId() + path, opt);
  const code = r.getResponseCode();
  let j = null;
  try { j = JSON.parse(r.getContentText()); } catch (e) {}
  if (code >= 300) {
    const err = (j && j.error) || {};
    const gmsg = err.message || r.getContentText().slice(0, 600) || '(inget meddelande)';
    const all = gmsg + ' ' + JSON.stringify(err.details || '');
    let hint;
    if (/User has not enabled the Apps Script API/i.test(gmsg)) {
      hint = 'Apps Script API är avslaget i dina användarinställningar (script.google.com/home/usersettings). ' +
        'Har du nyss slagit på det kan det ta några minuter innan det gäller.';
    } else if (/has not been used in project|is disabled|SERVICE_DISABLED|accessNotConfigured/i.test(all)) {
      hint = 'Apps Script API är inte påslaget i skriptets Google Cloud-projekt (standardprojektet). ' +
        'Det är en annan inställning än den i usersettings. Prova länken i Googles meddelande. ' +
        'Får du inte öppna projektet (vanligt för standardprojekt): uppdatera manuellt med knappen nedan.';
    } else if (code === 403 && /scope|insufficient|permission/i.test(gmsg)) {
      hint = 'Behörighet saknas. Kontrollera att appsscript.json innehåller oauthScopes och kör setup igen i redigeraren.';
    } else {
      hint = 'Apps Script API gav ett fel.';
    }
    throw new Error(hint + '\n\nGoogles felmeddelande (HTTP ' + code + (err.status ? ', ' + err.status : '') + '):\n' + gmsg);
  }
  return j || {};
}

function doUpdate_(user) {
  const src = github_('Code.gs');
  if (src.indexOf('function doGet') < 0 || src.indexOf('APP_VERSION') < 0 || src.indexOf('function api(') < 0) {
    throw new Error('Filen på GitHub ser inte ut som appen – avbryter');
  }
  const remoteVersion = versionOf_(src);
  let manifest = github_('appsscript.json', true);
  if (manifest) {
    try {
      const mj = JSON.parse(manifest);
      if (!mj.oauthScopes || mj.oauthScopes.indexOf('https://www.googleapis.com/auth/script.projects') < 0) manifest = null;
    } catch (e) { manifest = null; }
  }

  const content = gas_('get', '/content');
  const files = content.files || [];
  let newScopes = [];
  if (manifest) {
    try {
      const oldM = files.filter(function (f) { return f.type === 'JSON' && f.name === 'appsscript'; })[0];
      const oldS = oldM ? (JSON.parse(oldM.source).oauthScopes || []) : [];
      newScopes = JSON.parse(manifest).oauthScopes.filter(function (x) { return oldS.indexOf(x) < 0; });
    } catch (e) {}
  }
  const serverFiles = files.filter(function (f) { return f.type === 'SERVER_JS'; });
  let targetName = 'Code';
  if (!serverFiles.some(function (f) { return f.name === 'Code'; })) {
    if (serverFiles.length === 1) targetName = serverFiles[0].name;
    else throw new Error('Hittar inte filen Code.gs i projektet');
  }
  const newFiles = files.map(function (f) {
    if (f.type === 'SERVER_JS' && f.name === targetName) return { name: f.name, type: f.type, source: src };
    if (f.type === 'JSON' && f.name === 'appsscript' && manifest) return { name: f.name, type: f.type, source: manifest };
    return { name: f.name, type: f.type, source: f.source };
  });
  gas_('put', '/content', { files: newFiles });

  const ver = gas_('post', '/versions', { description: 'v' + remoteVersion + ' (uppdaterad från appen)' });
  if (!ver.versionNumber) throw new Error('Kunde inte skapa ny version');

  const url = ScriptApp.getService().getUrl() || '';
  const m = /\/s\/([^\/]+)\/(exec|dev)/.exec(url);
  let depId = m && m[2] === 'exec' ? m[1] : '';
  if (!depId) {
    const deps = (gas_('get', '/deployments').deployments || []).filter(function (d) {
      return d.deploymentConfig && d.deploymentConfig.versionNumber &&
        (d.entryPoints || []).some(function (e) { return e.entryPointType === 'WEB_APP'; });
    });
    if (deps.length !== 1) throw new Error('Hittade inte rätt implementering. Öppna appen via /exec-länken.');
    depId = deps[0].deploymentId;
  }
  gas_('put', '/deployments/' + depId, {
    deploymentConfig: {
      scriptId: ScriptApp.getScriptId(),
      versionNumber: ver.versionNumber,
      manifestFileName: 'appsscript',
      description: 'v' + remoteVersion
    }
  });
  log_('Uppdaterad från ' + APP_VERSION + ' till ' + remoteVersion + ' (version ' + ver.versionNumber + ')', user.n);
  if (newScopes.length) log_('Uppdateringen kräver nya behörigheter – kör setup i redigeraren', user.n);
  return { version: remoteVersion, url: url, needsAuth: newScopes.length > 0 };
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
var BOOT = { k: '', url: '' };
/*BOOT*/
var T = null;
try { T = localStorage.getItem('vp_token'); } catch (e) {}
if (BOOT.k) T = BOOT.k;
var S = { tab: 'home', st: null, draft: null, guide: null, timer: null };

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
      .api(T, action, payload || {});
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
    S.st = st;
    if (!S.draftDirty) { S.draft = null; S.tdraft = null; }
    if (st.me.a && !st.configured && !S.guide) S.guide = { step: 1 };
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

/* ---------- Hem ---------- */
function viewHome() {
  var st = S.st, c = st.cfg, pod = st.pod, h = '';
  if (!st.configured) {
    render('<h1>Värmepumpen</h1><div class="card"><p>Appen är inte klar än. Be administratören slutföra guiden.</p></div>', true);
    return;
  }
  var ac = pod ? pod.acState : {};
  h += '<div class="row between"><h1>' + esc((pod && pod.room) || c.podName) + '</h1>' +
    '<button class="ghost" style="flex:0" onclick="refresh(this)">Uppdatera</button></div>';
  if (st.newVersion) h += '<div class="banner upd">Version ' + esc(st.newVersion) + ' finns. ' +
    '<a href="#" onclick="showUpd();return false">Visa hur du uppdaterar</a></div>';
  if (st.podErr) h += '<div class="banner">' + esc(st.podErr) + '</div>';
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

  if (st.state.overrideUntil > Date.now() && c.mode !== 'manual' && !(st.state.coldUntil > Date.now())) {
    h += '<div class="banner">Automatiken är pausad till ' + fmtT(st.state.overrideUntil) + ' efter en manuell ändring.' +
      '<button class="sec full" onclick="busy(this, call(\'resume\'), \'Automatiken återupptagen\').then(function(){refresh()})">Återuppta nu</button></div>';
  }

  var modes = [['smart', 'Elpris'], ['manual', 'Manuell'], ['away', 'Borta'], ['off', 'Av']];
  h += '<div class="card"><h2>Läge</h2><div class="seg">' + modes.map(function (m) {
    return '<button class="' + (c.mode === m[0] ? 'on' : '') + '" onclick="setMode(\'' + m[0] + '\', this)">' + m[1] + '</button>';
  }).join('') + '</div>' + modeControl(st) + '</div>';
  if (c.mode === 'manual') h += manualCard();

  if (st.now) {
    h += '<div class="card"><div class="row between"><div><div class="mut">Elpris nu</div><div style="font-size:26px;font-weight:700">' + kr(st.now[1]) + ' kr/kWh</div></div>' +
      '<div style="text-align:right"><span class="pill ' + CLS[st.now[2]][1] + '">' + CLS[st.now[2]][0] + '</span></div></div>' +
      chartHtml(st.plan.filter(function (x) { return dayK(x[0]) === dayK(Date.now()); }), st.len) + '</div>';
  } else if (st.keys.tibber) {
    h += '<div class="card"><p class="mut">Inget elpris tillgängligt just nu.' + (st.priceErr ? ' ' + esc(st.priceErr) : '') + '</p></div>';
  }

  if (st.state.msg) h += '<p class="mut small">Senaste körning ' + (st.state.lastTick ? fmtT(st.state.lastTick) : '') + ': ' + esc(st.state.msg) + '</p>';
  render(h, true);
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
      h += '<p class="mut small" style="margin:10px 0 0;text-align:center">Billig el ' + deg(cheap) + '° · normal ' + deg(b) + '° · dyr el ' + deg(dear) + '°</p>';
    }
    h += '<p id="sendst" class="small" style="margin:6px 0 0;text-align:center;min-height:1.4em;color:var(--acc)">' + esc(S.sendMsg || '') + '</p>';
  } else if (c.mode === 'manual') {
    h += '<p class="mut" style="margin:10px 0 0">Appen styr inte pumpen automatiskt. Ställ in den här nedanför.</p>';
  } else {
    h += '<p class="mut" style="margin:10px 0 0">Pumpen hålls avstängd.</p>';
  }
  if (st.desired && c.mode !== 'manual') h += '<p style="margin:8px 0 0"><b>' + esc(st.desired.why) + '</b> → ' + esc(st.desired.text) + '</p>';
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
  later(function () {
    var p = {}; p[S.tdraftKey] = S.tdraft;
    call('saveSettings', p).then(function () { return done('Sparat ✓ Pumpen är uppdaterad'); }).catch(failed);
  });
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
  var h = '<h1>Historik</h1><div class="card"><div class="seg" style="grid-template-columns:1fr 1fr;margin-bottom:12px">' +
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
  if (!$('hc') || !document.querySelector('.seg')) return viewHistory();
  var segs = document.querySelectorAll('.card .seg button');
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
  var st = S.st, h = '<h1>Elpris</h1>';
  if (!st.keys.tibber) { render(h + '<div class="card"><p>Tibber är inte anslutet. En administratör kan lägga till det under Inställningar.</p></div>', true); return; }
  if (st.priceErr) h += '<div class="banner">' + esc(st.priceErr) + '</div>';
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
  if (!Object.keys(groups).some(function (k) { return k !== today; })) h += '<p class="mut">Morgondagens priser hämtas från kl. 18.</p>';
  if (st.priceFetched) h += '<p class="mut small">Elpriset hämtades senast ' + fmtDT(st.priceFetched) + '. Det hämtas en gång per dygn.</p>';
  var now = Date.now();
  var rows = st.plan.filter(function (x) { return x[0] + st.len > now; }).slice(0, st.len < 3600000 ? 96 : 30);
  h += '<div class="card"><h2>Plan</h2><ul class="list">' + rows.map(function (x) {
    return '<li class="row between"><span>' + (dayK(x[0]) === today ? '' : 'imorgon ') + fmtT(x[0]) + '</span><span>' + kr(x[1]) + ' kr</span>' +
      '<span><span class="pill ' + CLS[x[2]][1] + '">' + CLS[x[2]][0] + '</span></span><span style="text-align:right">' + deg(x[3]) + '°</span></li>';
  }).join('') + '</ul><p class="mut small">Måltemperatur gäller i läget Elpris.</p></div>';
  render(h, true);
}

/* ---------- Inställningar ---------- */
function numField(id, label, v, step) {
  return '<label>' + label + '</label><input id="' + id + '" type="number" inputmode="decimal" step="' + (step || 0.5) + '" value="' + esc(v) + '">';
}

function viewSettings() {
  var st = S.st, c = st.cfg, a = st.me.a, h = '<h1>Inställningar</h1>';
  h += '<div class="card"><h2>Temperaturer</h2>' +
    '<label>Pumpen används för</label><select id="s_pm"><option value="heat"' + (c.pumpMode === 'heat' ? ' selected' : '') + '>Värme</option><option value="cool"' + (c.pumpMode === 'cool' ? ' selected' : '') + '>Kyla</option></select>' +
    numField('s_comfort', 'Grundtemperatur (°C)', c.comfort) +
    numField('s_fb', 'Reservtemperatur om elpris saknas (°C)', c.fallbackTemp) +
    numField('s_boost', 'Höj så här mycket när elen är billig (°C)', c.boost) +
    numField('s_lower', 'Sänk så här mycket när elen är dyr (°C)', c.lower) +
    numField('s_min', 'Aldrig lägre än (°C, värme)', c.minTemp) +
    numField('s_away', 'Borta-temperatur (°C)', c.awayTemp) +
    numField('s_ch', 'Antal billiga timmar per dygn', c.cheapHours, 1) +
    numField('s_eh', 'Antal dyra timmar per dygn', c.expHours, 1) +
    numField('s_loa', 'Sänk bara om priset är över (öre/kWh, 0 = alltid)', c.lowerOnlyAbove, 1) +
    numField('s_cb', '"Jag fryser": höj så här mycket (°C)', c.coldBoost) +
    numField('s_chr', '"Jag fryser": så här länge (timmar)', c.coldHours) +
    numField('s_hd', '"Jag svettas": sänk så här mycket (°C)', c.hotDrop) +
    numField('s_hh', '"Jag svettas": så här länge (timmar)', c.hotHours) +
    numField('s_oh', 'Paus efter manuell ändring (timmar, 0 = ingen)', c.overrideHours, 1) +
    '<div class="chk"><input type="checkbox" id="s_re"' + (c.respectExternal ? ' checked' : '') + '><span>Pausa även när någon ändrar med fjärrkontrollen eller Sensibo-appen</span></div>' +
    '<button class="full" onclick="saveSettings(this)">Spara</button></div>';

  h += '<div class="card"><h2>Mitt konto</h2><p class="mut">Inloggad som <b>' + esc(st.me.n) + '</b>' + (a ? ' (administratör)' : '') + '</p>' +
    '<label>Nuvarande lösenord</label><input id="pw0" type="password" autocomplete="current-password">' +
    '<label>Nytt lösenord (minst 8 tecken)</label><input id="pw1" type="password" autocomplete="new-password">' +
    '<button class="sec full" onclick="changePw(this)">Byt lösenord</button>' +
    (BOOT.url && BOOT.k !== T ? '<p class="mut" style="margin-top:14px">Blir du utloggad när Safari stängs? Spara inloggningen i adressen och lägg sedan appen på hemskärmen.</p>' +
      '<a href="' + esc(keepUrl()) + '" target="_top"><button class="sec full">Håll mig inloggad på den här telefonen</button></a>' : '') +
    (BOOT.k && BOOT.k === T ? '<p class="mut small" style="margin-top:14px">Inloggningen är sparad i adressen. Dela inte den adressen. Logga ut avslutar den.</p>' : '') +
    '<button class="danger full" onclick="logout(this)">Logga ut</button></div>';

  if (a) {
    h += '<div class="card"><h2>Anslutningar</h2>' +
      '<p>Sensibo: ' + (st.keys.sensibo ? '✓ ' + esc(c.podName || 'ingen pump vald') : 'saknas') + '</p>' +
      '<p>Tibber: ' + (st.keys.tibber ? '✓ ' + esc(c.homeName || 'inget hem valt') : 'inte anslutet') + '</p>' +
      '<button class="sec full" onclick="S.guide={step:1};draw()">Kör guiden igen (byt nycklar, pump eller hem)</button></div>';

    h += '<div class="card"><h2>Användare</h2><div id="users"><span class="spin"></span></div>' +
      '<label>Namn</label><input id="nu_n">' +
      '<label>Lösenord (minst 8 tecken)</label><input id="nu_p" type="password" autocomplete="new-password">' +
      '<div class="chk"><input type="checkbox" id="nu_a"><span>Administratör (kan ändra nycklar, användare och uppdatera)</span></div>' +
      '<button class="sec full" onclick="addUser(this)">Lägg till användare</button></div>';

    h += '<div class="card" id="updcard"><h2>Uppdatering</h2><p class="mut">Installerad version: <b>' + esc(st.version) + '</b></p>' +
      '<label>GitHub-repo (ägare/repo)</label><input id="g_repo" autocapitalize="none" placeholder="n8j5zd9fds-droid/varmepump" value="' + esc(c.githubRepo) + '">' +
      '<label>Gren</label><input id="g_br" autocapitalize="none" value="' + esc(c.githubBranch) + '">' +
      '<label>GitHub-token (bara om repot är privat) ' + (st.keys.github ? '– sparad ✓' : '') + '</label>' +
      '<input id="g_tok" name="gh-token-field" type="text" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" data-1p-ignore data-lpignore="true" data-form-type="other" style="-webkit-text-security:disc" placeholder="' + (st.keys.github ? 'Lämna tomt för att behålla' : 'Behövs inte för publikt repo') + '">' +
      (st.keys.github ? '<button class="danger full" onclick="busy(this, call(\'setKey\', { which: \'github\', value: \'\' }), \'Token borttagen\').then(function(){refresh()})">Ta bort sparad token</button>' : '') +
      '<button class="sec full" onclick="saveRepo(this)">Spara repo</button>' +
      '<div id="upd">' + updHtml() + '</div>' +
      (S.upd && S.upd.newer ? '' : '<button class="full" onclick="checkUpd(this)">Sök efter uppdatering</button>') + '</div>';

    h += '<div class="card"><h2>Varningar via mejl</h2>' +
      '<p class="mut">Du får mejl om Sensibo slutar svara, elpriset saknas länge, det blir för kallt inne eller automatiken stannar. Och ett nytt mejl när det är löst.</p>' +
      '<label>Mejladresser (högst 3, separera med komma)</label><input id="a_em" type="email" multiple autocapitalize="none" value="' + esc(c.alertEmails) + '">' +
      numField('a_lt', 'Varna om det blir kallare än (°C inne, 0 = av)', c.alertLowTemp) +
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
  if (a) call('users').then(drawUsers).catch(function () {});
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
  busy(btn, call('saveSettings', {
    pumpMode: val('s_pm'), comfort: val('s_comfort'), fallbackTemp: val('s_fb'), boost: val('s_boost'), lower: val('s_lower'), minTemp: val('s_min'),
    awayTemp: val('s_away'), cheapHours: val('s_ch'), expHours: val('s_eh'), lowerOnlyAbove: val('s_loa'),
    coldBoost: val('s_cb'), coldHours: val('s_chr'), hotDrop: val('s_hd'), hotHours: val('s_hh'), overrideHours: val('s_oh'), respectExternal: $('s_re').checked
  }), 'Sparat').then(function () { refresh(); });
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
  busy(btn, call('checkUpdate')).then(function (r) {
    S.upd = r;
    if (!r.newer) S.st.newVersion = '';
    draw();
  }).catch(function (e) { $('upd').innerHTML = errHtml(e.message); });
}
/* Från startsidans banner: gå till Inställningar och hämta den nya koden direkt. */
function showUpd() {
  S.tab = 'settings'; draw();
  setTimeout(function () {
    var c = $('updcard'); if (c) c.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (!(S.upd && S.upd.newer)) { var b = c && c.querySelector('button.full:last-child'); checkUpd(b); }
  }, 50);
}
/* Steg-för-steg-guide för att klistra in den nya versionen. */
function updHtml() {
  var r = S.upd;
  if (!r) return '';
  if (!r.newer) return '<p>Du har senaste versionen (' + esc(r.current) + ').</p>';
  var n = 1, h = '<div class="updguide"><h2 style="margin-top:14px">Uppdatera till ' + esc(r.remote) + '</h2><ol>';
  h += '<li><b>Kopiera koden</b> med knappen här under.</li>';
  h += '<li>Öppna <a href="https://script.google.com/home" target="_blank">script.google.com</a> (i datorläge), projektet <b>Värmepumpen</b> och filen <b>Kod.gs</b>.</li>';
  h += '<li>Tryck i koden, välj <b>Markera alla</b> och sedan <b>Klistra in</b>. Spara med disketten.</li>';
  if (r.manifest) h += '<li><b>Behörigheterna har ändrats:</b> kopiera manifestet med den andra knappen, öppna <b>appsscript.json</b>, markera allt, klistra in och spara. Välj sedan <b>Kod.gs</b>, funktionen <b>setup</b>, tryck <b>Kör</b> och godkänn.</li>';
  h += '<li><b>Implementera → Hantera implementeringar</b> → pennan → Version: <b>Ny version</b> → <b>Implementera</b>. (Inte Ny implementering – då byter appen adress.)</li>';
  h += '<li>Kom tillbaka hit och tryck <b>Ladda om appen</b>.</li></ol>';
  h += '<button class="full" onclick="copyText(\'newcode\', this, \'Kopiera koden\')">Kopiera koden</button>';
  if (r.manifest) h += '<button class="sec full" onclick="copyText(\'newman\', this, \'Kopiera manifestet\')">Kopiera manifestet</button>';
  h += '<a href="' + esc(r.url || '') + '" target="_top"><button class="sec full">Ladda om appen</button></a>';
  h += '<textarea id="newcode" readonly spellcheck="false" class="copysrc">' + esc(r.src) + '</textarea>';
  if (r.manifest) h += '<textarea id="newman" readonly spellcheck="false" class="copysrc">' + esc(r.manifest) + '</textarea>';
  h += '<p class="mut small">Fungerar inte kopieringen: tryck i rutan, välj Markera alla och Kopiera.</p></div>';
  return h;
}
/* Kopierar en textrutas innehåll. execCommand först (fungerar i Safari inne i appens ram), sedan Clipboard API. */
function copyText(id, btn, label) {
  var ta = $(id);
  function ok() { btn.textContent = 'Kopierat ✓ (' + Math.round(ta.value.length / 1000) + ' kB)'; setTimeout(function () { btn.textContent = label; }, 4000); }
  function manual() { ta.focus(); ta.setSelectionRange(0, ta.value.length); btn.textContent = 'Markerat – tryck Kopiera i menyn'; }
  var done = false;
  try {
    ta.readOnly = false;
    ta.focus(); ta.select(); ta.setSelectionRange(0, ta.value.length);
    done = document.execCommand('copy');
  } catch (e) { done = false; }
  ta.readOnly = true; ta.blur();
  try { window.getSelection().removeAllRanges(); } catch (e) {}
  if (done) return ok();
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(ta.value).then(ok, manual);
  else manual();
}
/* Visar felet med radbrytningar och klickbara länkar (t.ex. Googles länk till Cloud-projektet). */
function errHtml(msg) {
  var t = esc(msg).replace(/(https:\/\/[^\s<]+[^\s<.,)])/g, '<a href="$1" target="_blank">$1</a>');
  return '<p class="err" style="white-space:pre-wrap;overflow-wrap:anywhere">' + t + '</p>';
}
function saveAlerts(btn) {
  busy(btn, call('saveSettings', { alertEmails: val('a_em'), alertLowTemp: val('a_lt') }), 'Sparat').then(function () { refresh(); });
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
      (st.keys.sensibo ? '<button class="sec full" onclick="loadPods(this)">Behåll nyckeln och välj pump</button>' : '') +
      '<div id="pods"></div></div>';
  } else if (g.step === 2) {
    h += '<div class="card"><h2>2. Tibber (elpris)</h2>' +
      '<p class="mut">Öppna <a href="https://developer.tibber.com/settings/access-token" target="_blank">developer.tibber.com</a>, logga in med ditt Tibber-konto och kopiera din access token.</p>' +
      (st.keys.tibber ? '<p>✓ En token är redan sparad.</p>' : '') +
      '<label>Tibber access token</label><textarea id="k_t" autocapitalize="none" autocomplete="off" spellcheck="false"></textarea>' +
      '<button class="full" onclick="saveTibber(this)">' + (st.keys.tibber ? 'Spara ny token' : 'Spara och testa') + '</button>' +
      (st.keys.tibber ? '<button class="sec full" onclick="loadHomes(this)">Behåll token och välj hem</button>' : '') +
      '<div id="homes"></div>' +
      '<button class="ghost full" onclick="skipTibber(this)">Hoppa över (ingen elprisstyrning)</button></div>';
  } else if (g.step === 3) {
    h += '<div class="card"><h2>3. Temperaturer</h2>' +
      '<label>Pumpen används för</label><select id="s_pm"><option value="heat"' + (c.pumpMode === 'heat' ? ' selected' : '') + '>Värme</option><option value="cool"' + (c.pumpMode === 'cool' ? ' selected' : '') + '>Kyla</option></select>' +
      numField('s_comfort', 'Grundtemperatur (°C)', c.comfort) +
      numField('s_boost', 'Höj när elen är billig (°C)', c.boost) +
      numField('s_lower', 'Sänk när elen är dyr (°C)', c.lower) +
      numField('s_min', 'Aldrig lägre än (°C)', c.minTemp) +
      numField('s_ch', 'Antal billiga timmar per dygn', c.cheapHours, 1) +
      numField('s_eh', 'Antal dyra timmar per dygn', c.expHours, 1) +
      '<p class="mut small">Du kan ändra allt detta senare under Inställningar.</p>' +
      '<button class="full" onclick="guideTemps(this)">Nästa</button></div>';
  } else {
    h += '<div class="card"><h2>4. Klart!</h2>' +
      '<p>Pump: <b>' + esc(c.podName) + '</b><br>Tibber: <b>' + esc(c.homeName || 'inte ansluten') + '</b></p>' +
      '<p class="mut">När du trycker på Starta skapas automatiken som körs var 5:e minut, och läget sätts till ' + (c.homeId ? '<b>Elpris</b>' : '<b>Manuell</b>') + '.</p>' +
      '<p class="mut">Lägg till fler personer (t.ex. din partner) under Inställningar → Användare.</p>' +
      '<button class="full" onclick="finish(this)">Starta</button></div>';
  }
  if (g.step > 1) h += '<button class="ghost" onclick="S.guide.step--;draw()">‹ Tillbaka</button>';
  if (st.configured) h += '<button class="ghost" style="float:right" onclick="S.guide=null;draw()">Avbryt guiden</button>';
  render(h, false);
}

function podList(pods) {
  var el = $('pods'); if (!el) return;
  if (!pods.length) { el.innerHTML = '<p class="err">Inga enheter hittades på kontot.</p>'; return; }
  el.innerHTML = '<label>Välj pump</label>' + pods.map(function (p) {
    return '<button class="pick' + (p.id === S.st.cfg.podId ? ' on' : '') + '" onclick="pickPod(\'' + esc(p.id) + '\', this)">' + esc(p.name) +
      (p.temp != null ? ' <span class="mut">· ' + deg(p.temp) + '°</span>' : '') + '</button>';
  }).join('');
}
function saveSensibo(btn) {
  busy(btn, call('setKey', { which: 'sensibo', value: val('k_s') }), 'Nyckeln fungerar!').then(function (r) {
    S.st.keys.sensibo = true; $('k_s').value = ''; podList(r.pods);
  });
}
function loadPods(btn) { busy(btn, call('listPods')).then(podList); }
function pickPod(id, btn) {
  busy(btn, call('selectPod', { id: id })).then(function (r) {
    S.st.cfg.podId = r.id; S.st.cfg.podName = r.name; S.guide.step = 2; draw();
  });
}
function homeList(homes) {
  var el = $('homes'); if (!el) return;
  if (!homes.length) { el.innerHTML = '<p class="err">Inga hem hittades.</p>'; return; }
  el.innerHTML = '<label>Välj hem</label>' + homes.map(function (x) {
    return '<button class="pick' + (x.id === S.st.cfg.homeId ? ' on' : '') + '" onclick="pickHome(\'' + esc(x.id) + '\', this)">' + esc(x.name) + '</button>';
  }).join('');
}
function saveTibber(btn) {
  busy(btn, call('setKey', { which: 'tibber', value: val('k_t') }), 'Token fungerar!').then(function (r) {
    S.st.keys.tibber = true; $('k_t').value = ''; homeList(r.homes);
  });
}
function loadHomes(btn) { busy(btn, call('listHomes')).then(homeList); }
function pickHome(id, btn) {
  busy(btn, call('selectHome', { id: id })).then(function (r) {
    S.st.cfg.homeId = r.id; S.st.cfg.homeName = r.name; S.guide.step = 3; draw();
  });
}
function skipTibber(btn) {
  if (S.st.keys.tibber && !confirm('Ta bort Tibber-anslutningen?')) return;
  busy(btn, call('skipTibber')).then(function () { S.st.keys.tibber = false; S.st.cfg.homeId = ''; S.st.cfg.homeName = ''; S.guide.step = 3; draw(); });
}
function guideTemps(btn) {
  var p = { pumpMode: val('s_pm'), comfort: val('s_comfort'), boost: val('s_boost'), lower: val('s_lower'), minTemp: val('s_min'), cheapHours: val('s_ch'), expHours: val('s_eh') };
  busy(btn, call('saveSettings', p)).then(function () {
    Object.keys(p).forEach(function (k) { S.st.cfg[k] = k === 'pumpMode' ? p[k] : Number(p[k]); });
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
