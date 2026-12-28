# Värmepumpen

Mobil webbapp som styr en eller flera luftvärmepumpar via **Sensibo**, med elprisstyrning efter
spotpriset från [elprisetjustnu.se](https://www.elprisetjustnu.se) (ingen nyckel eller avtal behövs).
Körs gratis i Google Apps Script, i ditt eget Google-konto.

## Så är koden uppdelad

| Fil | Vad |
|---|---|
| [`Code.gs`](Code.gs) | **Laddaren.** Klistras in i `Kod.gs` en gång och ändras inte vid uppdateringar. |
| [`appsscript.json`](appsscript.json) | Manifestet med behörigheterna. Klistras in en gång. |
| [`src/app.js`](src/app.js) | Läsbar källkod. Ändra här. |
| [`app/app.js`](app/app.js) | Samma app utan kommentarer och onödiga blanksteg, byggd av `node tools/bygg.js` (kör `npm install` först). Laddaren hämtar alltid just den här filen. Klistras **inte** in. |
| [`app/app.json`](app/app.json) | Version, storlek och SHA-256 för `app.js`. Laddaren kontrollerar mot den. |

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
   Skapa ditt konto med installationskoden och följ guiden: Sensibo-nyckel → pump → elområde och
   temperaturer → Starta. Tryck *Fortsätt* för att förbli inloggad och lägg appen på hemskärmen
   (*Dela → Lägg till på hemskärmen*).

Senare uppdateringar görs bara med knappen i appen – du behöver aldrig klistra in kod igen.
Uppdateringarna hämtas från repot under *Inställningar → Uppdatering* (förvalt `n8j5zd9fds-droid/varmepump`).

### Byta från den gamla enfilsversionen (1.x)

Klistra in `Code.gs` (laddaren) i `Kod.gs` i stället för den gamla koden, kör **setup** och välj
*Implementera → Hantera implementeringar* → pennan → *Version: Ny version* → *Implementera*.
`appsscript.json` behöver inte ändras. Adressen, kontona och inställningarna är desamma.

## Flera hus

Appen kan styra flera hus (till exempel *Hemma* och *Stugan*), med varsin pump på **samma Sensibo-konto**.
Väljaren högst upp byter hus. Varje hus har egen pump, egna inställningar, eget läge, egen
*Jag fryser*, egen historik och egna varningar. Lägg till, byt namn, välj pump och ta bort under
*Inställningar → Hus och pumpar*. Där väljer administratören också **vem som ser huset**: alla användare,
eller bara de som kryssas i (administratörer ser alltid alla hus).

Uppdaterar du från 2.0.x blir din pump och alla inställningar huset **Hemma**, med elområde SE3 –
kontrollera elområdet under Inställningar. Tibber-token och Tibber-hem raderas vid uppdateringen.

## Hur elprisstyrningen fungerar

Per hus väljer du **elområde** (SE1–SE4), om priset ska visas **inkl. moms** och ditt **påslag** i öre/kWh
(läggs på spotpriset före moms). Visat pris = (spotpris + påslag) × 1,25 med moms.

Varje **kalenderdygn (00–24)** markeras de *N* billigaste timmarna som **billiga** (temperaturen höjs, värme lagras i huset)
och de *M* dyraste som **dyra** (temperaturen sänks, aldrig under din minimigräns).
Övrig tid gäller grundtemperaturen. Styrningen sker per **hel timme**: när elprisetjustnu.se har
kvartspriser räknas timpriset som snittet av timmens fyra kvartar, och både Elpris-grafen och historiken
visar timpriser. Börvärdet ändras alltså bara vid timskifte, och automatiken väntar dessutom minst
**60 minuter** mellan två automatiska ändringar (*Minsta tid mellan automatiska ändringar*, per hus, 0 = av).
Det du själv gör i appen (läge, − och +, Jag fryser) skickas direkt. Temperaturerna som visas
(billig el / normal / dyr el) är de som faktiskt skickas, avrundade till de steg pumpen klarar.
Per hus väljer du *När pumpen inte klarar den beräknade temperaturen*: **Närmast högre** (bekvämt, standard)
eller **Närmast lägre** (sparar mest; vid kyla tvärtom). *Aldrig lägre än* gäller alltid som golv. Har
värdet avrundats visar startsidan det, t.ex. *dyr el 10° (pumpen klarar inte 11°)*.
Automatiken läser av rumstemperaturen och pumpen var 5:e minut och skickar bara kommandon när något behöver ändras.

Elpriset hämtas från elprisetjustnu.se (kvartspriser blir timpriser). Morgondagens priser hämtas
från **kl. 13:30** och sedan **var 15:e minut** tills de finns kompletta, som längst till kl. 23:00. Ett dygn
godkänns bara om datumet stämmer och alla kvartar/timmar finns (96 kvartar, 92 eller 100 när sommartid
börjar/slutar). Tomma, ofullständiga eller felaktiga svar sparas aldrig och skriver aldrig över giltiga priser.
Saknas morgondagens priser kl. 16 visar startsidan *Morgondagens priser är försenade*. Saknas de kl. 23 får
du ett mejl och pumpen går på **grundtemperaturen** tills priserna finns (appen fortsätter efter midnatt att
försöka hämta dagens priser var 15:e minut). Svarar sidan inte används de priser som redan är sparade.

Billiga och dyra timmar väljs för varje kalenderdygn för sig och **bara efter verkliga priser**.
Fliken Elpris visar staplar för *Idag* och *Imorgon* (från 13:30, när priserna finns) i exakt de färger
pumpen styrs efter. När du öppnar appen visas senaste
avläsningen (högst 5 minuter gammal) utan nya anrop; *Uppdatera* hämtar ett färskt värde.

Lägen: **Elpris** (automatik), **Manuell** (du styr pumpen själv), **Borta** (fast låg temperatur), **Av**.
Knapparna − och + på startsidan ändrar grundtemperaturen i läget Elpris, borta-temperaturen i läget
Borta och pumpen direkt i läget Manuell. Ändringen skickas automatiskt en sekund efter sista trycket.

**Jag fryser / Jag svettas** – två stora knappar på startsidan. *Jag fryser* höjer temperaturen
(standard +2° över grundtemperaturen) och *Jag svettas* sänker den (standard −2°) i en begränsad tid
(standard 2 h), oavsett elpris. Tryck igen för att förlänga, eller *Avbryt*. När tiden är slut tar
automatiken över igen; i manuellt läge återställs pumpen till hur den var innan.

Ändrar någon pumpen med fjärrkontrollen eller i Sensibo-appen **tar den ändringen över**: appen skickar
inga kommandon till pumpen förrän någon trycker på något i appen – väljer ett läge (t.ex. *Elpris*), trycker
− eller + på startsidan eller *Jag fryser* / *Jag svettas*. Det finns ingen tidsgräns. Startsidan visar
*Fjärrkontrollen styr sedan [tid] – tryck Elpris för att återuppta*. Historik och varningar (kallt inne,
Sensibo offline) fungerar som vanligt under tiden. Kryssrutan *Låt fjärrkontrollen ta över* kan stängas
av per hus – till exempel i en stuga som hyrs ut: då ställer appen tillbaka pumpen inom 5 minuter.

## Prisgissning 7 dygn

Under staplarna visar fliken Elpris en linjegraf från aktuell timme till och med 6 dagar framåt, timme för timme (timmar som passerat visas inte).
Verkliga priser är en heldragen linje, gissningen en streckad linje med ett skuggat band för osäkerheten
(bredare ju längre fram). Ett lodrätt streck visar var kända priser slutar. Tryck på grafen för pris och tid.

### SE3: fyra modeller och en sammanvägd

Fliken Elpris visar fem likadana 7-dygnsgrafer under varandra. **Sammanvägd** är det raka snittet av de modeller
som finns just då och bestämmer alla råd (*Troligen billigaste dygn*, *Billigaste 4 timmar*, laddrådet).
Under grafen står vilka modeller som är med. Alla fem har samma skala när de visar samma dygn.

- **Modell 1** är modellen från 2.7.2, oförändrad: dygnsmedel ur de senaste 90 dygnen (halveringstid 20 dygn) med
  temperatur i Stockholm, vind i Göteborg/Karlstad, Sundsvall och nordvästra Tyskland samt helg/röd dag, och
  dygnsformen från vardagar (14 dygn) och helger (28 dygn). Vind får aldrig höja priset, mellandagar får halva
  helgavdraget, starten dras till sista kända timpriset (exp(−timmar/12)) och språng vid midnatt begränsas.
- **Modell 2** är en ridge-regression per timme (24 st) och per dygn framåt (1–6) på asinh(pris/30): senaste
  dygnens priser, kalender och dygnsmedel av temperatur, vindkraft (100 m, omräknad till effekt) och sol i Sverige,
  Danmark och Tyskland, både för dygnet och som skillnad mot sista kända dygnet. Halveringstid 90 dygn, högst
  270 dygn, λ = 0,6 × viktsumman, timankare exp(−timmar/12). Varje dygn framåt tränas på väderprognoser som var
  lika gamla då. Den tränas om när nya priser eller nytt väder kommer.
- **Modell 3 (öppen)** är den öppna prognosen [8bitcat Elprisprognos](https://8bitcat.github.io/elprisprognos/)
  (CC BY 4.0). Var det sista kända dygnet en gissning i filen flyttas prognosen mot det verkliga priset, annars
  används den som den är. Filen behandlas som ren data och godkänns bara om området, enheten, antalet timmar och
  priserna är rimliga och den är högst 48 timmar gammal.
- **Modell 4 (Chronos)** (från 2.9.0) är Chronos-2 från Amazon, uträknad varje dag av 8bitcat (CC BY 4.0). Den ligger i
  samma fil som modell 3 och hanteras på samma sätt.

Fel per timme i öre/kWh exkl. moms, räknat med appens egen kod och bara det som var känt kl. 13:30 varje dag:

| Dygn framåt | 1 | 3 | 5 |
|---|---|---|---|
| Hela 2026: modell 1 → sammanvägd | 22,4 → 20,6 | 30,5 → 28,3 | 33,3 → 32,1 |
| 28 okt–26 dec: modell 1 → sammanvägd | 36,2 → 32,7 | 47,6 → 42,3 | 54,8 → 50,2 |

Den öppna prognosen finns bara från slutet av oktober 2026, så före dess är den sammanvägda snittet av modell 1 och 2.
Gissningen är osäkrast vid snabba prisfall och pristoppar och för dygn 4–6.

**Bläddra bakåt.** Varje graf har knapparna ‹, *Idag* och › (håll inne för att bläddra fortare, minst 60 dygn).
Då visas verkligt pris heldraget och gissningen streckad, även för idag och imorgon. Gissningen är den som gjordes när
dygnet var det första okända: gissningen för 24 december gjordes 22 december ca 13:30, när priset för 23 december kom.
Den låses då och skrivs aldrig över. Grå = *testat bakåt* (räknat i efterhand med bara det som var känt då, från
28 oktober 2026), orange = *skarpt* (appens egna gissningar). Var en modell inte med visas *saknas*. Tryck på ett dygn för
tid, verkligt och gissat pris, när gissningen gjordes och dygnets medelfel. Historiken hämtas först när du bläddrar.

**Ladda bilen – i natt eller vänta?** Kortet överst i Elpris jämför billigaste sammanhängande timmar i natt med de
närmaste nätterna. Kända priser används när de finns, annars den sammanvägda gissningen. Säkerheten är hur ofta rådet blev
rätt i testet vid lika stor gissad skillnad och lika många nätter fram. Med 4 timmar och en natt till blev det rätt natt
87 % av kvällarna 2026 och sparade 15,7 öre/kWh inkl. moms mot att alltid ladda samma kväll. Laddbehov, procent per
timme, antal nätter, nattens tider och av/på ställs in per hus. Rådet sparas varje kväll och jämförs när priserna är
kända. Det är bara ett råd och styr ingenting.

**Så bra har den gissat** visar fel per timme, fel kl. 00–08, medelfel med tecken och träff på dygnets 4 billigaste
timmar för den sammanvägda, modell 1–4 och 7-dygnssnittet, 1, 3 och 5 dygn framåt, senaste 14 och 30 dygnen.
*Testat bakåt* och *Skarpt* blandas aldrig. Osäkerhetsbanden täckte 80 % av timmarna i testet.

Saknas väder eller den öppna prognosen räknas gissningen på de modeller som finns, och sidan säger vad som saknas.
Historiken ligger i `app/fc4_se3.json` (elpriser från elprisetjustnu.se, väder från Open-Meteo.com, CC BY 4.0, och
8bitcat Elprisprognos, CC BY 4.0) och läses in en gång. `app/fc3_se3.json` och
`app/fc_se3.json` finns kvar för äldre versioner.

**Gammalt väder (från 2.9.2):** är vädret äldre än 36 timmar (24 före 2.9.4) räknar den sammanvägda bara med modell 3 och 4. Saknas båda används
modell 1 och 2 med det gamla vädret och en tydlig varning. När nytt väder kommer är alla med igen. Rutorna i Elpris (och från 2.9.3
svarta lådan i Historik) går att fälla ihop, och varje inloggad telefon minns vilka som är öppna.

### Övriga elområden

De använder den tidigare modellen: dygnsformen (vardagar senaste 14 dagarna, helger och röda
dagar senaste 28 dagarna), en inlärd nivåskillnad helg/vardag och vind- och temperaturprognos från
**Open-Meteo** (gratis, ingen nyckel). Röda dagar (påsk, Kristi himmelsfärd, midsommar m.fl.) samt julafton,
midsommarafton och nyårsafton räknas som helg.
**Gissningen styr aldrig pumpen.**

## Historik och varningar

Fliken **Historik** visar innetemperatur, inställd temperatur och elpris för senaste dygnet eller 3 dygn
(en mätpunkt var 15:e minut).

### Sparad historik (från 2.9.0)

1 september–31 maj sparas varje timme per hus: innetemperatur, utetemperatur, sol, inställd temperatur, pump på/av och vad
som styrde. Den här och förra säsongen sparas per timme, äldre som dygnsvärden. Allt ligger komprimerat i användarens egna
egenskaper i Google (ungefär 3 kB per hus och månad). Utetemperaturen kommer från SMHI var 3:e timme
per hus och solen från Open-Meteo.com en gång per natt, ett anrop för alla hus (båda CC BY 4.0). Platsen hämtas från Sensibo eller från orten i lådans inställningar och avrundas till två decimaler.

### Svarta lådan (från 2.9.0)

Kortet överst i Historik. **Den styr aldrig pumpen.** Varje natt lär den sig husets värmeförlust, luft, stomme, sol och
gratisvärme. När morgondagens pris är känt räknar den ut den billigaste planen för läge 0–5 (så många grader temperaturen
får svänga). Timmar som har börjat ändras aldrig. Varje dygn räknas två gånger i samma husmodell, det du gjorde och planen,
med samma väder, pris och störningar. Pumpens el kommer från databladet. COP vid låg effekt (15 % bättre) och hela
COP-kurvan för Gree Amber 35 är antagna.

Test på simulerade hus med kända värden, 25–40 dygn: värmebehovet blev rätt inom 17 % och avkylningen inom 33 %, men besparingen kom inom
25 % av facit bara i 3 av 8 körningar. Felet var 0–6 % av elkostnaden, och det är ± på kortet. Lådan ser bara temperaturer,
inte verklig förbrukning. Med uppmätt förbrukning kan felet bli mindre.

Under *Inställningar → Varningar via mejl* anger du upp till 3 mejladresser (gäller alla hus). Mejlen
börjar med husets namn. Du får mejl när
- Sensibo inte svarar eller enheten är offline (efter 30 min, kan stängas av per hus),
- morgondagens elpris fortfarande saknas kl. 23 (pumpen går då på grundtemperaturen) (i läget Elpris),
- det varit kallare inne än husets gräns i 30 min (standard 15°, 0 = av, per hus),
- automatiken har stannat (kontrolleras varje natt, triggers återskapas automatiskt),

och ett nytt mejl när problemet är löst. Mejlen skickas från ditt eget Gmail (gratis, max 100 per dygn).

> Behörigheten för mejl ingår i `appsscript.json`. Om du installerade en äldre version utan den:
> tryck på Uppdatera i appen och kör sedan `setup` en gång i redigeraren för att godkänna.

### Nytt i lådan från 2.9.1

- **Manuellt läge:** lådan pausar. Timmarna sparas men används inte till inlärning, och inte heller de 12 följande. Dygn med
  mer än 2 manuella timmar räknas inte i besparingen. När läget ändras görs en ny plan från husets verkliga temperatur.
- **Eldar med ackumulatortank** (av från början): den extra värmen uppskattas timme för timme. Planen räknar bara med det som
  funnits minst fyra dygn av fem, efter 14 dygn. Värmebehovet lärs från de lugnaste timmarna. Skiljer de sig för lite från
  ett vanligt dygn står startvärdet kvar. Test i 6 simulerade hus (500 liter, eldning 5–6 dagar i veckan, 35 dygn):
  värmebehovet blev 4–26 % fel, besparingen i läge 2 inom 25 % bara i 3 av 6 hus (som mest 15 kr fel). Därför står kortet
  alltid på **Osäkert** för hus med tank.
- **Vädret (från 2.9.4):** utetemperaturen hämtas från [SMHI:s öppna prognos SNOW1gv1](https://opendata.smhi.se/metfcst/snow1gv1/introduction)
  ([villkor, CC BY 4.0](https://www.smhi.se/data/om-smhis-data/villkor-for-anvandning)), bearbetad: glesare steg fylls ut till varje timme.
  Gångna timmar behåller värdet från den senaste hämtningen. Solen, och temperatur för timmar som SMHI saknar, hämtas från Open-Meteo
  mellan kl. 01:20 och 05. Timmar där solen saknas används inte till inlärning och fylls i när Open-Meteo svarar.

## Säkerhet

- Egna konton med lösenord. Lösenorden lagras som PBKDF2-SHA256 med salt, aldrig i klartext.
- Inloggningen ger en sessionstoken som gäller i 360 dagar och förlängs varje dag appen används.
  Utloggning och lösenordsbyte avslutar sessioner.
- **Förbli inloggad:** Safari raderar lagringen i appens ram när Safari stängs. Efter inloggningen kan du
  därför spara inloggningen i appens adress (`…/exec?k=…`) och lägga den på hemskärmen. Dela inte den
  adressen – ge andra den vanliga adressen. *Logga ut* gör den ogiltig.
- Skydd mot gissning: 5 fel för ett namn ger 15 minuters spärr, och 30 fel totalt spärrar all inloggning i en timme.
- Första kontot kräver installationskoden från körningsloggen, så ingen annan med länken kan ta över appen.
- Sensibo- och GitHub-nycklar ligger i *Skriptegenskaper* och skickas aldrig till webbläsaren.
- Bara administratörer kan ändra nycklar, användare och uppdatera. Laddaren kontrollerar själv
  administratörens session, så *Uppdatera* och *Återställ* fungerar även om en appversion är trasig.
- Koden hämtas från GitHub-repot under *Inställningar → Uppdatering*. Den som kan ändra i det repot
  bestämmer vilken kod som körs när du trycker på Uppdatera – använd bara ett repo du litar på.

**Glömt lösenordet?** I redigeraren: *Projektinställningar → Skriptegenskaper* → ta bort egenskapen `users`.
Kör sedan `setup` igen för att få en ny installationskod. Övriga inställningar finns kvar.

## Kvoter och data

288 körningar per dygn (var 5:e minut) med ett anrop till Sensibo per hus, plus normalt ett anrop till
elprisetjustnu.se per elområde och dygn, och ett anrop var 3:e timme till Open-Meteo per elområde (SE3: ett gemensamt anrop för 12 orter; högst 16 per dygn, även nekade,
och alltid ett kl. 01:20 då Open-Meteo oftast svarar; nekas det görs nya försök var 30:e minut till kl. 05, annars var 3:e timme). För SE3 hämtas också den
öppna prognosen från 10:45, högst en gång i timmen tills dagens finns och högst 8 försök per dygn. Det blir cirka 600 av 20 000 tillåtna UrlFetch per dygn med två hus. Varje körning packar upp den sparade appen
(en bråkdel av en sekund), så triggertiden blir runt 5–15 minuter av 90. GitHub anropas en gång per natt
(bara den lilla versionsfilen) och när du trycker på Uppdatera.
Anropen görs från Googles servrar – din mobildata används bara när du har appen öppen.
