# Patreon Downloader – přímý zápis na Google Disk (2.4.0)

Volitelný režim bez ukládání souborů do Windows/Downloads. Původní lokální režim zůstává výchozí. Přenos probíhá z přihlášeného prohlížeče na Google Disk; není to serverové stahování na pozadí a karta Patreonu musí zůstat otevřená.

## Aktualizace existující instalace na 2.4.0

1. **Zastav downloader. Nic nemaž** (ani historii, ani koš na Disku).
2. V existujícím Apps Script projektu si zazálohuj svou případnou konfiguraci `PDL_FOLDER_ID` a `PDL_WEB_APP_URL`. Nahraď celý [Code.gs](https://raw.githubusercontent.com/Kamdar-Wolf/Script/main/Patreon-Drive/Code.gs) novou verzí, zachovej vlastní hodnoty a ulož.
3. **Nasadit → Spravovat nasazení → Upravit (tužka) → Verze: Nová verze → Nasadit.** Použij stejné nasazení, stejný účet a stejný přístup jako dosud. Není potřeba znovu spouštět setupPatreonDrive, protože by vygeneroval nový párovací klíč. Nový kód je nutný jen při změně párování.
4. Aktualizuj [userscript](https://raw.githubusercontent.com/Kamdar-Wolf/Script/main/Patreon_downloader.user.js) na **2.4.0**, obnov Patreon a klikni **Otestovat připojení**. Downloader kontroluje revizi GAS; se starým nasazením nespustí přenos.
5. Otevři autora a vyber jeho skutečnou archivní složku (např. `Rukis`, pokud ji tak používáš). Klikni **Kontrola a oprava archivu**. Soubory se nemažou: porovnají se cesty, velikosti a dostupné SHA-256, položky v koši se nepovažují za platné; u starších záznamů bez hashe se ověří existence a velikost, nikoli původ obsahu. Nejednoznačné názvy nebo chyba API kontrolu zastaví, nikoli označí všechny soubory za smazané.
6. Pokud kontrola najde chybějící či neshodné položky, nastav **Doplnit chybějící** a spusť downloader na stránce výpisu autora. Nejde o obnovu z koše: chybějící soubory se znovu stahují pouze z dostupných příspěvků, k nimž máš přístup. Katalog uložený v cílové složce může doplnit ztracené záznamy pro aktuálního autora. Není-li katalog ani lokální historie, je nutné načíst příspěvky z Patreonu.
7. Po zastavení či dokončení klikni **Online katalog příspěvků** přímo v downloaderu. Povol nové okno a ponech jeho původní kartu Patreonu otevřenou. Katalog ověří známé autory, načítá náhledy až při zobrazení a zobrazuje uložený text, komentáře a odkazy. Dvojice GAS + userscript si předává jednotlivé ověřené obrázky přes soukromé párování, nikoli zveřejněním souborů. Originál do 12 MB (JPEG, PNG, GIF, WebP) se načte v lightboxu; větší nebo nepodporované formáty a video/audio otevři kliknutím na odkaz na Disk. Změna sdílení není potřeba.

**Důležité:** Náhled HTML přímo v aplikaci Google Disk není interaktivní galerie. Pro živou galerii použij výše uvedené tlačítko. Stažený cloudový `gallery.html` lze otevřít v prohlížeči; při automatickém ukládání neobsahuje objemná obrazová data, ruční „Uložit galerii nyní“ vloží omezený objem náhledů (max. 12 MB kódovaných dat). Cloudové samostatné HTML příspěvky nově obsahují text, komentáře a odkazy na ověřené soubory místo nefunkčních relativních cest. Lokální archiv používá dál relativní cesty. Kontrola lokálního archivu vyžaduje vybraný kořenový adresář; pouhé Downloads nelze bezpečně auditovat.

Testy bez skutečného Disku: `node Patreon-Drive/tests/archive.test.cjs`. Pokrývají obnovu katalogu, dostupné/chybějící/změněné soubory, chyby auditů, syntaxi vloženého JS a omezení GAS na autorizovanou složku.

## Instalace krok za krokem (Windows / prohlížeč)

Pokud už máš projekt Patreon v Apps Scriptu, nevytvářej nový. Otevři jej na [script.google.com](https://script.google.com/) a pokračuj krokem 2.

### 1. Vytvoř projekt

1. Otevři [Google Apps Script](https://script.google.com/) a přihlas se účtem, na jehož Disk chceš ukládat soubory.
2. Klikni na **Nový projekt** (New project).
3. Nahoře klikni na název projektu a pojmenuj jej například Patreon.

### 2. Vlož připravený kód

1. Otevři [celý soubor Code.gs](https://raw.githubusercontent.com/Kamdar-Wolf/Script/main/Patreon-Drive/Code.gs).
2. Na stránce s kódem stiskni Ctrl+A a Ctrl+C.
3. Vrať se do Apps Scriptu. Vlevo otevři soubor **Kód.gs** (Code.gs).
4. Klikni dovnitř editoru kódu, stiskni Ctrl+A a Ctrl+V. Tím nahradíš celý původní obsah.
5. Stiskni Ctrl+S.

### 3. Vyber složku pro archiv

Pokud chceš automaticky vytvořit složku Patreon-archiv, nic neměň a pokračuj krokem 4. Existující instalace si při prázdném nastavení ponechá původní složku.

Pokud chceš ukládat do vlastní složky:

1. Otevři [Google Disk](https://drive.google.com/) a dvojklikem otevři požadovanou složku.
2. Klikni do adresního řádku prohlížeče, stiskni Ctrl+L a Ctrl+C.
3. V Apps Scriptu najdi nahoře řádek:

   ```javascript
   const PDL_FOLDER_ID = '';
   ```

4. Klikni přesně mezi dva apostrofy a stiskni Ctrl+V. Výsledek bude vypadat například takto (ukázková adresa, nepoužívej ji):

   ```javascript
   const PDL_FOLDER_ID = 'https://drive.google.com/drive/folders/UKAZKOVE_ID';
   ```

5. Stiskni Ctrl+S. **Neupravuj žádný jiný výskyt textu PDL_FOLDER_ID ani VLOZTE_ID_SLOZKY.** ID nemusíš z adresy vyjímat.

### 4. Přidej službu Drive API

1. V levém panelu editoru najdi **Služby** (Services).
2. Pokud již vidíš službu Drive, tento krok přeskoč.
3. Jinak klikni na **+** vedle Služby, vyber **Drive API**, verzi **v3**, identifikátor **Drive** a klikni na **Přidat**.
4. Ulož projekt. Manifest appsscript.json nemusíš ručně upravovat. U vlastního standardního Cloud projektu může být nutné povolit Drive API také v Google Cloud Console.

### 5. Nasaď webovou aplikaci

**Nový projekt:** vpravo nahoře klikni na **Implementovat → Nová implementace** (Deploy → New deployment). Vedle výběru typu klikni na ozubené kolečko a vyber **Webová aplikace**.

**Existující projekt:** klikni na **Implementovat → Spravovat implementace**, vlevo vyber aktivní webovou aplikaci, klikni na tužku a u verze vyber **Nová verze**.

V obou případech nastav:

- **Provést jako:** Já (Me).
- **Kdo má přístup:** Kdokoli (Anyone), nikoli Kdokoli s účtem Google.

Klikni na **Implementovat**. Pokud Google požádá o autorizaci, vyber svůj účet, zkontroluj požadovaná oprávnění a povol je. Pokud je přístup zakázán správcem účtu, nepokračuj.

### 6. Zkopíruj adresu webové aplikace (důležité)

1. Klikni na **Implementovat → Spravovat implementace**.
2. Vlevo vyber aktivní implementaci, kterou jsi právě vytvořil nebo aktualizoval.
3. V části **Webová aplikace → Adresa URL** klikni na **Kopírovat**. Nekopíruj ID implementace uvedené výše ani adresu knihovny.
4. Zavři okno a v editoru najdi nahoře řádek:

   ```javascript
   const PDL_WEB_APP_URL = '';
   ```

5. Klikni mezi dva apostrofy a stiskni Ctrl+V. Výsledek má tento tvar (použij vlastní zkopírovanou adresu):

   ```javascript
   const PDL_WEB_APP_URL = 'https://script.google.com/macros/s/UKAZKOVA_ADRESA/exec';
   ```

6. Adresa musí končit **/exec**, nikoli /dev. Stiskni Ctrl+S.
7. Klikni na **Implementovat → Spravovat implementace**, vyber stejnou implementaci, klikni na tužku, vyber **Nová verze** a klikni na **Implementovat**. Nevytvářej další samostatnou implementaci.

Tento krok je doporučený i při nové instalaci: zabrání chybě automatické detekce URL. Adresa není ID složky Google Disku.

### 7. Vygeneruj párovací kód

1. V horní liště editoru vedle tlačítka **Ladění** otevři rozbalovací nabídku funkcí.
2. Vyber přesně **setupPatreonDrive**.
3. Klikni na **Spustit** (trojúhelník). Případně potvrď autorizaci.
4. Dole se otevře **Protokol spuštění**. Po úspěchu najdi řádek začínající `PDL2|`.
5. Označ celý text od PDL2 až po konec klíče, bez času a označení protokolu, a stiskni Ctrl+C. Kód nikomu neposílej.

Pokud se objeví červená chyba, nepokračuj k párování. Použij tabulku níže. Každé úspěšné opakované spuštění setup vytvoří nový klíč a zneplatní předchozí.

### 8. Připoj Patreon Downloader

1. Otevři [instalační odkaz userscriptu](https://raw.githubusercontent.com/Kamdar-Wolf/Script/main/Patreon_downloader.user.js) a potvrď instalaci či aktualizaci ve správci userscriptů (verze 2.4.0).
2. Otevři Patreon, přihlas se a obnov stránku klávesou F5.
3. V panelu downloaderu vyber **Cíl archivace → Google Disk (online)**.
4. Klikni na **Spárovat Google Disk (1 kód)**, vlož celý párovací řádek pomocí Ctrl+V a potvrď.
5. Klikni na **Ověřit připojení**. Tento test nezapisuje soubor.
6. Zkus archivovat jeden příspěvek a ověř soubory pomocí **Otevřít složku na Disku**. Teprve potom spusť větší archivaci. Karta Patreonu musí zůstat otevřená.

## Aktualizace existující instalace

Postupuj podle kroků 2–8, použij stávající projekt a stejnou implementaci. Pokud chceš zachovat dříve vybranou složku, ponech PDL_FOLDER_ID prázdné nebo zadej původní složku. Starý párovací kód po úspěšném setup nahraď novým. Funkční instalaci není nutné měnit jen kvůli této dokumentaci.

## Řešení chyb

| Hláška | Co přesně udělat |
|---|---|
| Automatická detekce URL selhala / nejdřív projekt nasaď | Proveď krok 6. Zkontroluj, že PDL_WEB_APP_URL není prázdné. |
| PDL_WEB_APP_URL není platná | Znovu zkopíruj adresu z části Webová aplikace → Adresa URL. Musí končit /exec. |
| Aplikace nevrací veřejné rozhraní / stará verze | Proveď krok 5 pro existující projekt, zkontroluj Já a Kdokoli, vyber Nová verze. |
| Drive API není povoleno | Proveď krok 4 a znovu spusť setup. |
| Projekt nemá oprávnění k Disku | Spusť setup a potvrď oprávnění svého účtu. |
| Kód je neplatný nebo zrušený | Zopakuj kroky 7 a 8 s nejnovějším celým řádkem PDL2. |
| Síťová chyba | Zkontroluj přístup správce userscriptů k script.google.com a script.googleusercontent.com. |
| Nelze otevřít složku | Zkontroluj účet, oprávnění ke složce a hodnotu PDL_FOLDER_ID podle kroku 3. |

Pokud chyba trvá, pošli text chyby nebo snímek editoru bez párovacího klíče. Nikdy nesdílej celý řádek PDL2.

## Co funguje

- Nahrávání obrázků, příloh, dostupných přímých mediálních souborů, HTML příspěvků, katalogů, galerií a zálohy nastavení. Zachována dosavadní struktura složek a režimy archivace.
- Historie lokálního a cloudového archivu je oddělená; cloud se rozlišuje i podle ID autorizovaného kořene.
- Zápis pod stejným názvem aktualizuje stejný soubor. Při duplicitním názvu, dokumentu Google nebo zástupci se vypíše chyba místo přepsání nejednoznačné položky. Nedokončený zápis může dočasně zanechat nulový soubor, který se při dalším pokusu doplní.
- Přenos na Google Drive API po 8 MiB částech, při výpadku ověření skutečného rozsahu přijatých bajtů a opakování. Po zavření stránky zůstanou dokončené soubory v historii, rozpracovaný soubor se případně přenese znovu.
- Kontrola velikosti a SHA-256, pokud je kontrolní součet dostupný. U velkých souborů nad 256 MiB nebo při chybějícím SHA-256 se zapisuje a kontroluje velikost; Google může poskytnout vlastní hash pro pozdější kontroly.
- Tlačítka **Otevřít složku na Disku** a **Online katalog příspěvků**. Online katalog ověří soubory, načte obrázky přes soukromý GAS a zobrazí text, komentáře i odkazy.
- Původní `gallery.html` a `Patreon-gallery.html` se uloží také na Disk. Google Disk však neslouží jako webhosting a neprovozuje offline galerii s relativními odkazy a JavaScriptem; pro její plnohodnotné offline prohlížení je třeba případně stáhnout složku jako celek. Online katalog nevyžaduje stahování dat na disk.
- Při selhání cloudového přenosu se soubor automaticky **neukládá lokálně**. Neúspěšný příspěvek zůstává nedokončený.

## Zabezpečení a omezení

Google oprávnění uděluješ vlastnímu Apps Script projektu, nikoli autorovi userscriptu. Projekt potřebuje oprávnění Drive API; rozhraní ale operuje jen uvnitř složky zadané při inicializaci. Použij vyhrazenou archivní složku. Google OAuth token se nikdy neposílá userscriptu; vrací se jen dočasná adresa určená pro nahrání konkrétního souboru. Párovací kód se uchovává v odděleném úložišti správce userscriptů, ne v exportované záloze, URL nebo v repozitáři.

**Zrušit párování** v panelu odebere kód z browseru. Pro skutečné odvolání na serveru spusť `revokePatreonDrive` v editoru; již vydaná upload session může po omezenou dobu zůstat platná. Pro úplné odpojení zruš nasazení, případně odeber aplikaci z [oprávnění Google účtu](https://myaccount.google.com/permissions). Pokud kód unikne, spusť znovu `setupPatreonDrive` a použij nový kód; starý už nebude autorizovat nové požadavky.

Přenos podléhá kvótám Google Drive a Apps Script, velikosti volného místa, dostupnosti Patreonu a paměti prohlížeče. Data se krátkodobě drží jako Blob v prohlížeči, nikoli jako stažené uživatelské soubory. Testováno simulací obou stran, ne skutečným účtem; první test doporučujeme na jednom příspěvku v samostatné složce.

## Testy

V kořeni repozitáře: `node Patreon-Drive/test-drive.cjs`. Test simuluje nahrávání po částech, obnovení po ztracené odpovědi, ověření velikosti a SHA-256, oddělení historie, zákaz lokálního fallbacku, ověřování přístupů na serveru, jednostupňové párování, přesměrování bez klíče, chybné nasazení a automatické vytvoření složky.

Dokumentace: [Google Apps Script – webové aplikace](https://developers.google.com/apps-script/guides/web), [Drive API – obnovitelné přenosy](https://developers.google.com/workspace/drive/api/guides/manage-uploads).
