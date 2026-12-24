# Patreon Downloader – přímý zápis na Google Disk (2.3.1+)

Volitelný režim bez ukládání souborů do Windows/Downloads. Původní lokální režim zůstává výchozí. Přenos probíhá z přihlášeného prohlížeče na Google Disk; není to serverové stahování na pozadí a karta Patreonu musí zůstat otevřená.

## Nové, zjednodušené připojení

Nemusíš ručně vytvářet složku, hledat její ID, upravovat manifest ani kopírovat dvě různá hesla/adresy. V nové instalaci se vytvoří složka **Patreon-archiv** v kořeni tvého Disku; existující instalace si ponechá svou dříve zvolenou složku.

### 1. Vlož jediný soubor

- Otevři [Google Apps Script](https://script.google.com/), přihlas se ke správnému Google účtu a vytvoř nový projekt.
- Do editoru `Code.gs` vlož celý obsah [nového Code.gs](https://raw.githubusercontent.com/Kamdar-Wolf/Script/main/Patreon-Drive/Code.gs). **Není potřeba nic přepisovat.**
- U položky **Služby (Services)** klikni na **+**, vyber **Drive API**, verzi **v3**, a přidej ji. Projekt ulož. Není potřeba zobrazovat ani ručně měnit manifest. Pokud používáš vlastní standardní Cloud projekt, v něm může být nutné povolit Drive API i v Google Cloud Console.

### 2. Nasaď jako webovou aplikaci

Vyber **Nasadit → Nové nasazení → Webová aplikace** (Deploy → New deployment → Web app).

- **Spustit jako:** Já (Me).
- **Kdo má přístup:** Kdokoli (Anyone – nikoli pouze Kdokoli s Google účtem).
- Klikni na Nasadit, zvol Google účet a autorizuj projekt na Disku.

Přístup Kdokoli zpřístupňuje pouze rozhraní webové aplikace. Bez soukromého párovacího klíče nelze číst ani zapisovat data; složka ani soubory se tím nesdílejí. Pokud správce Google Workspace anonymní přístup zakázal, toto nasazení nelze použít.

### 3. Získej jediný párovací kód

- V editoru vyber funkci **setupPatreonDrive** a stiskni **Spustit**.
- Případně potvrď vlastní autorizaci účtu. Funkce nejprve ověří, že nasazení vrací správné rozhraní bez přihlašovací stránky a že je Drive API dostupné. Pokud něco chybí, zobrazí konkrétní chybu ještě před vytvořením párovacího kódu.
- Ve spodní části **Protokol spuštění (Execution log)** zkopíruj celý řádek začínající `PDL2|`. Obsahuje adresu i klíč. Neposílej ho nikomu a nezveřejňuj ho.

### 4. Spáruj Patreon Downloader

- [Aktualizuj userscript](https://raw.githubusercontent.com/Kamdar-Wolf/Script/main/Patreon_downloader.user.js) na verzi 2.3.1 nebo novější.
- V panelu Patreonu vyber **Cíl archivace → Google Disk (online)**.
- Klikni na **Spárovat Google Disk (1 kód)** a vlož jediný celý řádek PDL2.
- Použij **Ověřit připojení**. Ve stavu se zobrazí výsledek; test prověří oprávnění a čtení metadat bez zápisu souboru.
- Klikni na **Spustit**. Automatická složka `Patreon-archiv` bude obsahovat standardní podsložky, například `Patreon/Rukis`. V poli umístění můžeš zvolit vlastní relativní podsložku.

## Pokud jsi již zkoušel starou verzi 2.3.0

Nemusíš vytvářet další projekt. Nahraď jeho `Code.gs` novým kódem; pokud jsi již přidal Drive API nebo manifest, nic dalšího s nimi nedělej. Ulož, potom **Nasadit → Spravovat nasazení → Upravit → Nová verze → Nasadit**. Spusť `setupPatreonDrive`. Původní autorizovaná složka se zachová, vydá se nový kód a starý přestane platit. V aktuálním userscriptu jej vlož jedním krokem. Pokud staré připojení již funguje, není nutné je měnit; stále se akceptuje původní adresa /exec a samostatný klíč.

## Volba jiné cílové složky (nepovinné)

Pro použití existující složky vlož v `Code.gs` odkaz z její adresní řádky Google Disku mezi uvozovky na řádku `const PDL_FOLDER_ID = '';`. Stačí kompletní odkaz, není potřeba vyjímat ID. Ulož a nasaď novou verzi, spusť setup a použij nový kód. Výchozí složku lze také změnit přes `PDL_DEFAULT_FOLDER` před první inicializací. Soubory ve staré složce se nemažou.

## Co dělat, když připojení nefunguje

| Hláška | Řešení |
|---|---|
| Aplikace nevrací veřejné rozhraní / Google požaduje přihlášení | Zkontroluj nastavení nasazení: Spustit jako Já, přístup Kdokoli. Nasadit novou verzi. |
| Nasazená je stará verze | Ulož Code.gs, aktualizuj nasazení na Novou verzi. Nestačí pouze uložit editor. |
| Drive API není povoleno | U Služby klikni +, přidej Drive API v3. Znovu spusť setup. |
| Projekt nemá oprávnění k Disku | Spusť setup a potvrď oprávnění svého Google účtu. Pokud je Google zablokoval, ověř zásady účtu. |
| Kód je neplatný nebo zrušený | Zkopíruj nejnovější celý řádek PDL2, nikoli jen 64znakový klíč. Každé nové spuštění setup starý klíč zneplatní. |
| Síťová chyba | Zkontroluj, zda má správce userscriptů povolený přístup k script.google.com a script.googleusercontent.com. |
| Nelze otevřít složku | Ověř, že patří správnému Google účtu a je zapisovatelná. |

Pokud nepomůže, pošli pouze text chybové hlášky z panelu. **Nikdy neposílej párovací řádek.**

## Co funguje

- Nahrávání obrázků, příloh, dostupných přímých mediálních souborů, HTML příspěvků, katalogů, galerií a zálohy nastavení. Zachována dosavadní struktura složek a režimy archivace.
- Historie lokálního a cloudového archivu je oddělená; cloud se rozlišuje i podle ID autorizovaného kořene.
- Zápis pod stejným názvem aktualizuje stejný soubor. Při duplicitním názvu, dokumentu Google nebo zástupci se vypíše chyba místo přepsání nejednoznačné položky. Nedokončený zápis může dočasně zanechat nulový soubor, který se při dalším pokusu doplní.
- Přenos na Google Drive API po 8 MiB částech, při výpadku ověření skutečného rozsahu přijatých bajtů a opakování. Po zavření stránky zůstanou dokončené soubory v historii, rozpracovaný soubor se případně přenese znovu.
- Kontrola velikosti a SHA-256, pokud je kontrolní součet dostupný. U velkých souborů nad 256 MiB nebo při chybějícím SHA-256 se zapisuje a kontroluje velikost; Google může poskytnout vlastní hash pro pozdější kontroly.
- Tlačítka **Otevřít složku na Disku** a **Online katalog příspěvků**. Online katalog otevře odkazy na soubory v Google Disku, využívá historii tohoto prohlížeče.
- Původní `gallery.html` a `Patreon-gallery.html` se uloží také na Disk. Google Disk však neslouží jako webhosting a neprovozuje offline galerii s relativními odkazy a JavaScriptem; pro její plnohodnotné offline prohlížení je třeba případně stáhnout složku jako celek. Online katalog nevyžaduje stahování dat na disk.
- Při selhání cloudového přenosu se soubor automaticky **neukládá lokálně**. Neúspěšný příspěvek zůstává nedokončený.

## Zabezpečení a omezení

Google oprávnění uděluješ vlastnímu Apps Script projektu, nikoli autorovi userscriptu. Projekt potřebuje oprávnění Drive API; rozhraní ale operuje jen uvnitř složky zadané při inicializaci. Použij vyhrazenou archivní složku. Google OAuth token se nikdy neposílá userscriptu; vrací se jen dočasná adresa určená pro nahrání konkrétního souboru. Párovací kód se uchovává v odděleném úložišti správce userscriptů, ne v exportované záloze, URL nebo v repozitáři.

**Zrušit párování** v panelu odebere kód z browseru. Pro skutečné odvolání na serveru spusť `revokePatreonDrive` v editoru; již vydaná upload session může po omezenou dobu zůstat platná. Pro úplné odpojení zruš nasazení, případně odeber aplikaci z [oprávnění Google účtu](https://myaccount.google.com/permissions). Pokud kód unikne, spusť znovu `setupPatreonDrive` a použij nový kód; starý už nebude autorizovat nové požadavky.

Přenos podléhá kvótám Google Drive a Apps Script, velikosti volného místa, dostupnosti Patreonu a paměti prohlížeče. Data se krátkodobě drží jako Blob v prohlížeči, nikoli jako stažené uživatelské soubory. Testováno simulací obou stran, ne skutečným účtem; první test doporučujeme na jednom příspěvku v samostatné složce.

## Testy

V kořeni repozitáře: `node Patreon-Drive/test-drive.cjs`. Test simuluje nahrávání po částech, obnovení po ztracené odpovědi, ověření velikosti a SHA-256, oddělení historie, zákaz lokálního fallbacku, ověřování přístupů na serveru, jednostupňové párování, přesměrování bez klíče, chybné nasazení a automatické vytvoření složky.

Dokumentace: [Google Apps Script – webové aplikace](https://developers.google.com/apps-script/guides/web), [Drive API – obnovitelné přenosy](https://developers.google.com/workspace/drive/api/guides/manage-uploads).
