/**
 * Laddartest för Värmepumpen.
 *
 * Testar att kod som sparats komprimerad i Script Properties kan laddas med
 * new Function och köras både från webbappen (google.script.run) och från en
 * tidsstyrd trigger – precis som den riktiga laddaren kommer att göra.
 *
 * Kör i ett NYTT, separat projekt (inte i Värmepumpen). Ta bort projektet efteråt.
 * 1. Kör funktionen starta och godkänn.
 * 2. Implementera som webbapp och öppna adressen.
 * 3. Vänta 2 minuter, tryck Kör igen. Kör sedan stoppa.
 */

// "Appen" som ska laddas. Den sparas i Script Properties och körs därifrån.
const TESTAPP_SRC_ = String.raw`
const TEST_VERSION = 'T1';
function doGet(e) {
  return HtmlService.createHtmlOutput(
    '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<body style="font:18px -apple-system,sans-serif;padding:16px;line-height:1.5">' +
    '<h2>Laddartest</h2><div id="out">Anropar google.script.run …</div>' +
    '<button onclick="go()" style="font-size:18px;padding:12px 18px;margin-top:16px">Kör igen</button>' +
    '<script>function go(){var o=document.getElementById("out");o.textContent="Anropar …";' +
    'google.script.run.withSuccessHandler(function(r){o.innerHTML=r})' +
    '.withFailureHandler(function(e){o.textContent="FEL: "+e.message}).api("ping")}go()</script></body>'
  ).setTitle('Laddartest');
}
function api(action) {
  const p = PropertiesService.getScriptProperties();
  const n = +(p.getProperty('tick_n') || 0);
  const last = p.getProperty('tick_last') || '';
  let h = '✅ <b>google.script.run</b> → laddad kod svarade (version ' + TEST_VERSION + ', åtgärd ' + action + ').<br>';
  h += n > 0
    ? '✅ <b>Tidsstyrd trigger</b> har kört laddad kod ' + n + ' gånger, senast ' + last + '.<br><br><b>Allt fungerar.</b> Kör funktionen <b>stoppa</b> och ta bort projektet.'
    : '⏳ Triggern har inte körts än. Vänta 1–2 minuter och tryck <b>Kör igen</b>.';
  return h;
}
function tick() {
  const p = PropertiesService.getScriptProperties();
  p.setProperty('tick_n', String(+(p.getProperty('tick_n') || 0) + 1));
  p.setProperty('tick_last', Utilities.formatDate(new Date(), 'Europe/Stockholm', 'HH:mm:ss'));
}
`;

/** Sparar testappen komprimerad i bitar och skapar en trigger var minut. */
function starta() {
  const b64 = Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(TESTAPP_SRC_, 'text/plain')).getBytes());
  const parts = {};
  let n = 0;
  for (let i = 0; i < b64.length; i += 200) parts['t_' + (n++)] = b64.slice(i, i + 200); // flera bitar
  parts.t_n = String(n);
  parts.tick_n = '0';
  parts.tick_last = '';
  PropertiesService.getScriptProperties().setProperties(parts);
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(1).create();
  console.log('Sparade testappen i ' + n + ' bitar (' + b64.length + ' tecken). Trigger skapad.');
  console.log('Test i redigeraren: ' + app_().api('redigeraren').replace(/<[^>]+>/g, ''));
  console.log('Nästa steg: Implementera → Ny implementering → Webbapp → Kör som: Jag, Åtkomst: Alla.');
}

/** Tar bort triggern och testdatan. */
function stoppa() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  PropertiesService.getScriptProperties().deleteAllProperties();
  console.log('Trigger och testdata borttagna. Du kan nu ta bort projektet.');
}

// ---- Laddaren: tunna globala funktioner som laddar och kör den sparade koden ----
let APP_ = null;
function app_() {
  if (APP_) return APP_;
  const p = PropertiesService.getScriptProperties();
  const n = +(p.getProperty('t_n') || 0);
  if (!n) throw new Error('Ingen sparad kod – kör starta först.');
  let b64 = '';
  for (let i = 0; i < n; i++) b64 += p.getProperty('t_' + i);
  const src = Utilities.ungzip(Utilities.newBlob(Utilities.base64Decode(b64), 'application/x-gzip')).getDataAsString('UTF-8');
  APP_ = new Function(src + '\n;return { doGet: doGet, api: api, tick: tick };')();
  return APP_;
}
function doGet(e) { return app_().doGet(e); }
function api(action) { return app_().api(action); }
function tick() { app_().tick(); }
