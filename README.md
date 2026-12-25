# Värmepumpen

Mobil webbapp som styr en eller flera luftvärmepumpar via **Sensibo**, med elprisstyrning efter
spotpriset från [elprisetjustnu.se](https://www.elprisetjustnu.se) (ingen nyckel eller avtal behövs).
Körs gratis i Google Apps Script, i ditt eget Google-konto.

## Så är koden uppdelad

| Fil | Vad |
|---|---|
| [`Code.gs`](Code.gs) | **Laddaren.** Klistras in i `Kod.gs` en gång och ändras inte vid uppdateringar. |
| [`appsscript.json`](appsscript.json) | Manifestet med behörigheterna. Klistras in en gång. |
| [`app/app.js`](app/app.js) | Själva appen. Klistras **inte** in – laddaren hämtar den. |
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

**Elområde SE3 (från 2.7.0)** använder en ny modell som testats bakåt på 20 veckor (aug–dec 2026) med de priser
och väderprognoser som faktiskt var kända före kl. 13 dagen då gissningen gjordes. Dygnets snittpris räknas
fram ur de senaste 90 dygnen (nyare dygn väger tyngre, halveringstid 20 dygn) med temperatur i Stockholm,
vind i Göteborg/Karlstad, vind i Sundsvall (norrländsk vindkraft) och vind i nordvästra Tyskland, plus
helg/röd dag. Sedan 2.7.1 får vind aldrig höja priset (ett positivt vindsamband sätts till 0), och mellandagar
(27–30/12 och 2–5/1 på vardagar) får halva helgavdraget – jularna 2022–2025 spretade för mycket för en säkrare siffra. Dygnsformen tas från vardagar senaste 14 dygnen och helger/röda dagar senaste 28 dygnen.
I slutprovet (de 4 sista veckorna, som inte användes för att välja något) blev felet 45 öre/kWh exkl. moms
mot 48 för den gamla modellen och 50 för "snitt senaste 7 dygnen", och den pekade ut 2,3 av dygnets 4
billigaste timmar (gamla 1,8). 5–6 dagar fram var den dock något sämre än både gamla modellen och 7-dygnssnittet.
Kärnkraftsstopp (Nord Pool UMM), vatten- och kärnkraftsproduktion (eSett), solinstrålning och vind i Danmark
testades men förbättrade inte gissningen och används inte.

**2.7.2:** Gissningen börjar vid sista kända timpriset och glider över mot modellens nivå (skillnaden klingar av
med exp(−timmar/12), även över dygnsgränser), och språng 23→00 mellan gissade dygn begränsas till vad som är
vanligt i verkliga priser (90:e percentilen senaste 28 dygnen). På de 16 veckorna före slutprovet sjönk felet
för första gissade dygnet från 33,9 till 28,4 öre/kWh och kl. 00–08 från 31,8 till 19,2 öre (exkl. moms).
Testade men inte medtagna (under 1 % skillnad): dygnsankare, löpande rättning av medelfelet och kortare
halveringstid för prisnivån. Saknas väderprognos för ett gissat dygn visas *Väderprognos saknas – gissningen är
bara ett snitt* med orsak och tid för nästa försök, och *Troligen billigaste dygn* döljs. Framtida väder hämtas
först i ett litet anrop; historik bara för dygn som saknas. Nekas anropet görs nya försök efter 10, 20 och 40
minuter och sedan varje timme, och senast hämtade prognos används under tiden. Uppföljningen visar *Gissar just
nu i snitt X öre för högt/lågt (senaste 14 dygnen)*, testat bakåt och skarpt var för sig. Efter en uppdatering
räknas gissningen om direkt och sidan laddas om när servern har en nyare version.

Historiken modellen behöver och testresultaten ligger i `app/fc_se3.json` (elpriser från elprisetjustnu.se,
väder från Open-Meteo.com, CC BY 4.0) och hämtas en gång, så att gissningen är färdigtränad direkt. Sedan
räknas den om bara när nya priser eller nytt väder kommer, eller när dygnet byts.

Under grafen visas *Troligen billigaste dygn* och *Billigaste 4 timmar* per dygn – med "Osäkert" när
skillnaden är mindre än det normala felet. Kortet **Så bra har den gissat** visar gissat mot verkligt
dygnspris senaste 4 veckorna (1, 3 eller 5 dagar i förväg) och fel per vecka i öre för ny modell, gamla
modellen och 7-dygnssnittet samt träff på billigaste timmarna. Siffror märkta *Testat bakåt* kommer från
testet; *Skarpt* är appens egna gissningar som sparas före kl. 13 och jämförs dag för dag. De blandas aldrig.
Osäkerhetsbandet är så brett att verkligt pris låg inom det 80 % av timmarna i testet (70 % i slutprovet i december).

**Övriga elområden** använder den tidigare modellen: dygnsformen (vardagar senaste 14 dagarna, helger och röda
dagar senaste 28 dagarna), en inlärd nivåskillnad helg/vardag och vind- och temperaturprognos från
**Open-Meteo** (gratis, ingen nyckel). Röda dagar (påsk, Kristi himmelsfärd, midsommar m.fl.) samt julafton,
midsommarafton och nyårsafton räknas som helg. Den gamla modellen räknas vidare även för SE3, som jämförelse.
**Gissningen styr aldrig pumpen.**

## Historik och varningar

Fliken **Historik** visar innetemperatur, inställd temperatur och elpris för senaste dygnet eller 3 dygn
(en mätpunkt var 15:e minut).

Under *Inställningar → Varningar via mejl* anger du upp till 3 mejladresser (gäller alla hus). Mejlen
börjar med husets namn. Du får mejl när
- Sensibo inte svarar eller enheten är offline (efter 30 min, kan stängas av per hus),
- morgondagens elpris fortfarande saknas kl. 23 (pumpen går då på grundtemperaturen) (i läget Elpris),
- det varit kallare inne än husets gräns i 30 min (standard 15°, 0 = av, per hus),
- automatiken har stannat (kontrolleras varje natt, triggers återskapas automatiskt),

och ett nytt mejl när problemet är löst. Mejlen skickas från ditt eget Gmail (gratis, max 100 per dygn).

> Behörigheten för mejl ingår i `appsscript.json`. Om du installerade en äldre version utan den:
> tryck på Uppdatera i appen och kör sedan `setup` en gång i redigeraren för att godkänna.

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
elprisetjustnu.se per elområde och dygn, och ett anrop var 3:e timme till Open-Meteo per elområde (SE3: ett gemensamt anrop för 5 orter; bara 2 dygn bakåt, äldre väder sparas; nekas anropet används sparat väder och nytt försök görs efter en timme) (de första
dygnen hämtas även äldre priser för gissningen): cirka 600 av 20 000 tillåtna UrlFetch per dygn med två hus. Varje körning packar upp den sparade appen
(en bråkdel av en sekund), så triggertiden blir runt 5–15 minuter av 90. GitHub anropas en gång per natt
(bara den lilla versionsfilen) och när du trycker på Uppdatera.
Anropen görs från Googles servrar – din mobildata används bara när du har appen öppen.
