# Patreon Downloader – přímý zápis na Google Disk (2.3.0+)

Volitelný režim bez ukládání souborů do Windows/Downloads. Původní lokální režim zůstává výchozí. Přenos probíhá z přihlášeného prohlížeče na Google Disk; není to serverové stahování na pozadí a karta Patreonu musí zůstat otevřená.

## Jednorázové nastavení

1. Na [Google Disku](https://drive.google.com/) se přihlas ke svému účtu a vytvoř **samostatnou** složku pro archiv (např. `Patreon-archiv`). Otevři ji. Z adresy `https://drive.google.com/drive/folders/ABC...` zkopíruj ID za `folders/` (bez dalších parametrů).
2. Otevři [Google Apps Script](https://script.google.com/) a vytvoř nový samostatný projekt, například **Patreon Drive Bridge**.
3. Do souboru `Code.gs` v projektu vlož celý obsah [Code.gs](Code.gs). Na začátku změň `VLOZTE_ID_SLOZKY` na ID ze 1. kroku.
4. Vlevo otevři **Nastavení projektu** (ozubené kolečko) a zaškrtni zobrazení manifestu `appsscript.json` v editoru. Do tohoto souboru vlož celý obsah [appsscript.json](appsscript.json), projekt ulož. Manifest zapíná Drive API v3 a příslušná oprávnění. V projektu s vlastním Google Cloud projektem případně povol Drive API také v konzoli Google Cloud.
5. V editoru vyber funkci `setupPatreonDrive` a stiskni **Spustit**. Vyber správný Google účet a povol přístup ke Google Disku. V protokolu spuštění se zobrazí jméno vybrané složky a 64znakový **párovací kód**. Zkopíruj jej a nikomu ho neposílej. Pokud Google zablokuje autorizaci, ověř zásady svého účtu a správnost projektu; neobcházej blokaci.
6. Vpravo nahoře vyber **Nasadit → Nové nasazení → Webová aplikace** (Deploy → New deployment → Web app). Nastav **Spustit jako: Já** (Execute as: Me) a **Kdo má přístup: Kdokoli** (Who has access: Anyone, musí umožňovat požadavek bez přihlášení prohlížeče k Apps Scriptu). Zkopíruj adresu nasazení končící `/exec`. Volba Kdokoli se týká jen dostupnosti rozhraní; server bez správného párovacího kódu odmítá všechny operace s Diskem. Složka ani soubory se tím nesdílejí. Pokud organizace tuto možnost zakazuje, cloudový režim nebude fungovat.
7. Nainstaluj nebo aktualizuj [Patreon_downloader.user.js](../Patreon_downloader.user.js) v Tampermonkey/Violentmonkey. Otevři stránku Patreonu, rozbal panel a vyber **Cíl archivace → Google Disk (online)**.
8. Klikni na **Spárovat Google Disk**, vlož adresu `/exec` a poté párovací kód. Skript ověří oprávnění a zobrazí název složky. Pro úspěšné párování musí mít správce userscriptů povolený přístup k `script.google.com`, `script.googleusercontent.com` a Google API. 
9. V poli **Umístění uvnitř cílové složky** ponech např. `Patreon/Rukis` nebo zadej vlastní relativní podsložku. Klikni na **Spustit**.

Změnu kódu na straně Apps Scriptu nasadíš přes **Nasadit → Spravovat nasazení → Upravit → Nová verze**. Projekt nevkládej do veřejného repozitáře s vlastními údaji. Na GitHubu je pouze obecná šablona.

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

V kořeni repozitáře: `node Patreon-Drive/test-drive.cjs`. Test simuluje nahrávání po částech, obnovení po ztracené odpovědi, ověření velikosti a SHA-256, oddělení historie, zákaz lokálního fallbacku a ověřování přístupů na serveru.

Dokumentace: [Google Apps Script – webové aplikace](https://developers.google.com/apps-script/guides/web), [Drive API – obnovitelné přenosy](https://developers.google.com/workspace/drive/api/guides/manage-uploads).
