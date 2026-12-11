# Värmepumpen

Mobil webbapp som styr en luftvärmepump via **Sensibo**, med elprisstyrning via **Tibber**.
Körs gratis i Google Apps Script, i ditt eget Google-konto.

## Så är koden uppdelad

| Fil | Vad |
|---|---|
| [`Code.gs`](Code.gs) | **Laddaren.** Klistras in i `Kod.gs` en gång och ändras inte vid uppdateringar. |
| [`appsscript.json`](appsscript.json) | Manifestet med behörigheterna. Klistras in en gång. |
| [`app/app.js`](app/app.js) | Själva appen. Klistras **inte** in – laddaren hämtar den. |
| [`app/app.json`](app/app.json) | Version, storlek och SHA-256 för `app.js`. Laddaren kontrollerar mot den. |
| [`reserv/Code-1.7.5.gs`](reserv/Code-1.7.5.gs) | Gamla enfilsversionen 1.7.5, om laddaren mot förmodan inte fungerar. |

**Uppdatera:** en administratör trycker *Inställningar → Uppdatering → Sök efter uppdatering → Uppdatera till …*.
Laddaren hämtar `app.json` och `app.js` från `raw.githubusercontent.com`, kontrollerar storlek, hashsumma,
versionsrad, slutmarkering och att koden går att starta, och sparar den komprimerad (gzip + base64, bitar om
8 000 tecken) i Script Properties. Den nya versionen kopplas in först när den har lästs tillbaka och kontrollerats.
Blir något fel körs den gamla versionen vidare. Appen körs alltid från den sparade kopian, aldrig direkt från GitHub.

**Återställ förra versionen** byter tillbaka till den förra sparade versionen (och tillbaka igen om du vill).
Startar appen inte alls visas en reservsida med samma knappar. Är du inte inloggad där: kör `setup` i
redigeraren – går den sparade appen inte att starta byts den automatiskt mot förra versionen.

Inget annat i Script Properties rörs: nycklar, användare, inställningar och historik ligger kvar.
Två appversioner tar cirka 90 kB, så allt ryms med god marginal under Googles gräns på 500 kB.
Uppdateringen avbryts om det skulle bli över 400 kB.

## Installera en egen kopia (iPhone, ca 10 minuter)

Allt hamnar i *ditt* Google-konto. Inga nycklar eller data följer med från någon annan.

1. **Datorläge:** öppna <https://script.google.com> i Safari, tryck **aA** i adressfältet → **Begär datorwebbplats**.
2. **Nytt projekt:** tryck *Nytt projekt*, tryck på *Namnlöst projekt* och döp det till **Värmepumpen**.
3. **Laddaren:** öppna [`Code.gs`](https://raw.githubusercontent.com/n8j5zd9fds-droid/varmepump/main/Code.gs)
   i en ny flik, håll fingret på texten → *Markera alla* → *Kopiera*. I redigeraren: tryck i `Kod.gs`,
   markera allt, klistra in och spara (disketten).
4. **Manifestet:** kugghjulet *Projektinställningar* → kryssa i *Visa manifestfilen "appsscript.json" i
   redigeraren*. Öppna `appsscript.json`, markera allt och klistra in innehållet i
   [`appsscript.json`](https://raw.githubusercontent.com/n8j5zd9fds-droid/varmepump/main/appsscript.json). Spara.
5. **Kör setup:** öppna `Kod.gs`, välj **setup** i rullistan och tryck **▷ Kör**. Godkänn:
   *Granska behörigheter* → ditt konto → *Avancerat* → *Gå till Värmepumpen (osäkert)* → *Tillåt*.
   Setup hämtar appen från GitHub och skapar triggers. Körningsloggen visar din **installationskod** – skriv upp den.
6. **Implementera:** *Implementera → Ny implementering* → kugghjulet → **Webbapp**.
   *Kör som:* **Jag**, *Vem har åtkomst:* **Alla** → *Implementera*. Kopiera adressen som slutar på `/exec`.
7. **Öppna adressen** i Safari. (Säger sidan att appen inte är installerad: tryck *Hämta appen*.)
   Skapa ditt konto med installationskoden och följ guiden: Sensibo-nyckel → pump → Tibber-token → hem →
   temperaturer → Starta. Tryck *Fortsätt* för att förbli inloggad och lägg appen på hemskärmen
   (*Dela → Lägg till på hemskärmen*).

Senare uppdateringar görs bara med knappen i appen – du behöver aldrig klistra in kod igen.
Uppdateringarna hämtas från repot under *Inställningar → Uppdatering* (förvalt `n8j5zd9fds-droid/varmepump`).

### Byta från den gamla enfilsversionen (1.x)

Klistra in `Code.gs` (laddaren) i `Kod.gs` i stället för den gamla koden, kör **setup** och välj
*Implementera → Hantera implementeringar* → pennan → *Version: Ny version* → *Implementera*.
`appsscript.json` behöver inte ändras. Adressen, kontona och inställningarna är desamma.

## Hur elprisstyrningen fungerar

Varje dygn markeras de *N* billigaste timmarna som **billiga** (temperaturen höjs, värme lagras i huset)
och de *M* dyraste som **dyra** (temperaturen sänks, aldrig under din minimigräns).
Övrig tid gäller grundtemperaturen. Automatiken läser av rumstemperaturen och pumpen var 5:e minut
och skickar bara kommandon till pumpen när något behöver ändras.

Elpriset hämtas **en gång per dygn**, kl. 18:00 (morgondagens priser publiceras runt kl. 13, så det
finns god marginal). Då har appen priser för resten av dagen och hela morgondagen. Lyckas det inte görs
ett nytt försök en gång i timmen – aldrig oftare. Saknas morgondagens priser fortfarande kl. 22 får du
ett mejl (och ett till när de kommit). Finns inget pris när dygnet börjar går pumpen i läget Elpris på
**reservtemperaturen** (standard 20°, ändras under Inställningar) tills priserna kommer. När du öppnar appen visas senaste
avläsningen (högst 5 minuter gammal) utan nya anrop; *Uppdatera* hämtar ett färskt värde.

Lägen: **Elpris** (automatik), **Manuell** (du styr pumpen själv), **Borta** (fast låg temperatur), **Av**.
Knapparna − och + på startsidan ändrar grundtemperaturen i läget Elpris, borta-temperaturen i läget
Borta och pumpen direkt i läget Manuell. Ändringen skickas automatiskt en sekund efter sista trycket.

**Jag fryser / Jag svettas** – två stora knappar på startsidan. *Jag fryser* höjer temperaturen
(standard +2° över grundtemperaturen) och *Jag svettas* sänker den (standard −2°) i en begränsad tid
(standard 2 h), oavsett elpris. Tryck igen för att förlänga, eller *Avbryt*. När tiden är slut tar
automatiken över igen; i manuellt läge återställs pumpen till hur den var innan.

Ändrar någon pumpen manuellt (i appen, med fjärrkontrollen eller i Sensibo-appen) pausas automatiken
i det antal timmar du valt (standard 3 h), så att den inte kör över er.

## Historik och varningar

Fliken **Historik** visar innetemperatur, inställd temperatur och elpris för senaste dygnet eller 3 dygn
(en mätpunkt var 15:e minut).

Under *Inställningar → Varningar via mejl* anger du upp till 3 mejladresser. Du får mejl när
- Sensibo inte svarar eller enheten är offline (efter 30 min),
- morgondagens elpris fortfarande saknas kl. 22 (i läget Elpris),
- det varit kallare inne än din gräns i 30 min (standard 15°, 0 = av),
- automatiken har stannat (kontrolleras varje natt, triggers återskapas automatiskt),

och ett nytt mejl när problemet är löst. Mejlen skickas från ditt eget Gmail (gratis, max 100 per dygn).

> Behörigheten för mejl ingår i `appsscript.json`. Om du installerade en äldre version utan den:
> tryck på Uppdatera i appen och kör sedan `setup` en gång i redigeraren för att godkänna.

## Säkerhet

- Egna konton med lösenord. Lösenorden lagras som PBKDF2-SHA256 med salt, aldrig i klartext.
- Inloggningen ger en sessionstoken som gäller i 90 dagar och förlängs varje dag appen används.
  Utloggning och lösenordsbyte avslutar sessioner.
- **Förbli inloggad:** Safari raderar lagringen i appens ram när Safari stängs. Efter inloggningen kan du
  därför spara inloggningen i appens adress (`…/exec?k=…`) och lägga den på hemskärmen. Dela inte den
  adressen – ge andra den vanliga adressen. *Logga ut* gör den ogiltig.
- Skydd mot gissning: 5 fel för ett namn ger 15 minuters spärr, och 30 fel totalt spärrar all inloggning i en timme.
- Första kontot kräver installationskoden från körningsloggen, så ingen annan med länken kan ta över appen.
- Sensibo-, Tibber- och GitHub-nycklar ligger i *Skriptegenskaper* och skickas aldrig till webbläsaren.
- Bara administratörer kan ändra nycklar, användare och uppdatera. Laddaren kontrollerar själv
  administratörens session, så *Uppdatera* och *Återställ* fungerar även om en appversion är trasig.
- Koden hämtas från GitHub-repot under *Inställningar → Uppdatering*. Den som kan ändra i det repot
  bestämmer vilken kod som körs när du trycker på Uppdatera – använd bara ett repo du litar på.

**Glömt lösenordet?** I redigeraren: *Projektinställningar → Skriptegenskaper* → ta bort egenskapen `users`.
Kör sedan `setup` igen för att få en ny installationskod. Övriga inställningar finns kvar.

## Kvoter och data

288 körningar per dygn (var 5:e minut) med ett anrop till Sensibo vardera, plus normalt ett anrop till Tibber
per dygn: cirka 300 av 20 000 tillåtna UrlFetch per dygn. Varje körning packar upp den sparade appen
(en bråkdel av en sekund), så triggertiden blir runt 5–15 minuter av 90. GitHub anropas en gång per natt
(bara den lilla versionsfilen) och när du trycker på Uppdatera.
Anropen görs från Googles servrar – din mobildata används bara när du har appen öppen.
