# Värmepumpen

Mobil webbapp som styr en luftvärmepump via **Sensibo**, med elprisstyrning via **Tibber**.
Körs gratis i Google Apps Script. All kod ligger i `Code.gs`.

## Installation (från telefonen)

Använd Chrome på telefonen och välj **⋮ → Datorversion** på script.google.com, annars går redigeraren inte att använda.

1. **Skapa projektet:** gå till <https://script.google.com> → *Nytt projekt*. Döp det till t.ex. *Värmepumpen*.
2. **Klistra in koden:** öppna `Code.gs` här i repot → *Raw* → markera allt → kopiera. Ersätt allt i `Code.gs` i redigeraren och spara.
3. **Manifestet (bara första gången):** *Projektinställningar* (kugghjulet) → kryssa i
   *Visa manifestfilen "appsscript.json" i redigeraren*. Öppna `appsscript.json` i redigeraren
   och ersätt innehållet med [`appsscript.json`](appsscript.json) från repot. Spara.
   (Det ger appen behörighet att skicka mejl, hämta data och skapa triggers.)
4. **Kör setup:** välj funktionen `setup` i listan överst → *Kör* → godkänn behörigheterna
   (*Avancerat → Gå till Värmepumpen (osäker)* – det är ditt eget skript).
   Körningsloggen visar din **installationskod**. Skriv upp den.
5. **Implementera:** *Implementera → Ny implementering* → typ *Webbapp* →
   *Kör som: Jag*, *Vem har åtkomst: Alla* → *Implementera*. Kopiera webbappens adress (slutar på `/exec`).
   Vid manuell uppdatering senare: *Implementera → Hantera implementeringar* → pennan → *Ny version* → *Implementera*
   (inte *Ny implementering* – då byter appen adress).
6. **Öppna adressen** i telefonen och lägg den gärna på hemskärmen.
   Skapa ditt konto med installationskoden. Guiden tar dig sedan igenom:
   Sensibo-nyckel → välj pump → Tibber-token → välj hem → temperaturer → Starta.
7. **Uppdateringar:** appen kollar varje natt om det finns en ny version på GitHub
   (repot är förifyllt under *Inställningar → Uppdatering*). Finns det en visas en ruta på startsidan.
   Tryck *Visa hur du uppdaterar* – appen visar en kort guide och knappen **Kopiera koden**:
   klistra in i `Kod.gs`, spara och välj *Implementera → Hantera implementeringar → pennan → Ny version*.
   Har behörigheterna ändrats visar guiden också knappen *Kopiera manifestet* och ber dig köra `setup`.

   > Automatisk uppdatering via Apps Script API kräver behörighet till skriptets Google Cloud-projekt,
   > vilket vanliga Gmail-konton inte har för standardprojektet. Därför är den manuella vägen förvald.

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
- Bara administratörer kan ändra nycklar, användare och uppdatera.

**Glömt lösenordet?** I redigeraren: *Projektinställningar → Skriptegenskaper* → ta bort egenskapen `users`.
Kör sedan `setup` igen för att få en ny installationskod. Övriga inställningar finns kvar.

## Kvoter och data

288 körningar per dygn (var 5:e minut) med ett anrop till Sensibo vardera, plus normalt ett anrop till Tibber
per dygn: cirka 300 av 20 000 tillåtna UrlFetch per dygn. Triggertiden blir runt 5–10 minuter av 90.
Anropen görs från Googles servrar – din mobildata används bara när du har appen öppen.
