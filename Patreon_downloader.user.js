// ==UserScript==
// @name         Patreon Downloader & Offline Gallery
// @namespace    https://patreon.com/
// @version      2.4.0
// @description  Stahuje posty, plná rozlišení obrázků, přílohy a vytváří offline HTML galerii s moderním lightboxem ve stylu Patreonu.
// @author       Kamdar
// @match        https://www.patreon.com/*
// @icon         https://www.patreon.com/favicon.ico
// @grant        GM_download
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_listValues
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      patreon.com
// @connect      patreonusercontent.com
// @connect      script.google.com
// @connect      script.googleusercontent.com
// @connect      www.googleapis.com
// @connect      upload.googleapis.com
// @connect      *
// @updateURL    https://raw.githubusercontent.com/Kamdar-Wolf/Script/main/Patreon_downloader.user.js
// @downloadURL  https://raw.githubusercontent.com/Kamdar-Wolf/Script/main/Patreon_downloader.user.js
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // =========================================================================
    // 1. KONFIGURACE A STAV
    // =========================================================================
    const STATE = {
        isRunning: false,
        isPaused: false,
        shouldStop: false,
        creatorName: '',
        baseFolder: '',
        initialDownloadedIds: new Set(),
        processedInCurrentSession: new Set(),
        galleryCatalog: [],
        stats: {
            newPosts: 0,
            skippedDuplicates: 0,
            skippedSmallVariants: 0,
            imagesDownloaded: 0,
            attachmentsDownloaded: 0,
            postsDownloaded: 0,
            errors: 0
        }
    };

    const SETTINGS_KEY = 'patreon_dl_settings';
    const settings = Object.assign({
        dlImages: true,
        dlAttachments: true,
        dlLinkedPages: true,
        dlPostsHtml: true,
        generateGallery: true,
        preferLargeVariants: true,
        delayBetweenPosts: 1.5,
        customFolder: '',
        mode: 'sync', keyword: '', tagFilter: '', dateFrom: '', dateTo: '', selectedIds: '',
        storageTarget: 'local', layout: 'legacy', reorganize: false, retries: 2, dlAV: true, centralGallery: true, compactList: false, galleryEvery: 25
    }, GM_getValue(SETTINGS_KEY, {}));

    // 2.0 – local archive, checkpoint and transfer layer. Never changes the old folder layout by default.
    const ARCHIVE_KEY = 'patreon_archive_v2';
    const MAX_HASH = 256 * 1024 * 1024;
    let archive = GM_getValue(ARCHIVE_KEY, { schema: 2, scopes: {} });
    if (!archive || archive.schema !== 2 || !archive.scopes) archive = { schema: 2, scopes: {} };
    let rootHandle = null, rootNeedsPermission = false, activeScope = null, activePost = null, activeRequest = null;
    const run = { started: 0, bytes: 0, inflight: 0, known: 0, finished: 0, reused: 0, checked: 0, updated: 0, retries: 0, sizeUnknown: false };
    // Google Drive: separate destination and credentials, never included in the exported backup.
    const DRIVE_PAIR_KEY='patreon_drive_pair_v1';
    const DRIVE_CHUNK=8*1024*1024;
    const DRIVE_REVISION="2.4.0";
    let drivePair=GM_getValue(DRIVE_PAIR_KEY,null), drivePairBusy=false, destinationLock=false, driveConnectionStatus='';
    function driveEnabled(){return settings.storageTarget==='drive';}
    function validDriveId(id){return typeof id==='string'&&/^[\w-]{10,}$/.test(id);}
    function validDriveEndpoint(raw){
        try{
            const u=new URL(String(raw||'').trim());
            return u.origin==='https://script.google.com'&&/^\/(?:macros(?:\/u\/\d+)?|a\/macros\/[a-z0-9.-]+)\/s\/[\w-]+\/exec$/i.test(u.pathname)&&!u.username&&!u.password&&!u.search&&!u.hash?u.href:null;
        }catch{return null;}
    }
    function parseDrivePairCode(value){
        // Accept an entire copied execution-log line, but never a URL from another domain.
        const match=String(value||'').match(/(?:^|\s)PDL2\|(https:\/\/[^\s|]+)\|([a-f0-9]{64})(?![a-f0-9])/i);
        if(!match)return null;
        const endpoint=validDriveEndpoint(match[1]);
        return endpoint?{endpoint,token:match[2]}:null;
    }
    function validDrivePair(p){return !!(p&&validDriveEndpoint(p.endpoint)&&/^[a-f0-9]{64}$/i.test(p.token||'')&&validDriveId(p.rootId));}
    if(!validDrivePair(drivePair))drivePair=null;
    if(!['local','drive'].includes(settings.storageTarget))settings.storageTarget='local';
    function archiveTarget(){return driveEnabled()?'drive:'+(drivePair?.rootId||'unpaired'):'local';}
    function driveSessionURL(raw){
        try{
            const u=new URL(raw);
            return ['https://www.googleapis.com','https://upload.googleapis.com'].includes(u.origin)&&!u.username&&!u.password&&/^\/upload\/drive\/v3\/files(?:\/[\w-]+)?$/.test(u.pathname)&&u.searchParams.get('upload_id')?u.href:null;
        }catch{return null;}
    }
    function driveRequest(options,track=true){
        // No cookies; authentication is the private pairing key or temporary upload session.
        return new Promise((resolve,reject)=>{
            let done=false;
            const finish=(ok,result)=>{if(done)return;done=true;if(track)activeRequest=null;ok?resolve(result):reject(new Error(result));};
            try{const req=GM_xmlhttpRequest({...options,anonymous:true,timeout:180000,responseType:'text',
                onload:r=>finish(true,r),onerror:()=>finish(false,'Google Disk: síťová chyba'),ontimeout:()=>finish(false,'Google Disk: časový limit'),onabort:()=>finish(false,'Google Disk: přerušeno')});
                if(!done&&track)activeRequest=req;
            }catch{finish(false,'Google Disk: požadavek se nepodařilo odeslat');}
        });
    }
    function driveResponseError(r){
        const status=Number(r?.status)||0, body=String(r?.responseText||r?.response||'');
        let login=false;
        try{login=new URL(r.finalUrl).hostname==='accounts.google.com';}catch{}
        if(login||status===401||status===403||/ServiceLogin|accounts\.google\.com|Sign in with Google/i.test(body.slice(0,20000)))return 'Google požaduje přihlášení k webové aplikaci. V nasazení musí být Spustit jako: Já a Přístup: Kdokoli (nikoli jen uživatelé s účtem Google).';
        if(status===404)return 'Adresa /exec neexistuje. V Apps Script zkontroluj aktivní nasazení a spusť setupPatreonDrive znovu.';
        if(status===429)return 'Google omezil počet požadavků. Zkus to později.';
        if(status>=500)return 'Google Apps Script má chybu (HTTP '+status+'). Otevři v projektu Spuštění a zkontroluj poslední chybu.';
        if(status===0)return 'Správce userscriptů neprovedl požadavek. Povol script.google.com a script.googleusercontent.com.';
        if(status<200||status>=300)return 'Apps Script HTTP '+status+'. Ověř nové nasazení a přístup.';
        return 'Nasazení nevrátilo JSON. Pravděpodobně je zveřejněna jiná/stará verze nebo Google zobrazuje stránku s chybou. Spusť nový setupPatreonDrive.';
    }
    async function driveCall(action,details={},pair=drivePair,track=true){
        if(!pair||!validDriveEndpoint(pair.endpoint)||!/^[a-f0-9]{64}$/i.test(pair.token||''))throw new Error('Nejdřív spáruj Google Disk.');
        let r;
        try{
            r=await driveRequest({method:'POST',url:pair.endpoint,headers:{'Content-Type':'text/plain; charset=utf-8'},data:JSON.stringify({...details,action,token:pair.token,rootId:pair.rootId||''})},track);
        }catch(e){if(/přerušeno/i.test(e.message))throw e;throw new Error('Google Disk: '+e.message.replace(/^Google Disk: /,'')+'. Zkontroluj povolení script.google.com a script.googleusercontent.com ve správci userscriptů.');}
        if([301,302,303].includes(r.status)){
            // ContentService may redirect to a one-time Google-hosted response URL.
            // Send a new GET only to that exact Google origin, without the pairing token.
            const raw=(r.responseHeaders||'').match(/^location:\s*(\S+)\s*$/im)?.[1];
            let redirect;try{const u=new URL(raw);if(u.origin==='https://script.googleusercontent.com'&&!u.username&&!u.password)redirect=u.href;}catch{}
            if(redirect)r=await driveRequest({method:'GET',url:redirect},track);
        }
        if(r.status<200||r.status>=300)throw new Error(driveResponseError(r));
        let data;
        try{data=JSON.parse(r.responseText||r.response);}catch{throw new Error(driveResponseError(r));}
        if(!data?.ok){
            const messages={NOT_SETUP:'Aplikace ještě není inicializovaná. Spusť setupPatreonDrive v editoru.',AUTH:'Neplatný nebo zrušený párovací kód. Spusť setupPatreonDrive a zkopíruj nejnovější celý řádek PDL2.',FOLDER:'Složka není dostupná nebo se změnila. Proveď nové párování.',DUPLICATE:'Duplicitní název na Disku; vyřeš konflikt ručně.',TYPE:'Konflikt názvu se složkou nebo dokumentem Google.',BUSY:'Disk je právě zaneprázdněný.',PATH:'Neplatná cesta.',SIZE:'Neplatná velikost.',BAD_REQUEST:'Neplatný požadavek.',API_DISABLED:'Drive API není povoleno. V Apps Script u Služby klikni + a přidej Drive API v3.',API_AUTH:'Chybí oprávnění k Disku. Spusť setupPatreonDrive, autorizuj Google účet a nasad novou verzi.',API_NOTFOUND:'Cílová složka nebo soubor není dostupný.',API_QUOTA:'Vyčerpána kvóta nebo limit Google Disku.',API:'Chyba Google Drive API / kvóta / oprávnění. Spusť setupPatreonDrive a zkontroluj protokol.',SERVER:'Chyba Apps Scriptu. Ověř poslední spuštění v editoru.'};
            throw new Error('Google Disk: '+(messages[data?.code]||'Párování nebo požadavek selhal. Zkontroluj, zda je nasazena správná verze.'));
        }
        return data;
    }
    async function assertDriveReady(){
        if(!driveEnabled())return;
        if(!validDrivePair(drivePair))throw new Error('Zvolen Google Disk, ale není spárovaný. Použij tlačítko Spárovat.');
        const pair=drivePair,info=await driveCall('ping',{},pair);
        if(info.version!==1||info.rootId!==pair.rootId||drivePair!==pair||!driveEnabled())throw new Error('Cíl Google Disku se změnil nebo je nekompatibilní. Znovu spáruj.');
        if(info.revision!==DRIVE_REVISION)throw new Error('Aktualizuj Code.gs na 2.4.0 a znovu nasaď existující webovou aplikaci (nová verze). Párování neměň.');
    }
    function setDriveConnectionStatus(message,type='info'){
        driveConnectionStatus=message;
        const el=document.getElementById('pdl-drive-status');
        if(el){el.textContent=message;el.style.color=type==='error'?'#fca5a5':type==='success'?'#86efac':'#9ca3af';}
        addLog(message,type);
    }
    async function pairGoogleDrive(){
        if(STATE.isRunning||galleryBusy||drivePairBusy||destinationLock)return;
        const input=prompt('Vlož celý párovací řádek PDL2|... z protokolu setupPatreonDrive.\nStarší instalace: můžeš vložit adresu /exec a potom bude vyžádán starý klíč.');
        if(input===null)return;
        let candidate=parseDrivePairCode(input);
        if(!candidate){
            const endpoint=validDriveEndpoint(input);
            if(endpoint){
                const token=(prompt('Vlož původní 64znakový párovací kód:')||'').trim();
                if(/^[a-f0-9]{64}$/i.test(token))candidate={endpoint,token};
            }else if(drivePair&&/^[a-f0-9]{64}$/i.test(input.trim()))candidate={endpoint:drivePair.endpoint,token:input.trim()};
        }
        if(!candidate){setDriveConnectionStatus('Neplatný párovací kód. Zkopíruj celý řádek začínající PDL2|, ne jen URL nebo část kódu.','error');return;}
        drivePairBusy=true;
        const btn=document.getElementById('pdl-btn-start');if(btn)btn.disabled=true;
        try{
            setDriveConnectionStatus('Ověřuji spojení s Google Diskem…');
            const info=await driveCall('ping',{},candidate);
            if(info.version!==1||info.revision!==DRIVE_REVISION||!validDriveId(info.rootId))throw new Error('Google Disk: nekompatibilní odpověď.');
            const pair={endpoint:candidate.endpoint,token:candidate.token,rootId:info.rootId,rootName:String(info.rootName||'Google Disk').slice(0,200)};
            GM_setValue(DRIVE_PAIR_KEY,pair);drivePair=pair;
            settings.storageTarget='drive';saveSettings();
            document.getElementById('pdl-storageTarget').value='drive';
            displayRoot();setDriveConnectionStatus('Google Disk spárován: '+pair.rootName,'success');
        }catch(e){setDriveConnectionStatus('Párování selhalo: '+e.message,'error');}
        finally{drivePairBusy=false;if(btn&&!STATE.isRunning)btn.disabled=false;}
    }
    async function testGoogleDrive(){
        if(STATE.isRunning||galleryBusy||drivePairBusy||destinationLock)return;
        if(!validDrivePair(drivePair)){setDriveConnectionStatus('Nejdřív vlož párovací kód.','warn');return;}
        drivePairBusy=true;
        const btn=document.getElementById('pdl-btn-start');if(btn)btn.disabled=true;
        try{
            setDriveConnectionStatus('Testuji připojení…');
            await assertDriveReady();
            // An authenticated stat of a non-existing file verifies actual access without writing anything.
            const data=await driveCall('stat',{path:'pdl-test-'+Date.now()+'.txt'});
            if(!Object.hasOwn(data,'file'))throw new Error('Server nevrátil kontrolní výsledek.');
            setDriveConnectionStatus('Připojení je v pořádku. Cílová složka: '+drivePair.rootName,'success');
        }catch(e){setDriveConnectionStatus('Test selhal: '+e.message,'error');}
        finally{drivePairBusy=false;if(btn&&!STATE.isRunning)btn.disabled=false;}
    }
    async function checkDrive(path,expected={}){
        if(!validPath(path))throw new Error('Neplatná cesta na Google Disku.');
        const data=await driveCall('stat',{path});
        const f=data.file;
        if(!f||!validDriveId(f.id)||!Number.isSafeInteger(f.size)||f.size<=0||(expected.size!=null&&expected.size!==f.size))return null;
        const sha256=typeof f.sha256==='string'&&/^[a-f0-9]{64}$/i.test(f.sha256)?f.sha256.toLowerCase():null;
        if(expected.sha256&&(!sha256||expected.sha256.toLowerCase()!==sha256))return null;
        run.checked++;
        return {size:f.size,sha256:sha256||expected.sha256||null,driveId:f.id,verified:expected.sha256&&sha256?'drive-sha256':'drive-size'};
    }
    function driveOffset(response,size){
        if(response.status===200||response.status===201)return size;
        if(response.status!==308)throw new Error('Google Disk: upload HTTP '+response.status);
        const match=(response.responseHeaders||'').match(/^range:\s*bytes=0-(\d+)\s*$/im);
        if(!match)return 0;
        const offset=Number(match[1])+1;
        if(!Number.isSafeInteger(offset)||offset<=0||offset>=size)throw new Error('Google Disk: neplatný stav přenosu.');
        return offset;
    }
    async function writeDrive(path,blob,allowStopped=false){
        if(!driveEnabled()||!validDrivePair(drivePair)||!validPath(path)||!blob?.size)throw new Error('Google Disk: neplatný cíl nebo prázdný soubor.');
        const expected={size:blob.size,sha256:await hashBlob(blob)};
        const mime=(blob.type||'application/octet-stream').split(';')[0];
        let last;
        // A fresh session may be needed after expiration. Each session resumes via Range.
        for(let attempt=0;attempt<=settings.retries;attempt++){
            if(!allowStopped&&!await canContinue())throw new Error('Přerušeno');
            try{
                const init=await driveCall('begin',{path,size:blob.size,mime});
                const session=driveSessionURL(init.session);
                if(!session||!validDriveId(init.fileId))throw new Error('Google Disk: neplatná adresa nahrávání.');
                let offset=0,stalls=0;
                for(let failed=0;offset<blob.size;){
                    if(!allowStopped&&!await canContinue())throw new Error('Přerušeno');
                    const end=Math.min(offset+DRIVE_CHUNK,blob.size),chunk=blob.slice(offset,end);
                    let response;
                    try{
                        response=await driveRequest({method:'PUT',url:session,headers:{'Content-Type':mime,'Content-Range':'bytes '+offset+'-'+(end-1)+'/'+blob.size},data:chunk});
                        if(![200,201,308].includes(response.status))throw new Error('Google Disk: upload HTTP '+response.status);
                    }catch(error){
                        if((!allowStopped&&STATE.shouldStop)||failed++>=settings.retries)throw error;
                        run.retries++;await sleep(1000*2**(failed-1));
                        // Do not guess whether the last chunk arrived.
                        response=await driveRequest({method:'PUT',url:session,headers:{'Content-Range':'bytes */'+blob.size},data:''});
                    }
                    const next=driveOffset(response,blob.size);
                    if(next<offset||next>end)throw new Error('Google Disk: neočekávaný rozsah dat.');
                    if(next===offset){if(++stalls>settings.retries)throw new Error('Google Disk: přenos se neposouvá.');}
                    else{stalls=0;failed=0;}
                    offset=next;run.inflight=offset;downloadMetrics();
                }
                // Compare actual Drive metadata, and do not mark a placeholder or incomplete file as saved.
                const checked=await checkDrive(path,expected);
                if(!checked||checked.driveId!==init.fileId)throw new Error('Google Disk: kontrola velikosti nebo kontrolního součtu selhala.');
                run.bytes+=blob.size;return checked;
            }catch(e){
                last=e;
                if((STATE.shouldStop&&!allowStopped)||attempt===settings.retries)throw e;
                // The last PUT may have completed even though its response was lost.
                if(expected.sha256){
                    try{const checked=await checkDrive(path,expected);if(checked?.verified==='drive-sha256'){run.bytes+=blob.size;return checked;}}catch{}
                }
                run.retries++;await sleep(1000*2**attempt);
            }finally{run.inflight=0;downloadMetrics();}
        }
        throw last||new Error('Google Disk: uložení selhalo.');
    }
    function persistArchive() { GM_setValue(ARCHIVE_KEY, archive); }
    function validPath(path) {
        return typeof path === 'string' && path.length > 0 && !/^[\\/]|[\\:\x00-\x1f]/.test(path)
            && path.split('/').every(p => p && p !== '.' && p !== '..');
    }
    function safeFolder(raw) { if(String(raw||'').split(/[\\/]/).some(s=>s==='.'||s==='..')||/^[\\/]|^[A-Za-z]:/.test(String(raw||'')))return ''; return String(raw || '').replace(/\\/g,'/').replace(/\/+$/,'').split('/').filter(Boolean).map(sanitizeFileName).join('/'); }
    function scopeFor(creator, folder, target=archiveTarget()) {
        const key = target==='local'?creator+'|'+folder:target+'|'+creator+'|'+folder;
        if (!Object.hasOwn(archive.scopes,key)) archive.scopes[key] = {creator,folder,target,posts:{},pending:[]};
        return archive.scopes[key];
    }
    function migrateCatalog(scope, catalog) {
        for (const p of catalog) {
            if (!/^\d+$/.test(String(p.id))) continue;
            const entry = scope.posts[p.id] ||= {files:{},complete:false};
            entry.record ||= p;
        }
    }

    async function readScopeCatalog(scope){
        const path=scope.folder+'/catalog.json';
        let data;
        if(driveEnabled()){
            const reply=await driveCall('catalog',{path});data=reply.catalog;
            if(!data&&reply.reason!=='NOT_FOUND')throw new Error('Katalog na Disku nelze načíst: '+reply.reason);
        }else if(rootHandle){
            try{const file=await (await fileHandle(path)).getFile();if(file.size>8000000)throw new Error('Katalog je příliš velký.');data=JSON.parse(await file.text());}
            catch(e){if(e.name!=='NotFoundError')throw e;}
        }
        if(!data)return;
        const saved=data.scope;
        if(data.schema!==2||!saved||saved.creator!==scope.creator||saved.folder!==scope.folder||(saved.target||'local')!==(scope.target||'local')||!saved.posts||typeof saved.posts!=='object')throw new Error('Katalog neodpovídá zvolenému autorovi, složce nebo úložišti.');
        let imported=0;
        for(const [id,p] of Object.entries(saved.posts)){
            if(!/^\d+$/.test(id)||!p||!p.record||String(p.record.id)!==id||!p.files||typeof p.files!=='object'||!Array.isArray(p.record.images)||!Array.isArray(p.record.attachments))continue;
            if(!Object.hasOwn(scope.posts,id)){scope.posts[id]={...p,complete:false,files:Object.fromEntries(Object.entries(p.files).filter(([k,f])=>k!=='__proto__'&&f&&validPath(f.path)))};imported++;}
        }
        if(imported){persistArchive();addLog('Z katalogu úložiště obnoveno '+imported+' příspěvků.','success');}
    }
    function scopeReferences(scope){
        const refs=new Map();
        for(const [id,post] of Object.entries(scope.posts)){
            if(!/^\d+$/.test(id)||!post||!post.record)continue;
            post.files ||= {};
            const add=(path,key,kind,record)=>{
                if(!validPath(path))return;
                const full=scope.folder+'/'+path;
                if(!refs.has(full))refs.set(full,[]);
                if(!refs.get(full).some(r=>r.post===post&&r.key===key))refs.get(full).push({post,id,path,key,kind,record});
            };
            const oldEntries=Object.entries(post.files).filter(([,f])=>f&&validPath(f.path));
            for(const [key,f] of oldEntries)add(f.path,key,'file',f.record);
            const record=post.record;
            for(const f of [...(record.images||[]),...(record.attachments||[])]){
                if(!f||!validPath(f.relativePath))continue;
                const found=oldEntries.find(([,e])=>e.path===f.relativePath);
                if(!found)add(f.relativePath,'audit:'+f.relativePath,'media',f);
            }
            if(validPath(record.htmlPostPath)&&!oldEntries.some(([,f])=>f.path===record.htmlPostPath))add(record.htmlPostPath,'html','html',null);
        }
        return refs;
    }
    async function auditScope(scope){
        embeddedThumbCache.clear();
        const refs=scopeReferences(scope),paths=[...refs.keys()], results=new Map();
        if(driveEnabled()){
            // Keep each request below the GAS body limit, even with long paths.
            let batch=[],len=0;
            const flush=async()=>{
                if(!batch.length)return;
                const reply=await driveCall('audit',{paths:batch});
                if(!Array.isArray(reply.results)||reply.results.length!==batch.length)throw new Error('Neúplná odpověď kontroly Disku.');
                for(const r of reply.results){if(!batch.includes(r.path)||results.has(r.path)||r.error)throw new Error('Kontrola Disku: '+(r.error||'neplatná odpověď')+' – '+r.path);results.set(r.path,r.file);}
                batch=[];len=0;
            };
            for(const path of paths){
                if(STATE.isRunning&&STATE.shouldStop)return null;
                const size=JSON.stringify(path).length+2;
                if(batch.length>=40||len+size>16000)await flush();
                batch.push(path);len+=size;
            }
            await flush();
        }else{
            if(!rootHandle)throw new Error('Pro kontrolu lokálních souborů vyber kořenový adresář (Downloads nelze číst).');
            if(await rootHandle.queryPermission({mode:'readwrite'})!=='granted')throw new Error('Obnov oprávnění ke kořenovému adresáři.');
            for(const path of paths){
                if(STATE.isRunning&&STATE.shouldStop)return null;
                try{const f=await (await fileHandle(path)).getFile();results.set(path,{size:f.size,sha256:await hashBlob(f)});}
                catch(e){if(e.name==='NotFoundError')results.set(path,null);else throw e;}
            }
        }
        if(STATE.isRunning&&STATE.shouldStop)return null;
        let missing=0,damaged=0,ok=0;const affected=new Set();
        for(const [path,items] of refs){
            const f=results.get(path);let status='ok';
            if(!f||!Number.isSafeInteger(f.size)||f.size<=0||(driveEnabled()&&!validDriveId(f.id)))status='missing';
            for(const r of items){
                const prior=r.post.files[r.key]||{};
                const expected=prior.size!=null&&prior.size!==f?.size||prior.sha256&&(!f?.sha256||prior.sha256.toLowerCase()!==f.sha256.toLowerCase());
                const good=status!=='missing'&&!expected;
                if(good){
                    r.post.files[r.key]={...prior,path:r.path,record:prior.record||r.record,done:true,size:f.size,sha256:f.sha256||null,verified:driveEnabled()?'drive-audit':'local-audit',integrity:'ok',...(driveEnabled()?{driveId:f.id}:{})};
                }else{
                    const entry={...prior,path:r.path,record:prior.record||r.record,done:false,integrity:status==='missing'?'missing':'mismatch'};delete entry.driveId;
                    r.post.files[r.key]=entry;r.post.complete=false;affected.add(r.id);
                    if(status!=='missing')status='mismatch';
                    addLog('Archiv: '+entry.integrity+' – '+path,'warn');
                }
            }
            if(status==='missing')missing++;else if(status==='mismatch')damaged++;else ok++;
        }
        const pending=new Map((scope.pending||[]).filter(p=>p&&/^\d+$/.test(p.id)).map(p=>[p.id,p]));
        for(const id of affected){const p=scope.posts[id].record;pending.set(id,{id,url:postURL(p.url)?.id===id?postURL(p.url).url:'https://www.patreon.com/posts/'+id,title:String(p.title||'')});}
        scope.pending=[...pending.values()];
        persistArchive();
        const summary='Kontrola: '+ok+' v pořádku, '+missing+' chybí, '+damaged+' nesouhlasí; k doplnění '+affected.size+' příspěvků.';
        addLog(summary,affected.size?'warn':'success');
        return {summary,ok,missing,damaged,affected:affected.size};
    }
    async function requestArchiveAudit(){
        if(STATE.isRunning||galleryBusy||drivePairBusy||destinationLock)return;
        destinationLock=true;
        try{
            getCreatorInfo();
            if(!validPath(STATE.baseFolder))throw new Error('Neplatná cílová složka.');
            if(driveEnabled())await assertDriveReady();
            const scope=scopeFor(STATE.creatorName,STATE.baseFolder);
            if(!driveEnabled())migrateCatalog(scope,GM_getValue('patreon_catalog_'+STATE.creatorName+'_'+STATE.baseFolder,[]));
            await readScopeCatalog(scope);
            const result=await auditScope(scope);
            if(result){updateHUDStatus(result.summary);addLog('Chybějící soubory doplníš režimem Doplnit chybějící → Spustit. Nic nebylo smazáno.','info');}
        }catch(e){addLog('Kontrola archivu: '+e.message,'error');}
        finally{destinationLock=false;}
    }

    function checkpoint() { if (activeScope && activePost) persistArchive(); }
    function stableUrl(raw, postId) {
        const u = httpUrl(raw, 'https://www.patreon.com/');
        if (!u) return String(raw || '');
        const media = mediaInfo(u,postId);
        return media ? 'patreon-media:' + media.key : u.href;
    }
    async function hashBlob(blob) {
        if (blob.size > MAX_HASH || !globalThis.crypto?.subtle) return null;
        const hash = await crypto.subtle.digest('SHA-256',await blob.arrayBuffer());
        return [...new Uint8Array(hash)].map(b=>b.toString(16).padStart(2,'0')).join('');
    }
    async function fingerprint(value) {
        return (await hashBlob(new Blob([JSON.stringify(value)]))) || JSON.stringify(value);
    }
    async function archiveDB() {
        return new Promise((resolve,reject) => {
            const req = indexedDB.open('patreon-downloader-handles',1);
            req.onupgradeneeded = () => req.result.createObjectStore('handles');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }
    async function storedHandle(value, write = false) {
        const db = await archiveDB();
        try { return await new Promise((resolve,reject) => {
            const tx = db.transaction('handles',write ? 'readwrite':'readonly');
            const req = write ? tx.objectStore('handles').put(value,'root') : tx.objectStore('handles').get('root');
            tx.oncomplete = () => resolve(req.result);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        }); } finally { db.close(); }
    }
    function displayRoot() {
        const el = document.getElementById('pdl-root-info');
        const cloud=driveEnabled();
        for(const id of ['pdl-pick-root','pdl-clear-root']){const b=document.getElementById(id);if(b)b.hidden=cloud;}
        for(const id of ['pdl-drive-pair','pdl-drive-test','pdl-drive-status','pdl-drive-unpair','pdl-drive-open','pdl-drive-catalog','pdl-drive-help']){const b=document.getElementById(id);if(b)b.hidden=!cloud||(['pdl-drive-open','pdl-drive-catalog'].includes(id)&&!drivePair);}
        if(cloud){const status=document.getElementById('pdl-drive-status');if(status)status.textContent=driveConnectionStatus||(drivePair?'Uložené párování – můžeš ověřit spojení.':'Vlož jeden kód z jednorázového nastavení.');if(el)el.textContent=drivePair?'Google Disk: '+drivePair.rootName+' (uvnitř autorizované složky)':'Google Disk není spárovaný.';return;}
        if (el) el.textContent = rootHandle ? 'Vybraný kořen: ' + rootHandle.name + ' (cesty uvnitř)' : rootNeedsPermission ? 'Kořen uložen, ale vyžaduje nové povolení. Vyber jej znovu.' : 'Downloads (bez kontroly disku)';
    }
    async function pickArchiveRoot() {
        if (STATE.isRunning||driveEnabled()||galleryBusy||destinationLock) return;
        try {
            const picker = window.showDirectoryPicker || globalThis.showDirectoryPicker;
            if (typeof picker !== 'function') { addLog('Výběr adresáře není v tomto prohlížeči dostupný. Použij Edge nebo Chrome.', 'warn'); return; }
            rootHandle = await picker.call(window,{mode:'readwrite',id:'patreonArchive'});
            rootNeedsPermission=false;
            try { await storedHandle(rootHandle,true); } catch { addLog('Prohlížeč nepovolil zapamatování složky; výběr platí pro tuto stránku.','warn'); }
            displayRoot();
        } catch(e) { if(e.name !== 'AbortError') addLog('Výběr složky: '+e.message,'error'); }
    }
    async function restoreRoot() {
        try {
            const root = await storedHandle();
            if(root && !STATE.isRunning){if(await root.queryPermission({mode:'readwrite'})==='granted'){rootHandle=root;rootNeedsPermission=false;}else rootNeedsPermission=true;}
        } catch {}
        displayRoot();
    }
    async function fileHandle(path, create = false) {
        if (!rootHandle || !validPath(path)) throw new Error('Neplatná cesta nebo nevybraný adresář');
        const parts = path.split('/');
        let dir = rootHandle;
        for (const part of parts.slice(0,-1)) dir = await dir.getDirectoryHandle(part,{create});
        return dir.getFileHandle(parts.at(-1),{create});
    }
    async function checkDisk(path, expected) {
        try {
            const file = await (await fileHandle(path)).getFile();
            if (!file.size || (expected?.size != null && file.size !== expected.size)) return null;
            const sha256 = await hashBlob(file);
            if (expected?.sha256 && sha256 !== expected.sha256) return null;
            run.checked++;
            return {size:file.size,sha256,verified:expected?.sha256 ? 'sha256' : expected?.size != null ? 'size':'baseline'};
        } catch(e) { if(e.name === 'NotFoundError') return null; throw e; }
    }
    async function writeDisk(path, blob) {
        const expected = {size:blob.size,sha256:await hashBlob(blob)};
        if (!blob.size) throw new Error('Prázdný soubor');
        const handle = await fileHandle(path,true);
        const writer = await handle.createWritable();
        try { await writer.write(blob); await writer.close(); }
        catch(e) { try { await writer.abort(); } catch {} throw e; }
        const checked = await checkDisk(path,expected);
        if (!checked) throw new Error('Ověření zápisu selhalo');
        return checked;
    }
    function choosePath(kind, fileName, postId, date, oldPath) {
        if (!settings.reorganize && validPath(oldPath)) return oldPath;
        if (settings.layout === 'post') return 'posts-by-id/' + postId + '/' + kind + '/' + fileName;
        if (settings.layout === 'year') return (date.match(/^\d{4}/)?.[0] || 'bez-data') + '/' + kind + '/' + fileName;
        if (settings.layout === 'flat') return fileName;
        return kind + '/' + fileName;
    }
    function relativeBetween(fromFile,toFile) {
        const a = fromFile.split('/').slice(0,-1), b = toFile.split('/');
        while(a.length && b.length && a[0]===b[0]) { a.shift(); b.shift(); }
        return '../'.repeat(a.length) + localPath(b.join('/'));
    }
    function priorFile(key, candidates, kind) {
        const existing = activePost?.files?.[key];
        if (existing && validPath(existing.path)) return existing;
        const record = activePost?.record;
        const arr = kind==='images' ? record?.images : record?.attachments;
        const old = arr?.find(x=>candidates.includes(stableUrl(x.origUrl || x.url,record.id)));
        if(!old||!validPath(old.relativePath))return null;
        return Object.values(activePost.files||{}).find(f=>f.path===old.relativePath)||{path:old.relativePath,record:old,legacy:true};
    }
    async function reuseFile(key, prior, force = false) {
        if (force || !prior || !validPath(prior.path)) return null;
        let info = {};
        if (driveEnabled()) {
            info=await checkDrive(STATE.baseFolder+'/'+prior.path,prior);
            if(!info)return null;
        } else if (rootHandle) {
            info = await checkDisk(STATE.baseFolder+'/'+prior.path,prior);
            if (!info) return null;
        } else if (prior.legacy || !prior.done) {
            // 1.5 records claimed success even if individual transfer failed; do not assume integrity.
            return null;
        }
        run.reused++;
        const r = {...prior,...info,done:true,integrity:'ok'};
        if (activePost) {for(const k of Object.keys(activePost.files))if(k!==key&&activePost.files[k].path===r.path)delete activePost.files[k];activePost.files[key]=r;checkpoint();}
        updateHUDStats();
        return r;
    }
    function blobDataUrl(blob){
        return new Promise((resolve,reject)=>{
            const reader=new FileReader();reader.onload=()=>resolve(reader.result);
            reader.onerror=()=>reject(reader.error||new Error('Převod dat selhal'));reader.readAsDataURL(blob);
        });
    }
    async function saveBlobOrGM(blob,path,originalUrl,allowStopped=false){
        if(!blob?.size)return {ok:false,error:'Prázdný soubor'};
        if(driveEnabled()){
            const result=await writeDrive(path,blob,allowStopped);
            return {ok:true,...result};
        }
        if(rootHandle){
            const result=await writeDisk(path,blob);
            run.bytes+=blob.size;return {ok:true,...result};
        }
        const blocked=blockedDownloadResult(path);
        if(blocked)return blocked;
        let result={ok:false,error:'Uložení binárního souboru selhalo'};
        // Malé soubory: data URL je kompatibilnější s Firefoxem/Violentmonkey než blob URL.
        // Zachováme původní příponu i bajty, bez druhého stahování z Patreonu.
        const binary=new Blob([blob],{type:'application/octet-stream'});
        if(binary.size<=10*1024*1024){
            try{
                result=await downloadFileGM(await blobDataUrl(binary),path);
                if(result.ok){run.bytes+=blob.size;return {...result,size:blob.size};}
                if(result.permanent)return result;
                addLog('Uložení přes data URL selhalo: '+result.error+'; zkouším Blob.','warn');
            }catch(e){addLog('Převod data URL: '+transferError(e),'warn');}
        }
        if(STATE.shouldStop&&!allowStopped)return result;
        const objectUrl=URL.createObjectURL(binary);
        try{
            result=await downloadFileGM(objectUrl,path);
            if(result.ok){run.bytes+=blob.size;return {...result,size:blob.size};}
            if(result.permanent)return result;
            if(originalUrl&&!STATE.shouldStop){
                addLog('Uložení přes Blob selhalo: '+result.error+'; zkouším přímý přenos.','warn');
                return await downloadFileGM(originalUrl,path);
            }
            return result;
        }finally{URL.revokeObjectURL(objectUrl);}
    }
    function nativePatreonAttachment(url){
        try{
            const u=new URL(url);
            return /(^|\.)patreon\.com$/i.test(u.hostname)&&u.pathname==='/file';
        }catch{return false;}
    }
    async function verifyAttachmentBlob(blob,name,headers=''){
        if(!blob?.size)throw new Error('Server vrátil prázdný soubor');
        const mime=(headers.match(/^content-type:\s*([^;\r\n]+)/im)?.[1]||blob.type||'').trim().toLowerCase();
        if(/^(text\/html|application\/xhtml\+xml)$/.test(mime))throw new Error('Server vrátil HTML namísto přílohy ('+mime+')');
        const head=await blob.slice(0,256).text();
        if(/^\s*(?:<!doctype\s+html|<html|<head|<body)\b/i.test(head))throw new Error('Odpovědí je HTML, nikoli soubor');
        if(/\.rtf$/i.test(name)&&!/^\s*\{\\rtf\d/i.test(head.replace(/^\uFEFF/,'')))throw new Error('Neplatná hlavička RTF (soubor není RTF)');
        return true;
    }
    async function fetchAttachment(url){
        // Native /file requires the current authenticated session. Signed CDN URLs do not need cookies.
        // GM XHR follows redirects and can read cross-origin binary data.
        try{return await requestLinked(url);}
        catch(e){
            if(!nativePatreonAttachment(url)||STATE.shouldStop)throw e;
            // Same-origin browser fetch is useful when the userscript extension loses session cookies.
            try{
                const r=await fetch(url,{credentials:'include',signal:AbortSignal.timeout(60000)});
                if(!r.ok)throw new Error('HTTP '+r.status);
                return {response:await r.blob(),responseHeaders:[...r.headers].map(([k,v])=>k+': '+v).join('\r\n'),finalUrl:r.url};
            }catch(f){throw new Error('GM XHR: '+e.message+'; fetch: '+f.message);}
        }
    }
    async function transferAttachment(att,path){
        if(!driveEnabled()&&!rootHandle){const blocked=blockedDownloadResult(path);if(blocked)return blocked;}
        const urls=[...new Set([att.fallback,att.url,...(att.candidates||[])].filter(Boolean))];
        let last='Žádná dostupná varianta přílohy';
        for(let attempt=0;attempt<=settings.retries;attempt++){
            for(const url of urls){
                if(!await canContinue())return {ok:false,error:'Přerušeno'};
                const label=nativePatreonAttachment(url)?'Patreon /file':url===att.fallback?'podepsaná CDN adresa':'zdroj přílohy';
                try{
                    const res=await fetchAttachment(url);
                    await verifyAttachmentBlob(res.response,att.name,res.responseHeaders||'');
                    const result=await saveBlobOrGM(res.response,path,null);
                    if(result.ok){addLog('Příloha uložena: '+att.name+' ('+res.response.size+' B; '+label+').','success');return {...result,url};}
                    if(result.permanent)return result;
                    last=result.error||'Uložení souboru selhalo';
                    addLog('Příloha '+att.name+' ('+label+'): '+last,'warn');
                    // Binary data was validated; last resort direct download from the same authorized URL.
                    if(!driveEnabled()&&!rootHandle&&!STATE.shouldStop){
                        const direct=await downloadFileGM(url,path);
                        if(direct.ok)return {...direct,url};
                        if(direct.permanent)return direct;
                        last=direct.error||last;
                    }
                }catch(e){last=e.message;addLog('Příloha '+att.name+' ('+label+'): '+last,'warn');}
            }
            if(attempt<settings.retries&&!STATE.shouldStop){run.retries++;await sleep(1000*2**attempt);}
        }
        return {ok:false,error:last};
    }
    async function archiveTransfer(urls,path,kind) {
        for (let attempt=0;attempt<=settings.retries;attempt++) {
            for (const url of [...new Set(urls.filter(Boolean))]) {
                if (!await canContinue()) return {ok:false};
                try {
                    if (driveEnabled()||rootHandle) {
                        const res = await requestLinked(url);
                        const blob = res.response;
                        const mime=(blob.type||'').toLowerCase();
                        if (!blob.size || (/text\/html/.test(mime) && kind!=='page') || (kind==='image' && mime && !/^image\//.test(mime) && mime!=='application/octet-stream')) throw new Error('Neočekávaný typ odpovědi: '+mime);
                        const written = await saveBlobOrGM(blob,path);
                        return {...written,url};
                    }
                    const result=await downloadFileGM(url,path);
                    if (result.ok) return {...result,url};
                    if (result.permanent) return result;
                } catch(e) { addLog('Přenos: '+e.message,'warn'); }
            }
            if (attempt<settings.retries && !STATE.shouldStop) {run.retries++;await sleep(1000*2**attempt);}
        }
        return {ok:false};
    }
    function logFile(key,path,record,result) {
        if (!activePost) return;
        for(const k of Object.keys(activePost.files))if(k!==key&&activePost.files[k].path===path)delete activePost.files[k];
        activePost.files[key] = {path,record,done:true,size:result.size??null,sha256:result.sha256??null,verified:result.verified||'GM',...(result.driveId?{driveId:result.driveId}:{})};
        checkpoint();
    }
    function downloadMetrics() {
        const seconds = Math.max(1,(Date.now()-run.started)/1000);
        const rate=(run.bytes+run.inflight)/seconds;
        const remaining=run.finished ? seconds/run.finished*Math.max(0,run.known-run.finished):null;
        const fmt=t=>Math.floor(t/3600)+':'+String(Math.floor(t/60)%60).padStart(2,'0')+':'+String(Math.floor(t)%60).padStart(2,'0');
        const mb=n=>(n/1048576).toFixed(1)+' MB';
        const el=document.getElementById('pdl-metrics');
        if(el) el.textContent = `${run.finished}/${run.known} postů (načtené) | ${run.reused} využito | ${run.checked} ověřeno | ${run.updated} změněno | ${run.retries} opakování | ${mb(run.bytes+run.inflight)}${run.sizeUnknown?'+':''} | ${mb(rate)}/s | ${run.started?fmt(seconds):'0:00:00'} | ETA ${remaining==null?'—':fmt(remaining)}`;
    }
    function matchFilters(title,tags,date) {
        const query=settings.keyword.trim().toLowerCase(), tag=settings.tagFilter.trim().toLowerCase();
        if(query && !title.toLowerCase().includes(query)) return false;
        if(tag && !(tags||[]).some(t=>t.toLowerCase().includes(tag))) return false;
        if(settings.dateFrom || settings.dateTo) {
            if(!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
            if(settings.dateFrom && date<settings.dateFrom) return false;
            if(settings.dateTo && date>settings.dateTo) return false;
        }
        return true;
    }
    function backupData() {
        const legacy={};
        if(typeof GM_listValues==='function') for(const k of GM_listValues()) if(/^patreon_(history_|catalog_)/.test(k)) legacy[k]=GM_getValue(k);
        return {format:'patreon-downloader-backup',schema:2,settings:{...settings},archive,legacy};
    }
    async function exportBackup() {
        if(STATE.isRunning||galleryBusy||drivePairBusy||destinationLock) return;
        destinationLock=true;
        try{
            if(driveEnabled())await assertDriveReady();
            const out=await downloadTextFileGM(JSON.stringify(backupData(),null,2),'Patreon-backup-'+new Date().toISOString().slice(0,10)+'.json','application/json');
            addLog(out.ok?'Záloha uložena.':'Záloha selhala.',out.ok?'success':'error');
        }catch(e){addLog('Záloha: '+e.message,'error');}
        finally{destinationLock=false;}
    }
    function importBackup(data) {
        if(data?.format!=='patreon-downloader-backup'||data.schema!==2||data.archive?.schema!==2||!data.archive.scopes||typeof data.archive.scopes!=='object') throw new Error('Neplatná záloha');
        for(const [key,scope] of Object.entries(data.archive.scopes)) {
            if(!scope||typeof scope.creator!=='string'||!validPath(scope.folder)||!scope.posts||typeof scope.posts!=='object') continue;
            const destination=scope.target||'local';
            if(destination!=='local'&&!/^drive:[\w-]{10,}$/.test(destination))continue;
            const target=scopeFor(scope.creator,scope.folder,destination);
            for(const [id,p] of Object.entries(scope.posts)) {
                if(!/^\d+$/.test(id)||!p||typeof p.files!=='object') continue;
                const safeFiles=Object.fromEntries(Object.entries(p.files).filter(([k,f])=>k!=='__proto__'&&f&&validPath(f.path)));
                const old=target.posts[id];
                target.posts[id]={...p,...old,files:{...safeFiles,...old?.files}};
            }
            target.pending=[...new Map([...(scope.pending||[]),...(target.pending||[])].filter(x=>x&&/^\d+$/.test(x.id)&&extractPostId(x.url)===String(x.id)).map(x=>[x.id,x])).values()];
        }
        for(const [k,v] of Object.entries(data.legacy||{})) if(/^patreon_(history_|catalog_)/.test(k)&&Array.isArray(v)) {
            if(k.startsWith('patreon_history_')) GM_setValue(k,[...new Set([...v,...GM_getValue(k,[])])]);
            else GM_setValue(k,[...new Map([...v,...GM_getValue(k,[])].filter(p=>p&&/^\d+$/.test(String(p.id))).map(p=>[String(p.id),p])).values()]);
        }
        for(const k of Object.keys(settings)) if(Object.hasOwn(data.settings||{},k)&&typeof data.settings[k]===typeof settings[k]) settings[k]=data.settings[k];
        settings.retries=Math.min(4,Math.max(0,Number(settings.retries)||0));
        if(!['sync','new','missing','updated','all','current','selected'].includes(settings.mode))settings.mode='sync';
        if(!['legacy','post','year','flat'].includes(settings.layout))settings.layout='legacy';
        if(!['local','drive'].includes(settings.storageTarget))settings.storageTarget='local';
        saveSettings();persistArchive();
    }

    function saveSettings() {
        GM_setValue(SETTINGS_KEY, settings);
    }

    // =========================================================================
    // 2. DETEKCE UMĚLCE A HISTORIE STAŽENÉHO
    // =========================================================================
    function getCreatorInfo() {
        const creatorLink = document.querySelector('a[aria-label="Link to creator\'s page"]');
        if (isPostDetail() && creatorLink) {
            const creatorPath = new URL(creatorLink.href).pathname.split('/').filter(Boolean).pop();
            if (creatorPath) {
                STATE.creatorName = sanitizeFileName(creatorPath);
                STATE.baseFolder = safeFolder(document.getElementById('pdl-folder')?.value || settings.customFolder || `Patreon/${STATE.creatorName}`);
                return STATE.creatorName;
            }
        }
        const pathSegments = window.location.pathname.split('/').filter(Boolean);
        let detected = '';

        for (let seg of pathSegments) {
            if (['cw', 'c', 'm', 'collection', 'posts', 'home', 'messages', 'settings', 'notifications', 'login', 'signup'].includes(seg.toLowerCase())) {
                continue;
            }
            detected = seg;
            break;
        }

        if (!detected) {
            const brandEl = document.querySelector('[data-tag="creator-page-title"], [data-tag="creator-name"]');
            if (brandEl && brandEl.textContent.trim()) {
                const text = brandEl.textContent.trim();
                if (!['recent posts', 'posts', 'home'].includes(text.toLowerCase())) {
                    detected = text;
                }
            }
        }

        STATE.creatorName = sanitizeFileName(detected || 'creator');
        STATE.baseFolder = safeFolder(document.getElementById('pdl-folder')?.value || settings.customFolder || `Patreon/${STATE.creatorName}`);
        return STATE.creatorName;
    }

    function getHistoryStorageKey() {
        return driveEnabled()?'patreon_history_drive_'+(drivePair?.rootId||'unpaired')+'|'+STATE.baseFolder+'|'+(STATE.creatorName||'default'):'patreon_history_'+(STATE.creatorName||'default');
    }

    function loadDownloadedHistory() {
        const hist = GM_getValue(getHistoryStorageKey(), []);
        return new Set(hist.map(String));
    }

    function saveToDownloadedHistory(postId) {
        const set = loadDownloadedHistory();
        set.add(String(postId));
        GM_setValue(getHistoryStorageKey(), Array.from(set));
    }

    function clearDownloadedHistory() {
        if(STATE.isRunning||destinationLock||galleryBusy||drivePairBusy)return;
        getCreatorInfo();
        if (confirm(`Opravdu chcete vymazat historii stažených postů pro "${STATE.creatorName}"? Soubory ani katalog se nesmažou. Při dalším spuštění se znovu ověří jejich stav; režim Znovu stáhnout vše vynutí nový přenos.`)) {
            GM_setValue(getHistoryStorageKey(), []);
            const scope=scopeFor(STATE.creatorName,STATE.baseFolder);
            for(const p of Object.values(scope.posts)) {p.complete=false;p.fingerprint=null;for(const f of Object.values(p.files||{})){f.done=false;delete f.driveId;}}
            persistArchive();
            STATE.initialDownloadedIds.clear();
            STATE.processedInCurrentSession.clear();
            STATE.stats.skippedDuplicates = 0;
            STATE.stats.skippedSmallVariants = 0;
            updateHUDStats();
            addLog(`Historie stažených položek pro "${STATE.creatorName}" byla vymazána.`, 'warn');
        }
    }

    // =========================================================================
    // 3. STYLY A GRAFICKÉ ROZHRANÍ (HUD)
    // =========================================================================
    const HUD_CSS = `
    #patreon-dl-hud {
        position: fixed;
        bottom: 24px;
        right: 24px;
        width: 360px;
        max-width: 90vw;
        background: #141518;
        color: #f3f4f6;
        border: 1px solid #2d2f36;
        border-radius: 14px;
        box-shadow: 0 12px 36px rgba(0,0,0,0.55);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        font-size: 13px;
        z-index: 99999999;
        overflow: hidden;
        transition: transform 0.25s ease, opacity 0.25s ease;
    }
    #patreon-dl-hud.minimized .pdl-body {
        display: none;
    }
    #patreon-dl-hud [hidden] {display:none!important;}
    #patreon-dl-hud * {
        box-sizing: border-box;
    }
    .pdl-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 12px 16px;
        background: #1b1c22;
        border-bottom: 1px solid #2d2f36;
        cursor: pointer;
        user-select: none;
    }
    .pdl-header h3 {
        margin: 0;
        font-size: 14px;
        font-weight: 700;
        display: flex;
        align-items: center;
        gap: 8px;
        color: #ff424d;
    }
    .pdl-header-btns {
        display: flex;
        gap: 8px;
    }
    .pdl-btn-icon {
        background: transparent;
        border: none;
        color: #9ca3af;
        cursor: pointer;
        padding: 4px;
        border-radius: 4px;
        font-size: 14px;
    }
    .pdl-btn-icon:hover {
        color: #fff;
        background: #2d2f36;
    }
    .pdl-body {
        padding: 16px;
        display: flex;
        flex-direction: column;
        gap: 12px;
        max-height: 80vh;
        overflow-y: auto;
    }
    .pdl-checkbox-group {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
        background: #1a1b20;
        padding: 10px;
        border-radius: 8px;
        border: 1px solid #262830;
    }
    .pdl-checkbox-label {
        display: flex;
        align-items: center;
        gap: 6px;
        cursor: pointer;
        font-size: 12px;
        color: #d1d5db;
    }
    .pdl-checkbox-label input[type="checkbox"] {
        accent-color: #ff424d;
        width: 15px;
        height: 15px;
        cursor: pointer;
    }
    .pdl-input-group {
        display: flex;
        flex-direction: column;
        gap: 4px;
    }
    .pdl-input-group label {
        font-size: 11px;
        color: #9ca3af;
        text-transform: uppercase;
        font-weight: 600;
        letter-spacing: 0.5px;
    }
    .pdl-input {
        background: #1c1d24;
        border: 1px solid #323540;
        border-radius: 6px;
        padding: 8px 10px;
        color: #fff;
        font-size: 12px;
        outline: none;
    }
    .pdl-input:focus {
        border-color: #ff424d;
    }
    .pdl-actions {
        display: flex;
        gap: 8px;
        margin-top: 4px;
    }
    .pdl-btn {
        flex: 1;
        padding: 10px;
        border: none;
        border-radius: 8px;
        font-weight: 700;
        font-size: 12px;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        transition: all 0.2s;
    }
    .pdl-btn-primary {
        background: #ff424d;
        color: #fff;
    }
    .pdl-btn-primary:hover {
        background: #e0323c;
    }
    .pdl-btn-secondary {
        background: #2d2f38;
        color: #e5e7eb;
    }
    .pdl-btn-secondary:hover {
        background: #3b3e4a;
    }
    .pdl-btn-danger {
        background: #ef444422;
        color: #ef4444;
        border: 1px solid #ef444455;
    }
    .pdl-btn-danger:hover {
        background: #ef444444;
    }
    .pdl-btn:disabled {
        opacity: 0.4;
        cursor: not-allowed;
    }
    .pdl-progress-box {
        background: #1a1b20;
        border: 1px solid #262830;
        border-radius: 8px;
        padding: 10px;
        display: flex;
        flex-direction: column;
        gap: 6px;
    }
    .pdl-progress-bar-bg {
        width: 100%;
        height: 6px;
        background: #2b2d38;
        border-radius: 3px;
        overflow: hidden;
    }
    .pdl-progress-bar-fill {
        height: 100%;
        width: 0%;
        background: linear-gradient(90deg, #ff424d, #ff7680);
        transition: width 0.3s ease;
    }
    .pdl-status-text {
        font-size: 12px;
        color: #9ca3af;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .pdl-stats-grid {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 6px;
        font-size: 11px;
        text-align: center;
    }
    .pdl-stat-item {
        background: #20222a;
        padding: 6px 4px;
        border-radius: 6px;
        border: 1px solid #2b2e3a;
    }
    .pdl-stat-val {
        font-weight: 700;
        color: #fff;
        font-size: 13px;
    }
    .pdl-stat-lbl {
        color: #8b8f9e;
        font-size: 10px;
    }
    .pdl-logs {
        background: #0d0e11;
        border: 1px solid #23252c;
        border-radius: 6px;
        padding: 8px;
        font-family: monospace;
        font-size: 11px;
        height: 170px;
        min-height: 130px;
        max-height: 45vh;
        flex: 0 0 auto;
        resize: vertical;
        overflow: auto;
        display: block;
    }
    .pdl-log-line {
        line-height: 1.3;
        overflow-wrap: anywhere;
        white-space: pre-wrap;
        margin-bottom: 4px;
    }
    .pdl-log-info { color: #9ca3af; }
    .pdl-log-success { color: #10b981; }
    .pdl-log-warn { color: #f59e0b; }
    .pdl-log-error { color: #ef4444; }
    .pdl-body > * { flex-shrink: 0; min-width: 0; }
    .pdl-compact-on .pdl-compact-hidden { display:none !important; }
    .pdl-compact-on .pdl-compact-card { content-visibility:auto; contain-intrinsic-size:auto 90px; }
    #pdl-light-index { position:fixed;inset:0;z-index:99999980;background:#15171c;color:#eee;overflow:auto;padding:28px max(24px,6vw);font:15px system-ui; }
    #pdl-light-index h2 {margin:0 0 10px;font-size:23px}
    .pdl-light-row {display:flex;justify-content:space-between;gap:14px;padding:12px 0;border-bottom:1px solid #343943;max-width:1000px}
    .pdl-light-row a {color:#b4d6ff;text-decoration:none;overflow-wrap:anywhere}
    .pdl-light-row time {color:#abb2bd;white-space:nowrap}
    #pdl-full-log {position:fixed;inset:5vh 5vw;z-index:100000001;background:#141518;color:#e5e7eb;border:1px solid #4b5563;border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:9px;box-shadow:0 0 0 100vmax #0009;font:13px system-ui;}
    #pdl-full-log textarea {flex:1;min-height:0;resize:none;background:#0d0e11;color:#e5e7eb;border:1px solid #323540;border-radius:5px;padding:10px;font:12px monospace;white-space:pre-wrap;}
    #pdl-full-log[hidden] {display:none!important}

    `;

    let hudEl = null;

    function createHUD() {
        if (document.getElementById('patreon-dl-hud')) return;

        GM_addStyle(HUD_CSS);
        getCreatorInfo();

        hudEl = document.createElement('div');
        hudEl.id = 'patreon-dl-hud';
        hudEl.classList.add('minimized');
        hudEl.innerHTML = `
            <div class="pdl-header" id="pdl-header-toggle">
                <h3>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                        <circle cx="15.5" cy="8.5" r="5.5"/>
                        <rect x="3" y="3" width="4" height="18" rx="1"/>
                    </svg>
                    Patreon Downloader
                </h3>
                <div class="pdl-header-btns">
                    <button class="pdl-btn-icon" id="pdl-btn-reset-hist" title="Resetovat historii staženého pro tohoto tvůrce">🔄</button>
                    <button class="pdl-btn-icon" id="pdl-btn-toggle" title="Rozbalit panel" aria-expanded="false" aria-controls="pdl-body">▴</button>
                </div>
            </div>
            <div class="pdl-body" id="pdl-body">
                <div class="pdl-checkbox-group">
                    <label class="pdl-checkbox-label">
                        <input type="checkbox" id="pdl-opt-img" ${settings.dlImages ? 'checked' : ''}>
                        Obrázky (plné)
                    </label>
                    <label class="pdl-checkbox-label">
                        <input type="checkbox" id="pdl-opt-att" ${settings.dlAttachments ? 'checked' : ''}>
                        Přílohy / soubory
                    </label>
                    <label class="pdl-checkbox-label">
                        <input type="checkbox" id="pdl-opt-links" ${settings.dlLinkedPages ? 'checked' : ''}>
                        Odkazované stránky
                    </label>
                    <label class="pdl-checkbox-label">
                        <input type="checkbox" id="pdl-opt-post" ${settings.dlPostsHtml ? 'checked' : ''}>
                        Posty (HTML)
                    </label>
                    <label class="pdl-checkbox-label">
                        <input type="checkbox" id="pdl-opt-gallery" ${settings.generateGallery ? 'checked' : ''}>
                        HTML Galerie
                    </label>
                </div>

                <div style="background:#1a1b20; padding:8px 10px; border-radius:8px; border:1px solid #262830;">
                    <label class="pdl-checkbox-label">
                        <input type="checkbox" id="pdl-opt-prefer-large" ${settings.preferLargeVariants ? 'checked' : ''}>
                        Ignorovat (small), když existuje (large)
                    </label>
                </div>

                <div class="pdl-input-group">
                    <label>Umístění uvnitř cílové složky:</label>
                    <input type="text" class="pdl-input" id="pdl-folder" value="${escapeHtml(STATE.baseFolder)}">
                </div>

                <div class="pdl-input-group">
                    <label>Cíl archivace</label>
                    <select class="pdl-input" id="pdl-storageTarget"><option value="local">Lokální disk / Downloads</option><option value="drive">Google Disk (online)</option></select>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-drive-pair" hidden>Spárovat Google Disk (1 kód)</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-drive-test" hidden>Ověřit připojení</button>
                    <span id="pdl-drive-status" hidden style="font-size:12px;line-height:1.4;color:#9ca3af;overflow-wrap:anywhere" role="status"></span>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-drive-unpair" hidden>Zrušit párování</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-drive-open" hidden>Otevřít složku na Disku</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-drive-catalog" hidden>Online katalog příspěvků</button>
                    <a id="pdl-drive-help" href="https://github.com/Kamdar-Wolf/Script/tree/main/Patreon-Drive" target="_blank" rel="noopener noreferrer" hidden style="color:#9ca3af;font-size:12px">Návod k jednorázovému připojení</a>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-pick-root">Vybrat kořenový adresář</button>
                    <span id="pdl-root-info" style="font-size:11px;color:#9ca3af">Downloads (bez kontroly disku)</span>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-clear-root">Použít Downloads</button>
                    <label>Režim archivace</label>
                    <select class="pdl-input" id="pdl-mode">
                        <option value="sync">Synchronizovat nové, změny a chybějící</option>
                        <option value="new">Pouze nové (podle historie)</option>
                        <option value="missing">Doplnit chybějící</option>
                        <option value="updated">Zkontrolovat změny příspěvků</option>
                        <option value="all">Znovu stáhnout vše</option>
                        <option value="current">Pouze aktuální příspěvek</option>
                        <option value="selected">Vybrané ID / odkazy</option>
                    </select>
                    <textarea id="pdl-selectedIds" class="pdl-input" placeholder="ID nebo adresy příspěvků (režim Vybrané)"></textarea>
                    <input id="pdl-keyword" class="pdl-input" placeholder="Název obsahuje…">
                    <input id="pdl-tagFilter" class="pdl-input" placeholder="Tag / kolekce obsahuje…">
                    <label>Datum od – do (volitelné)</label>
                    <div style="display:flex;gap:4px"><input type="date" id="pdl-dateFrom" class="pdl-input" style="min-width:0;width:50%"><input type="date" id="pdl-dateTo" class="pdl-input" style="min-width:0;width:50%"></div>
                    <label>Struktura nových souborů</label>
                    <select id="pdl-layout" class="pdl-input"><option value="legacy">Původní (podle typu)</option><option value="post">Každý příspěvek zvlášť</option><option value="year">Podle roku a typu</option><option value="flat">Vše v jedné složce</option></select>
                    <label>Opakování přenosu</label><input id="pdl-retries" class="pdl-input" type="number" min="0" max="4">
                    <label class="pdl-checkbox-label"><input id="pdl-dlAV" type="checkbox"> Video a audio (přímé soubory)</label>
                    <label>Průběžná galerie – po kolika příspěvcích</label><input id="pdl-galleryEvery" class="pdl-input" type="number" min="1" max="100">
                    <label class="pdl-checkbox-label"><input id="pdl-centralGallery" type="checkbox"> Centrální galerie všech autorů</label>
                    <label class="pdl-checkbox-label"><input id="pdl-compactList" type="checkbox"> Odlehčený výpis (jen názvy a datumy)</label>
                </div>
                <div class="pdl-actions">
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-backup">Export zálohy</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-import">Import zálohy</button>
                    <input id="pdl-import-file" type="file" accept=".json,application/json" hidden>
                </div>
                <div class="pdl-actions">
                    <button class="pdl-btn pdl-btn-primary" id="pdl-btn-start">▶ Spustit</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-btn-pause" disabled>⏸ Pozastavit</button>
                    <button class="pdl-btn pdl-btn-danger" id="pdl-btn-stop" disabled>⏹ Zastavit</button>
                </div>

                <div class="pdl-progress-box">
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                        <span class="pdl-status-text" id="pdl-status">Připraven ke spuštění</span>
                        <span style="font-size:11px; font-weight:700; color:#fff;" id="pdl-percent">0%</span>
                    </div>
                    <div class="pdl-progress-bar-bg">
                        <div class="pdl-progress-bar-fill" id="pdl-progress-bar"></div>
                    </div>
                </div>

                <div class="pdl-stats-grid">
                    <div class="pdl-stat-item">
                        <div class="pdl-stat-val" id="pdl-stat-new">0</div>
                        <div class="pdl-stat-lbl">Nové posty</div>
                    </div>
                    <div class="pdl-stat-item">
                        <div class="pdl-stat-val" id="pdl-stat-skip">0</div>
                        <div class="pdl-stat-lbl">Přeskočeno</div>
                    </div>
                    <div class="pdl-stat-item">
                        <div class="pdl-stat-val" id="pdl-stat-files">0</div>
                        <div class="pdl-stat-lbl">Souborů</div>
                    </div>
                </div>

                <div id="pdl-metrics" style="font-size:11px;color:#b9c1cd;line-height:1.55"></div>
                <div class="pdl-actions">
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-audit">Kontrola a oprava archivu</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-gallery-now">Uložit galerii nyní</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-log-open">Celý log</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-log-copy">Kopírovat log</button>
                </div>
                <div class="pdl-logs" id="pdl-logs">
                    <div class="pdl-log-line pdl-log-info">[Systém] Skript připraven (v2.4.0). Klikněte na Spustit.</div>
                </div>
            </div>
        `;

        document.body.appendChild(hudEl);
        bindHUDEvents();
    }

    function bindHUDEvents() {
        const toggleBtn = document.getElementById('pdl-btn-toggle');
        const header = document.getElementById('pdl-header-toggle');
        const startBtn = document.getElementById('pdl-btn-start');
        const pauseBtn = document.getElementById('pdl-btn-pause');
        const stopBtn = document.getElementById('pdl-btn-stop');
        const resetHistBtn = document.getElementById('pdl-btn-reset-hist');

        function toggleMinimize() {
            const minimized = hudEl.classList.toggle('minimized');
            toggleBtn.textContent = minimized ? '▴' : '▾';
            toggleBtn.title = minimized ? 'Rozbalit panel' : 'Sbalit panel';
            toggleBtn.setAttribute('aria-expanded', String(!minimized));
        }

        header.addEventListener('click', (e) => {
            if (e.target.closest('.pdl-btn-icon')) return;
            toggleMinimize();
        });
        toggleBtn.addEventListener('click', toggleMinimize);
        resetHistBtn.addEventListener('click', clearDownloadedHistory);

        ['dlImages', 'dlAttachments', 'dlLinkedPages', 'dlPostsHtml', 'generateGallery', 'preferLargeVariants'].forEach(key => {
            const elId = key === 'dlImages' ? 'pdl-opt-img' :
                         key === 'dlAttachments' ? 'pdl-opt-att' :
                         key === 'dlLinkedPages' ? 'pdl-opt-links' :
                         key === 'dlPostsHtml' ? 'pdl-opt-post' :
                         key === 'preferLargeVariants' ? 'pdl-opt-prefer-large' : 'pdl-opt-gallery';
            const chk = document.getElementById(elId);
            if (chk) {
                chk.addEventListener('change', () => {
                    settings[key] = chk.checked;
                    saveSettings();
                });
            }
        });

        document.getElementById('pdl-folder').addEventListener('input', (e) => {
            if(destinationLock||galleryBusy){e.target.value=STATE.baseFolder;return;}
            settings.customFolder = e.target.value.trim();
            saveSettings();
            getCreatorInfo();
        });

        for(const key of ['storageTarget','mode','selectedIds','keyword','tagFilter','dateFrom','dateTo','layout','retries','dlAV','centralGallery','compactList','galleryEvery']) {
            const el=document.getElementById('pdl-'+key);
            if(el.type==='checkbox') el.checked=settings[key]; else el.value=settings[key];
            el.addEventListener('change',()=>{if(key==='storageTarget'&&(STATE.isRunning||galleryBusy||drivePairBusy||destinationLock)){el.value=settings[key];return;}settings[key]=el.type==='checkbox'?el.checked:key==='retries'?Math.min(4,Math.max(0,Number(el.value)||0)):key==='galleryEvery'?Math.min(100,Math.max(1,Number(el.value)||25)):el.value;saveSettings();if(key==='compactList')configureCompact();if(key==='storageTarget')displayRoot();});
        }
        document.getElementById('pdl-drive-pair').onclick=pairGoogleDrive;
        document.getElementById('pdl-drive-test').onclick=testGoogleDrive;
        document.getElementById('pdl-drive-unpair').onclick=()=>{
            if(STATE.isRunning||galleryBusy||drivePairBusy||destinationLock||!confirm('Zrušit uložené párování? Soubory na Disku zůstanou.'))return;
            GM_setValue(DRIVE_PAIR_KEY,null);drivePair=null;driveConnectionStatus='';displayRoot();addLog('Párování Google Disku odebráno z prohlížeče.','info');
        };
        document.getElementById('pdl-drive-open').onclick=()=>{if(validDrivePair(drivePair))window.open('https://drive.google.com/drive/folders/'+drivePair.rootId,'_blank','noopener,noreferrer');};
        document.getElementById('pdl-drive-catalog').onclick=openDriveCatalog;
        document.getElementById('pdl-audit').onclick=requestArchiveAudit;
        displayRoot();
        document.getElementById('pdl-pick-root').onclick=pickArchiveRoot;
        document.getElementById('pdl-clear-root').onclick=async()=>{if(!STATE.isRunning&&!driveEnabled()&&!galleryBusy&&!destinationLock){rootHandle=null;rootNeedsPermission=false;try{await storedHandle(null,true);}catch{}displayRoot();}};
        document.getElementById('pdl-backup').onclick=exportBackup;
        document.getElementById('pdl-import').onclick=()=>{if(!STATE.isRunning&&!destinationLock&&!galleryBusy&&!drivePairBusy)document.getElementById('pdl-import-file').click();};
        document.getElementById('pdl-import-file').onchange=async e=>{try{if(STATE.isRunning||destinationLock||galleryBusy||drivePairBusy)return;const f=e.target.files[0];if(!f)return;importBackup(JSON.parse(await f.text()));addLog('Záloha sloučena. Obnov stránku pro načtení nastavení.','success');}catch(err){addLog('Import: '+err.message,'error');}finally{e.target.value='';}};
        startBtn.disabled=true;
        configureCompact();
        document.getElementById('pdl-gallery-now').onclick=requestGalleryNow;
        document.getElementById('pdl-log-open').onclick=openFullLog;
        document.getElementById('pdl-log-copy').onclick=copyFullLog;
        restoreRoot().finally(()=>{if(!STATE.isRunning)startBtn.disabled=false;});
        startBtn.addEventListener('click', () => {
            if (!STATE.isRunning) {
                if(drivePairBusy||galleryBusy||destinationLock)return;
                startBtn.disabled=true;
                startScraping().catch(err=>{STATE.stats.errors++;addLog(err.message,'error');finishScraping();});
            } else if (STATE.isPaused) {
                resumeScraping();
            }
        });

        pauseBtn.addEventListener('click', () => {
            if (STATE.isRunning && !STATE.isPaused) {
                pauseScraping();
            }
        });

        stopBtn.addEventListener('click', () => {
            if (STATE.isRunning) {
                stopScraping();
            }
        });
    }

    function updateHUDStats() {
        downloadMetrics();
        document.getElementById('pdl-stat-new').textContent = STATE.stats.newPosts;
        document.getElementById('pdl-stat-skip').textContent = STATE.stats.skippedDuplicates + STATE.stats.skippedSmallVariants;
        document.getElementById('pdl-stat-files').textContent =
            STATE.stats.imagesDownloaded + STATE.stats.attachmentsDownloaded + STATE.stats.postsDownloaded;
    }

    function updateHUDStatus(text, percent = null) {
        document.getElementById('pdl-status').textContent = text;
        if (percent !== null) {
            percent = Math.min(100, Math.max(0, Math.round(percent)));
            document.getElementById('pdl-percent').textContent = percent + '%';
            document.getElementById('pdl-progress-bar').style.width = percent + '%';
        }
    }

    const sessionLog=['[Systém] Skript připraven (v2.4.0).'];
    function addLog(msg,type='info'){
        const text='['+new Date().toLocaleTimeString()+'] '+String(msg);
        sessionLog.push(text);
        const box=document.getElementById('pdl-logs');
        if(box){
            const follow=box.scrollHeight-box.scrollTop-box.clientHeight<25;
            const line=document.createElement('div');
            line.className='pdl-log-line pdl-log-'+type;line.textContent=text;
            box.append(line);
            if(box.children.length>400)box.firstElementChild?.remove();
            if(follow)box.scrollTop=box.scrollHeight;
        }
        const modal=document.getElementById('pdl-full-log');
        if(modal&&!modal.hidden){
            const area=modal.querySelector('textarea');const follow=area.scrollHeight-area.scrollTop-area.clientHeight<25;
            const top=area.scrollTop;
            area.value=sessionLog.join('\n');area.scrollTop=follow?area.scrollHeight:top;
        }
    }
    function openFullLog(){
        let modal=document.getElementById('pdl-full-log');
        if(!modal){
            modal=document.createElement('section');modal.id='pdl-full-log';
            const title=document.createElement('strong');title.textContent='Kompletní protokol této relace';
            const area=document.createElement('textarea');area.readOnly=true;
            const controls=document.createElement('div');controls.className='pdl-actions';
            for(const [label,fn] of [['Kopírovat',copyFullLog],['Zavřít',()=>modal.hidden=true]]){
                const b=document.createElement('button');b.type='button';b.className='pdl-btn pdl-btn-secondary';b.textContent=label;b.onclick=fn;controls.append(b);
            }
            modal.append(title,area,controls);document.body.append(modal);
            modal.addEventListener('keydown',e=>{if(e.key==='Escape')modal.hidden=true;});
        }
        modal.hidden=false;
        const area=modal.querySelector('textarea');area.value=sessionLog.join('\n');area.scrollTop=area.scrollHeight;area.focus();
    }
    async function copyFullLog(){
        try{await navigator.clipboard.writeText(sessionLog.join('\n'));addLog('Celý protokol zkopírován.','success');}
        catch{openFullLog();const area=document.querySelector('#pdl-full-log textarea');area.select();try{document.execCommand('copy');}catch{}}
    }

    // =========================================================================
    // 4. POMOCNÉ FUNKCE
    // =========================================================================
    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function sanitizeFileName(name) {
        let n=String(name||'file').replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').replace(/\s+/g,' ').trim().replace(/[. ]+$/g,'').slice(0,150);
        if(!n||n==='.'||n==='..')n='file';
        if(/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(n))n='_'+n;
        return n;
    }

    function transferError(e,fallback='Stahování selhalo'){
        if(!e)return fallback;
        const parts=[];
        if(typeof e.status==='number')parts.push('HTTP '+e.status);
        if(e.statusText)parts.push(String(e.statusText).slice(0,100));
        if(e.error)parts.push(String(e.error).slice(0,100));
        const msg=e.message||e.details?.message;
        if(msg)parts.push(String(msg).replace(/https?:\/\/[^\s]+/g,'[URL]').slice(0,130));
        return (parts.join(' / ')||fallback).replace(/https?:\/\/[^\s]+/g,'[URL]');
    }
    // A denied filename extension is a local download policy, not a network failure.
    const blockedExtensions=new Set();
    let blockedDownloadThisPost=false;
    function downloadExtension(path){
        return String(path).split('/').pop().match(/\.[^.]+$/)?.[0].toLowerCase()||'';
    }
    function blockedDownloadResult(path,mark=false){
        const ext=downloadExtension(path);
        if(!mark&&!blockedExtensions.has(ext))return null;
        blockedDownloadThisPost=true;
        const error='not_whitelisted: '+(ext||'soubor bez přípony')+' není povolen(a) správcem userscriptů';
        if(mark&&!blockedExtensions.has(ext)){
            blockedExtensions.add(ext);
            addLog(error+'. Povol příponu v nastavení stahování (Whitelisted File Extensions) a spusť synchronizaci znovu. Další pokusy o tuto příponu nyní přeskakuji.','error');
        }
        return {ok:false,error,permanent:true,blockedExtension:ext};
    }
    function downloadFileGM(url, subpath) {
        if(driveEnabled())return Promise.resolve({ok:false,error:'Lokální přenos je v režimu Google Disk zakázán.',permanent:true});
        const blocked=blockedDownloadResult(subpath);
        if(blocked)return Promise.resolve(blocked);
        return new Promise(resolve=>{
            let loaded=0,known=false,settled=false;
            const done=(ok,error)=>{if(settled)return;settled=true;run.inflight=0;if(ok&&/^https?:/.test(url)){run.bytes+=loaded;if(!known)run.sizeUnknown=true;}activeRequest=null;resolve(!ok&&/\bnot_whitelisted\b/i.test(error||'')?blockedDownloadResult(subpath,true):{ok,size:known?loaded:null,error});};
            try {
                const opts={url,name:subpath,saveAs:false,conflictAction:'overwrite',timeout:180000,
                    onprogress:e=>{known=true;loaded=e.loaded||0;run.inflight=loaded;downloadMetrics();},
                    onload:e=>done(!(e?.status>=400),e?.status>=400?transferError(e):undefined),
                    onerror:e=>done(false,transferError(e,'GM_download: chyba')),
                    ontimeout:e=>done(false,transferError(e,'GM_download: timeout')),
                    onabort:()=>done(false,'Přerušeno')};
                activeRequest=GM_download(opts);
            }catch(e){done(false,transferError(e));}
        });
    }
    async function downloadTextFileGM(content,subpath,mime='text/html') {
        if(driveEnabled()) {try{return await saveBlobOrGM(new Blob([content],{type:mime}),subpath,null,true);}catch(e){addLog(e.message,'error');return {ok:false,error:e.message};}}
        if(rootHandle) {try{return {ok:true,...await writeDisk(subpath,new Blob([content],{type:mime}))};}catch(e){addLog(e.message,'error');return {ok:false,error:e.message};}}
        const data='data:'+mime+';charset=utf-8,'+encodeURIComponent(content);
        if(data.length<8*1024*1024)return downloadFileGM(data,subpath);
        return saveBlobOrGM(new Blob([content],{type:mime}),subpath,null,true);
    }

    // =========================================================================
    // 5. ZÍSKÁNÍ UNIKÁTNÍCH POSTŮ Z DOMU + SMALL/LARGE VARIANTY
    // =========================================================================
    function isSmallVariant(title) {
        return /[\(\[\{]\s*small\s*[\)\]\}]|\b(?:small)\s*$/i.test(title);
    }

    function isLargeVariant(title) {
        return /[\(\[\{]\s*large\s*[\)\]\}]|\b(?:large)\s*$/i.test(title);
    }

    function getBaseTitle(title) {
        return title
            .replace(/[\(\[\{]\s*(?:small|large)\s*[\)\]\}]/gi, '')
            .replace(/\b(?:small|large)\s*$/gi, '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }

    // Patreon currently uses both /posts/<slug>-ID and /<creator>/posts/<slug>-ID.
    function postURL(raw) {
        try {
            const u=new URL(raw,'https://www.patreon.com');
            if(u.protocol!=='https:'||!['www.patreon.com','patreon.com'].includes(u.hostname)||u.username||u.password||u.port)return null;
            const m=u.pathname.match(/^\/(?:(?:cw|c|m)\/)?(?:[^/]+\/)?posts\/(?:[^/]*-)?(\d+)\/?$/i);
            if(!m)return null;
            u.hostname='www.patreon.com';u.search='';u.hash='';
            return {id:m[1],url:u.href};
        }catch{return null;}
    }
    function extractPostId(raw){return postURL(raw)?.id||null;}
    function isPostDetail(){return !!postURL(location.href||location.origin+location.pathname);}
    function isPostListing(){return !isPostDetail()&&/\/posts\/?$/i.test(location.pathname);}
    function markVariants(posts){
        if(settings.preferLargeVariants){
            const large=new Set(posts.filter(p=>isLargeVariant(p.title)).map(p=>getBaseTitle(p.title)));
            posts.forEach(p=>{p.skipSmall=isSmallVariant(p.title)&&large.has(getBaseTitle(p.title));});
        }else posts.forEach(p=>p.skipSmall=false);
        return posts;
    }
    function collectVisiblePosts(doc=document){
        const unique=new Map();
        const add=(raw,title,date='')=>{
            const parsed=postURL(raw);
            if(!parsed)return;
            const old=unique.get(parsed.id);
            if(!old)unique.set(parsed.id,{...parsed,title:title||'',date:date||''});
            else {if(!old.title&&title)old.title=title;if(!old.date&&date)old.date=date;}
        };
        const cards=Array.from(doc.querySelectorAll('[data-tag="post-card"]'));
        for(const card of cards){
            const title=card.querySelector('[data-tag="post-title"]');
            const titleLink=title?.matches?.('a[href]')?title:title?.querySelector('a[href]');
            const date=card.querySelector('[data-tag="post-published-at"]');
            const dateLink=date?.matches?.('a[href]')?date:date?.querySelector('a[href]');
            const href=titleLink?.getAttribute('href')||dateLink?.getAttribute('href');
            if(href)add(href,title?.textContent.trim(),date?.textContent.trim());
        }
        // Older layouts: use title/date links, then post links only if no primary cards exist.
        if(!unique.size){
            const links=doc.querySelectorAll('a[data-tag="post-title"], [data-tag="post-title"] a[href], a[data-tag="post-published-at"], [data-tag="post-published-at"] a[href]');
            for(const a of links){
                const date=a.getAttribute('data-tag')==='post-published-at'||a.closest?.('[data-tag="post-published-at"]');
                add(a.getAttribute('href')||a.href,date?'':a.textContent.trim(),date?a.textContent.trim():'');
            }
        }
        if(!unique.size)for(const a of doc.querySelectorAll('a[href*="/posts/"]'))add(a.getAttribute('href')||a.href,a.textContent.trim());
        return markVariants([...unique.values()]);
    }
    let compactObserver=null,compactTimer=null,lightFeed=null;
    function applyCompactCards(){
        if(!settings.compactList||!isPostListing()||lightFeed?.active)return;
        for(const card of document.querySelectorAll('[data-tag="post-card"]')){
            const title=card.querySelector('[data-tag="post-title"]'),date=card.querySelector('[data-tag="post-published-at"]');
            if(!title||!date)continue;
            const keep=new Set([card,title,date]);
            for(const item of [title,date])for(let n=item.parentElement;n&&n!==card;n=n.parentElement)keep.add(n);
            for(const n of keep){
                if(n===title||n===date)continue;
                for(const child of n.children)child.classList.toggle('pdl-compact-hidden',!keep.has(child));
            }
            card.classList.add('pdl-compact-card');
        }
    }
    function configureCompact(){
        if(compactObserver){compactObserver.disconnect();compactObserver=null;}
        clearTimeout(compactTimer);
        if(!settings.compactList||!isPostListing()){
            document.documentElement.classList.remove('pdl-compact-on');
            document.querySelectorAll('.pdl-compact-hidden,.pdl-compact-card').forEach(el=>el.classList.remove('pdl-compact-hidden','pdl-compact-card'));
            closeLightIndex();
            return;
        }
        document.documentElement.classList.add('pdl-compact-on');
        applyCompactCards();
        if(typeof MutationObserver!=='undefined'){
            compactObserver=new MutationObserver(records=>{
                if(!records.some(r=>[...r.addedNodes].some(n=>n.nodeType===1&&!n.closest?.('#patreon-dl-hud,#pdl-light-index,#pdl-full-log'))))return;
                clearTimeout(compactTimer);compactTimer=setTimeout(applyCompactCards,150);
            });
            compactObserver.observe(document.body,{childList:true,subtree:true});
        }
    }
    function closeLightIndex(){document.getElementById('pdl-light-index')?.remove();lightFeed=null;}
    function creatorCampaignId(doc=document){
        // Use the creator-world entity, not the signed-in user's separate campaignId.
        for(const script of doc.querySelectorAll('script')){
            const t=(script.textContent||'').replace(/\\+"/g,'"');
            const m=t.match(/"surface"\s*:\s*"creator_world"\s*,\s*"entities"\s*:\s*\{\s*"campaignId"\s*:\s*"?(\d+)"?/);
            if(m)return m[1];
        }
        return null;
    }
    function apiURL(campaignId){
        const u=new URL('/api/posts','https://www.patreon.com');
        u.searchParams.set('filter[campaign_id]',campaignId);
        u.searchParams.set('filter[is_draft]','false');
        u.searchParams.set('fields[post]','title,published_at,url');
        u.searchParams.set('page[count]','25');
        u.searchParams.set('sort','-published_at');
        u.searchParams.set('json-api-version','1.0');
        return u.href;
    }
    function parseIndexPage(payload,requested,campaignId){
        if(!Array.isArray(payload?.data))throw new Error('Neplatná odpověď indexu');
        const posts=[];
        for(const item of payload.data){
            const a=item?.attributes;
            if(item?.type!=='post'||!/^\d+$/.test(String(item.id))||typeof a?.title!=='string')continue;
            const parsed=postURL(a.url)||postURL('https://www.patreon.com/posts/'+item.id);
            if(parsed.id!==String(item.id))continue;
            const campaign=item.relationships?.campaign?.data?.id;
            if(campaign&&String(campaign)!==String(campaignId))throw new Error('Index patří jinému autorovi');
            posts.push({...parsed,title:a.title,date:typeof a.published_at==='string'?a.published_at.slice(0,10):''});
        }
        if(payload.data.length&&!posts.length)throw new Error('Index neobsahuje nadpisy příspěvků');
        let next=payload.links?.next;
        if(next&&typeof next==='object')next=next.href;
        if(!next){
            const cursor=payload.meta?.pagination?.cursors?.next??payload.meta?.pagination?.next_cursor;
            if(cursor){const u=new URL(requested);u.searchParams.set('page[cursor]',String(cursor));next=u.href;}
        }
        if(next){
            const u=new URL(next,requested);
            if(u.origin!=='https://www.patreon.com'||u.pathname!=='/api/posts')throw new Error('Neplatný odkaz na další stránku indexu');
            const existing=u.searchParams.get('filter[campaign_id]');
            if(existing&&existing!==String(campaignId))throw new Error('Další stránka patří jinému autorovi');
            u.searchParams.set('filter[campaign_id]',String(campaignId));
            u.searchParams.set('fields[post]','title,published_at,url');
            next=u.href;
        }
        return {posts,next:next||null};
    }
    async function fetchIndexPage(url,campaignId){
        const res=await fetch(url,{credentials:'include',headers:{Accept:'application/json'},signal:AbortSignal.timeout(20000)});
        if(!res.ok)throw new Error('HTTP '+res.status);
        return parseIndexPage(await res.json(),url,campaignId);
    }
    function renderLightIndex(posts){
        let section=document.getElementById('pdl-light-index');
        if(!section){
            section=document.createElement('section');section.id='pdl-light-index';
            const header=document.createElement('h2');header.textContent='Odlehčený výpis příspěvků';
            const info=document.createElement('p');info.id='pdl-light-count';
            const list=document.createElement('div');list.id='pdl-light-rows';
            section.append(header,info,list);document.body.append(section);
        }
        const list=section.querySelector('#pdl-light-rows');
        const fragment=document.createDocumentFragment();
        for(const p of posts){
            if(lightFeed.rendered.has(p.id))continue;
            const row=document.createElement('div');row.className='pdl-light-row';
            const a=document.createElement('a');a.href=p.url;a.textContent=p.title||('Příspěvek '+p.id);a.target='_blank';a.rel='noopener';
            const d=document.createElement('time');d.textContent=p.date||'—';
            row.append(a,d);fragment.append(row);lightFeed.rendered.add(p.id);
        }
        list.append(fragment);
        section.querySelector('#pdl-light-count').textContent=lightFeed.posts.size+' nalezených · pouze nadpisy a datumy; detail se načítá při archivaci.';
    }
    async function openLightFeed(){
        if(!settings.compactList||!isPostListing()||location.search)return false;
        const id=creatorCampaignId();
        if(!id){addLog('Odlehčený index: ID autora nenalezeno, použiji kompaktní zobrazení Patreonu.','warn');return false;}
        try{
            const visible=collectVisiblePosts(),url=apiURL(id);
            const first=await fetchIndexPage(url,id);
            if(STATE.shouldStop)return false;
            if(!first.posts.length||(visible.length&&!first.posts.some(p=>visible.some(v=>v.id===p.id))))throw new Error('Index neodpovídá otevřenému výpisu');
            if(!first.next&&visible.length>first.posts.length)throw new Error('Index neobsahuje všechny načtené položky');
            lightFeed={active:true,campaignId:id,posts:new Map(),next:first.next,seen:new Set([url]),rendered:new Set(),emptyPages:0};
            for(const p of [...first.posts,...visible])if(!lightFeed.posts.has(p.id))lightFeed.posts.set(p.id,p);
            renderLightIndex([...lightFeed.posts.values()]);
            addLog('Odlehčený index aktivní: další stránky bez obrázků a komentářů.','success');
            return true;
        }catch(e){addLog('Odlehčený index se nepodařilo načíst ('+e.message+'). Použiji běžné načítání se skrytými těžkými bloky.','warn');return false;}
    }
    async function nextLightPage(){
        if(!lightFeed?.active)return false;
        if(!lightFeed.next)return false;
        const url=lightFeed.next;
        if(lightFeed.seen.has(url)){addLog('Opakovaný kurzor indexu – přecházím na běžný výpis.','warn');closeLightIndex();configureCompact();return await triggerLoadMore();}
        try{
            const page=await fetchIndexPage(url,lightFeed.campaignId);
            if(STATE.shouldStop)return false;
            lightFeed.seen.add(url);lightFeed.next=page.next;
            const fresh=page.posts.filter(p=>!lightFeed.posts.has(p.id));
            page.posts.forEach(p=>lightFeed.posts.set(p.id,p));renderLightIndex(fresh);
            lightFeed.emptyPages=fresh.length?0:lightFeed.emptyPages+1;
            if(lightFeed.emptyPages>=12&&page.next)throw new Error('Dvanáct stránek bez nových ID');
            if(!fresh.length && page.next){addLog('Index: stránka obsahuje již známé příspěvky; pokračuji v historii.','info');}
            return !!fresh.length||!!page.next;
        }catch(e){
            addLog('Index přerušen ('+e.message+'), pokračuji běžným výpisem.','warn');
            closeLightIndex();configureCompact();return await triggerLoadMore();
        }
    }
    function getUniquePostsFromPage(){
        if(isPostDetail()){
            const p=postURL(location.href||location.origin+location.pathname);
            return [{...p,title:document.querySelector('[data-tag="post-title"]')?.textContent.trim()||document.title,date:''}];
        }
        if(lightFeed?.active)return markVariants([...lightFeed.posts.values()]);
        return collectVisiblePosts();
    }

    // =========================================================================
    // 6. HLAVNÍ CYKLUS STAHOVÁNÍ
    // =========================================================================
    let lastGalleryAt=0,lastGalleryFinished=-1,galleryRequested=false,galleryBusy=false;
    async function saveGalleryCheckpoint(force=false){
        if(galleryBusy||!activeScope||!STATE.galleryCatalog.length)return;
        if(!force&&!galleryRequested&&!settings.generateGallery)return;
        const now=Date.now(),interval=Math.min(100,Math.max(1,Number(settings.galleryEvery)||25));
        if(!force&&!galleryRequested&&lastGalleryAt&&run.finished-lastGalleryFinished<interval&&now-lastGalleryAt<300000)return;
        galleryBusy=true;galleryRequested=false;
        try{
            if(!await generateAndSaveGallery()){addLog('Uložení galerie přerušeno; katalog v prohlížeči zůstává.','warn');return;}
            lastGalleryAt=Date.now();lastGalleryFinished=run.finished;
            addLog('Galerie uložena: '+STATE.galleryCatalog.length+' příspěvků ('+STATE.baseFolder+'/gallery.html).','success');
        }catch(e){STATE.stats.errors++;lastGalleryAt=Date.now();lastGalleryFinished=run.finished;addLog('Galerie: '+e.message,'error');}
        finally{galleryBusy=false;}
    }
    async function requestGalleryNow(){
        if(STATE.isRunning){galleryRequested=true;addLog('Uložení galerie naplánováno po aktuálním příspěvku.','info');return;}
        if(galleryBusy||drivePairBusy||destinationLock)return;
        destinationLock=true;
        try{
            getCreatorInfo();
            if(!validPath(STATE.baseFolder))throw new Error('Neplatná cílová složka');
            if(driveEnabled())await assertDriveReady();
            else if(rootNeedsPermission)throw new Error('Nejdřív obnov oprávnění k vybranému adresáři.');
            activeScope=scopeFor(STATE.creatorName,STATE.baseFolder);
            if(!driveEnabled())migrateCatalog(activeScope,GM_getValue('patreon_catalog_'+STATE.creatorName+'_'+STATE.baseFolder,[]));
            if(driveEnabled()||rootHandle){await readScopeCatalog(activeScope);await auditScope(activeScope);}
            STATE.galleryCatalog=Object.values(activeScope.posts).map(p=>p.record).filter(Boolean);
            if(!STATE.galleryCatalog.length){addLog('Zatím není co uložit do galerie.','warn');return;}
            await saveGalleryCheckpoint(true);
        }catch(e){addLog('Galerie: '+e.message,'error');}
        finally{destinationLock=false;}
    }

    async function startScraping() {
        if(STATE.isRunning)return;
        if(galleryBusy||drivePairBusy||destinationLock)throw new Error('Počkej na dokončení ukládání galerie nebo párování.');
        activeScope=null;activePost=null;
        destinationLock=true;
        try{
        getCreatorInfo();
        if(!validPath(STATE.baseFolder))throw new Error('Zadej relativní složku bez .. a bez písmene disku.');
        if(settings.dateFrom&&settings.dateTo&&settings.dateFrom>settings.dateTo)throw new Error('Datum od musí být před datem do.');
        if(driveEnabled())await assertDriveReady();
        else{
            if(rootNeedsPermission)throw new Error('Znovu vyber dřívější kořenový adresář, nebo výslovně zvol Downloads.');
            if(rootHandle && await rootHandle.queryPermission({mode:'readwrite'})!=='granted') throw new Error('Znovu vyber kořenový adresář.');
        }
        STATE.isRunning=true;STATE.isPaused=false;STATE.shouldStop=false;
        document.getElementById('pdl-btn-stop').disabled=false;
        }finally{destinationLock=false;}
        blockedExtensions.clear();blockedDownloadThisPost=false;
        STATE.initialDownloadedIds=loadDownloadedHistory();STATE.processedInCurrentSession.clear();
        Object.keys(STATE.stats).forEach(k=>STATE.stats[k]=0);
        Object.keys(run).forEach(k=>run[k]=k==='sizeUnknown'?false:0);run.started=Date.now();
        lastGalleryAt=0;lastGalleryFinished=-1;galleryRequested=false;
        activeScope=scopeFor(STATE.creatorName,STATE.baseFolder);
        if(!driveEnabled())migrateCatalog(activeScope,GM_getValue('patreon_catalog_'+STATE.creatorName+'_'+STATE.baseFolder,[]));
        if(driveEnabled()||rootHandle){try{await readScopeCatalog(activeScope);await auditScope(activeScope);}catch(e){activeScope=null;if(STATE.shouldStop){await finishScraping();return;}throw e;}}
        STATE.galleryCatalog=Object.values(activeScope.posts).map(p=>p.record).filter(Boolean);
        const queue=new Map();
        const single=isPostDetail();
        if(settings.mode==='current'&&!single) {addLog('Otevři konkrétní příspěvek.','warn');await finishScraping();return;}
        if(settings.mode==='selected'){
            for(const t of settings.selectedIds.split(/[\s,;]+/).filter(Boolean)){
                const id=/^\d+$/.test(t)?t:extractPostId(t);
                if(id)queue.set(id,{id,url:postURL(t)?.url||'https://www.patreon.com/posts/'+id,title:''});
            }
            if(!queue.size){addLog('Zadej alespoň jedno platné ID příspěvku.','warn');await finishScraping();return;}
        }else{
            for(const p of activeScope.pending||[]) if(!single&&extractPostId(p.url)===String(p.id))queue.set(p.id,p);
        }
        document.getElementById('pdl-btn-start').disabled=true;
        document.getElementById('pdl-btn-pause').disabled=false;
        document.getElementById('pdl-btn-stop').disabled=false;
        document.querySelectorAll('#patreon-dl-hud input,#patreon-dl-hud select,#patreon-dl-hud textarea,#pdl-pick-root,#pdl-clear-root,#pdl-drive-pair,#pdl-drive-unpair,#pdl-import,#pdl-backup,#pdl-btn-reset-hist').forEach(el=>el.disabled=true);
        const syncTimer=setInterval(downloadMetrics,1000);
        try{
            let more=true;
            if(settings.mode!=='selected'&&!single&&settings.compactList){
                // Leave a previously completed feed visible, but start a clean pagination session.
                closeLightIndex();configureCompact();
                updateHUDStatus('Načítám odlehčený seznam…');
                await openLightFeed();
            }
            while(more&&!STATE.shouldStop){
                if(settings.mode!=='selected')for(const p of getUniquePostsFromPage())queue.set(p.id,p);
                markVariants([...queue.values()]);
                run.known=queue.size;updateHUDStats();
                addLog('Nalezeno '+run.known+' unikátních příspěvků; zpracováno '+run.finished+'.','info');
                // queue saved before transfer, and each individual file is checkpointed.
                activeScope.pending=[...new Map([...(activeScope.pending||[]),...[...queue.values()].filter(p=>!STATE.processedInCurrentSession.has(p.id))].map(p=>[p.id,p])).values()];
                persistArchive();
                for(const post of queue.values()){
                    if(!await canContinue())break;
                    if(STATE.processedInCurrentSession.has(post.id))continue;
                    STATE.processedInCurrentSession.add(post.id);
                    const entry=activeScope.posts[post.id];
                    if(post.skipSmall){STATE.stats.skippedSmallVariants++;activeScope.pending=activeScope.pending.filter(p=>p.id!==post.id);}
                    else if(settings.mode==='new'&&(entry?.complete||(!entry?.files||!Object.keys(entry.files).length)&&STATE.initialDownloadedIds.has(post.id)&&!driveEnabled()&&!rootHandle)){
                        STATE.stats.skippedDuplicates++;activeScope.pending=activeScope.pending.filter(p=>p.id!==post.id);
                    }else{
                        STATE.stats.newPosts++;
                        try{
                            blockedDownloadThisPost=false;
                            let result=await processPost(post.url,post.id);
                            if(result===false&&!blockedDownloadThisPost&&!STATE.shouldStop&&settings.mode!=='all'&&settings.retries>0){addLog('Obnovuji detail příspěvku a zkouším zbývající soubory.','warn');run.retries++;await sleep(1500);result=await processPost(post.url,post.id);}
                            if(result===true||result==='filtered'){
                                if(result===true)saveToDownloadedHistory(post.id);
                                activeScope.pending=activeScope.pending.filter(p=>p.id!==post.id);
                            }else addLog('Nedokončený příspěvek zůstává ve frontě.','warn');
                        }catch(e){STATE.stats.errors++;addLog('Post '+post.id+': '+e.message,'error');}
                        await sleep(Math.max(0,settings.delayBetweenPosts)*1000);
                    }
                    persistArchive();run.finished++;
                    if(!STATE.shouldStop)await saveGalleryCheckpoint();
                    updateHUDStats();updateHUDStatus('Zpracováno '+run.finished+' / '+run.known,run.known?100*run.finished/run.known:0);
                }
                if(single||settings.mode==='selected'||STATE.shouldStop)break;
                updateHUDStatus('Načítám další příspěvky…');
                more=await triggerLoadMore();
            }
        if(!run.known&&!STATE.shouldStop){
                STATE.stats.errors++;
                addLog('Nenalezen žádný příspěvek. Otevři výpis autora (/posts) nebo detail příspěvku. Pokud se karty ještě načítají, spusť znovu.','error');
            }
        }finally{clearInterval(syncTimer);await finishScraping();}
    }

    function pauseScraping() {
        STATE.isPaused = true;
        document.getElementById('pdl-btn-start').disabled = false;
        document.getElementById('pdl-btn-pause').disabled = true;
        updateHUDStatus('Stahování pozastaveno');
        addLog('Stahování pozastaveno uživatelem.', 'warn');
    }

    function resumeScraping() {
        STATE.isPaused = false;
        document.getElementById('pdl-btn-start').disabled = true;
        document.getElementById('pdl-btn-pause').disabled = false;
        updateHUDStatus('Pokračuji ve stahování...');
        addLog('Stahování obnoveno.', 'info');
    }

    function stopScraping() {
        STATE.shouldStop = true;
        STATE.isPaused = false;
        try {activeRequest?.abort?.();} catch {}
        updateHUDStatus('Zastavuji proces...');
        addLog('Zastavování stahování...', 'warn');
    }

    async function finishScraping() {
        try {
            if(activeScope){persistArchive();if(!STATE.shouldStop&&(settings.generateGallery||galleryRequested)&&STATE.galleryCatalog.length&&lastGalleryFinished!==run.finished)await saveGalleryCheckpoint(true);}
        }catch(e){STATE.stats.errors++;addLog('Galerie: '+e.message,'error');}
        finally{
            STATE.isRunning=false;
            document.querySelectorAll('#patreon-dl-hud input,#patreon-dl-hud select,#patreon-dl-hud textarea,#pdl-pick-root,#pdl-clear-root,#pdl-drive-pair,#pdl-drive-unpair,#pdl-import,#pdl-backup,#pdl-btn-reset-hist').forEach(el=>el.disabled=false);
            document.getElementById('pdl-btn-start').disabled=false;
            document.getElementById('pdl-btn-pause').disabled=true;
            document.getElementById('pdl-btn-stop').disabled=true;
            updateHUDStatus(STATE.shouldStop?'Zastaveno – fronta uložena':!run.known?'Nenalezen žádný příspěvek':(activeScope?.pending?.length||STATE.stats.errors)?'Dokončeno – chyby pokusů: '+STATE.stats.errors+', zbývá: '+(activeScope?.pending?.length||0):'Hotovo!',STATE.shouldStop?null:100);
            addLog('Zpracováno '+run.finished+'; převzato '+run.reused+'; změněno '+run.updated+'; chyby '+STATE.stats.errors,STATE.stats.errors?'warn':'success');
        }
    }

    // =========================================================================
    // 7. SPOLEHLIVÉ NAČÍTÁNÍ DALŠÍCH STRÁNEK (LOAD MORE & INFINITE SCROLL)
    // =========================================================================
    async function triggerLoadMore() {
        if(lightFeed?.active)return nextLightPage();
        const startIds = new Set(collectVisiblePosts().map(p=>p.id));

        const clickables = Array.from(document.querySelectorAll('button, a, div[role="button"], span[role="button"], [data-tag*="load-more"]'));
        const loadMoreBtn = clickables.find(el => {
            const txt = (el.textContent || '').trim().toLowerCase();
            const aria = (el.getAttribute('aria-label') || '').toLowerCase();
            const tag = (el.getAttribute('data-tag') || '').toLowerCase();

            const isLoadMore = txt === 'load more' || txt.includes('load more') || txt.includes('načíst další') ||
                               aria.includes('load more') || aria.includes('loading more') ||
                               tag.includes('load-more');
            const isComment = /comment|reply|replies/.test(txt+' '+aria+' '+tag) || !!el.closest('[data-tag=content-card-comment-thread-container]');
            return isLoadMore && !isComment;
        });

        if (loadMoreBtn && loadMoreBtn.offsetParent !== null) {
            addLog('Nalezeno tlačítko "Load more" – klikám...', 'info');
            loadMoreBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
            await sleep(400);
            loadMoreBtn.click();
        }

        const spinner = document.querySelector('svg[aria-label*="loading more"], [aria-label*="loading posts"], .CmFNoG_root');
        if (spinner && spinner.offsetParent !== null) {
            spinner.scrollIntoView({ behavior: 'smooth', block: 'end' });
        } else {
            window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
        }

        if (document.scrollingElement) {
            document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight;
        }
        document.body.scrollTop = document.body.scrollHeight;
        window.dispatchEvent(new Event('scroll'));
        window.dispatchEvent(new Event('wheel'));

        for (let t = 1; t <= 20; t++) {
            if(STATE.shouldStop)return false;
            await sleep(500);
            const current=collectVisiblePosts();
            const added=current.filter(p=>!startIds.has(p.id)&&!STATE.processedInCurrentSession.has(p.id)).length;
            if (added>0) {
                addLog(`Načteno dalších ${added} postů (aktuálně na stránce: ${current.length}).`, 'success');
                return true;
            }
            if (t % 4 === 0) {
                window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
                window.dispatchEvent(new Event('scroll'));
            }
        }

        return false;
    }

    // =========================================================================
    // 8. EXTRAKCE KOMENTÁŘŮ (JSON DATA + REST API + DOM)
    // =========================================================================
    async function extractPostComments(postId, htmlText, doc) {
        const comments = [];
        const seenBodies = new Set();

        if (htmlText) {
            const usersMap = {};
            const userRegex = /\{\\"id\\":\\"(\d+)\\",\\"type\\":\\"user\\",\\"attributes\\":\{([^}]+?)\}/g;
            let uMatch;
            while ((uMatch = userRegex.exec(htmlText)) !== null) {
                const uid = uMatch[1];
                const attrs = uMatch[2];
                const nameMatch = attrs.match(/\\"full_name\\":\\"([^"\\]+)\\"/);
                const imgMatch = attrs.match(/\\"image_url\\":\\"([^"\\]+)\\"/);
                const name = nameMatch ? nameMatch[1] : 'Uživatel';
                const img = imgMatch ? imgMatch[1].replace(/\\\//g, '/') : '';
                usersMap[uid] = { name, avatar: img };
            }

            const commentRegex = /\{\\"id\\":\\"(\d+)\\",\\"type\\":\\"comment\\",\\"attributes\\":\{([^}]+?)\}(?:,\\"relationships\\":\{([^}]+?)\})?/g;
            let cMatch;
            while ((cMatch = commentRegex.exec(htmlText)) !== null) {
                const attrs = cMatch[2];
                const rels = cMatch[3] || '';

                const bodyMatch = attrs.match(/\\"body\\":\\"([^"\\]+)\\"/);
                if (!bodyMatch) continue;

                let body = bodyMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"');
                try {
                    body = decodeURIComponent(JSON.parse(`"${bodyMatch[1]}"`));
                } catch (e) {}

                if (!body || seenBodies.has(body)) continue;
                seenBodies.add(body);

                const uidMatch = rels.match(/\\"commenter\\":\{.*?\\"id\\":\\"(\d+)\\"/);
                const uid = uidMatch ? uidMatch[1] : null;

                const author = (uid && usersMap[uid]) ? usersMap[uid].name : 'Uživatel';
                const avatar = (uid && usersMap[uid]) ? usersMap[uid].avatar : '';

                comments.push({ author, body, avatar });
            }
        }

        if (doc) {
            const commentRows = doc.querySelectorAll('[data-tag="comment-row"]');
            commentRows.forEach(row => {
                const author = row.querySelector('[data-tag="commenter-name"] span, [data-tag="commenter-name"], button')?.textContent?.trim() || 'Uživatel';
                const bodyEl = row.querySelector('[data-tag="comment-body"] p, [data-tag="comment-body"]');
                const body = bodyEl ? bodyEl.textContent.trim() : '';
                const avatar = row.querySelector('[data-tag="comment-avatar-wrapper"] img, img')?.src || '';
                if (body && !seenBodies.has(body)) {
                    seenBodies.add(body);
                    comments.push({ author, body, avatar });
                }
            });
        }

        if (comments.length === 0 && postId) {
            try {
                const apiUrl = `https://www.patreon.com/api/posts/${postId}/comments?include=commenter&page%5Bcount%5D=50`;
                const apiRes = await fetch(apiUrl, { credentials: 'include' });
                if (apiRes.ok) {
                    const apiData = await apiRes.json();
                    const includedUsers = {};
                    if (apiData.included && Array.isArray(apiData.included)) {
                        apiData.included.forEach(inc => {
                            if (inc.type === 'user') {
                                includedUsers[inc.id] = {
                                    name: inc.attributes?.full_name || 'Uživatel',
                                    avatar: inc.attributes?.image_url || ''
                                };
                            }
                        });
                    }
                    if (apiData.data && Array.isArray(apiData.data)) {
                        apiData.data.forEach(item => {
                            if (item.type === 'comment' && item.attributes?.body) {
                                const body = item.attributes.body;
                                if (!seenBodies.has(body)) {
                                    seenBodies.add(body);
                                    const commenterId = item.relationships?.commenter?.data?.id;
                                    const user = commenterId ? includedUsers[commenterId] : null;
                                    comments.push({
                                        author: user ? user.name : 'Uživatel',
                                        body: body,
                                        avatar: user ? user.avatar : ''
                                    });
                                }
                            }
                        });
                    }
                }
            } catch (err) {
                console.warn('API dotaz na komentáře selhal:', err);
            }
        }

        return comments;
    }

    // =========================================================================
    // 9. ZPRACOVÁNÍ JEDNOTLIVÉHO POSTU
    // =========================================================================
        const IMAGE_EXT = /\.(jpg|jpeg|png|webp|gif|avif|bmp|tiff?)$/i;
    const FILE_EXT = /\.(pdf|rtf|txt|docx?|xlsx?|pptx?|odt|ods|epub|zip|rar|7z|tar|gz|mp[34]|mov|mkv|m4[av]|aac|ogv|wav|flac|ogg|webm|psd|clip|kra|blend|stl|obj|glb|gltf|jpg|jpeg|png|webp|gif|avif|bmp|tiff?|csv|json|xml|svg)$/i;

    function httpUrl(raw, base) {
        try {
            const u = new URL(raw, base);
            if (!raw || !/^https?:$/.test(u.protocol) || u.username || u.password) return null;
            u.hash = '';
            return u;
        } catch { return null; }
    }

    function urlName(url) {
        try { return decodeURIComponent(new URL(url).pathname.split('/').pop() || 'stranka'); }
        catch { return 'soubor'; }
    }

    function localPath(path) {
        return path.split('/').map(encodeURIComponent).join('/');
    }

    // Patreon používá pro každé médium stejný identifikátor nezávisle na velikosti.
    function mediaInfo(url, postId) {
        if (!url || !/(^|\.)patreonusercontent\.com$/i.test(url.hostname)) return null;
        const m = url.pathname.match(/\/patreon-media\/p\/post\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/);
        if (!m || m[1] !== String(postId)) return null;
        let variant = {};
        try { variant = JSON.parse(atob(decodeURIComponent(m[3]).replace(/-/g, '+').replace(/_/g, '/'))); } catch {}
        const full = variant.q === 100 || variant.p === 1;
        const score = full ? (variant.q === 100 ? 10000000 : variant.a ? 9000000 : 8000000)
            : Math.max(Number(variant.w) || 0, Number(variant.h) || 0) * (variant.w && variant.h ? 1 : 2);
        return { key: m[2], score, full, file: m[4] };
    }

    function isContactLink(url,name=''){
        if(!url)return true;
        return /\/cdn-cgi\/l\/email-protection(?:\/|$)/i.test(url.pathname)
            || /^(?:\[email protected\]|\[email protection\])$/i.test(String(name).trim());
    }
    function collectPostMedia(doc, html, base, postId, contentEl) {
        const imageGroups = new Map(), attachments = new Map();
        const rawMedia = new Map(), attachmentVariants = new Map();
        const addImage = (raw, fromDOM = false) => {
            const u = httpUrl(raw, base);
            if (!u) return;
            const media = mediaInfo(u, postId);
            if (/patreon-media\/p\/post\//.test(u.pathname) && !media) return;
            if (!media && !fromDOM) return;
            const ext = (u.pathname.match(IMAGE_EXT) || [])[1];
            if (!ext && !fromDOM) return;
            const key = media ? media.key : u.href;
            if (!imageGroups.has(key)) imageGroups.set(key, { ext: ext?.toLowerCase() || 'jpg', candidates: new Map() });
            imageGroups.get(key).candidates.set(u.href, media?.score || 0);
        };
        const normalize = html.replace(/\\+u0026/gi, '&').replace(/\\+\//g, '/')
            .replace(/&amp;/gi, '&').replace(/\\+"/g, '"');
        // Skenujeme všechny podepsané varianty, nikoli jedinou konstantu tokenu.
        for (const m of normalize.matchAll(/https?:\/\/[^\s"'<>\\]+/g)) {
            const u = httpUrl(m[0], base);
            const media = u && mediaInfo(u, postId);
            if (media && IMAGE_EXT.test(u.pathname)) addImage(u.href);
            else if(media){if(!attachmentVariants.has(media.key))attachmentVariants.set(media.key,new Set());attachmentVariants.get(media.key).add(u.href);}
        }
        for (const m of normalize.matchAll(/"download_url"\s*:\s*"([^"]+)"\s*,\s*"file_name"\s*:\s*"([^"]+)"/g)) {
            const u = httpUrl(m[1], base);
            const media = u && mediaInfo(u, postId);
            if (media && !IMAGE_EXT.test(u.pathname)) rawMedia.set(m[2], u.href);
        }
        for (const img of doc.querySelectorAll('img[data-tag="gallery-image"], .patreon-post-content img, [data-tag="post-content"] img')) {
            for (const attr of ['src', 'data-src', 'data-original']) {
                const raw = img.getAttribute(attr);
                if (raw && (/^https?:\/\//i.test(raw) || raw.startsWith('//') || raw.startsWith('/'))) addImage(raw, true);
            }
            for (const raw of (img.getAttribute('srcset') || '').split(/,\s*/)) {
                const value = raw.trim().split(/\s+/)[0];
                if (/^(https?:\/\/|\/)/i.test(value)) addImage(value, true);
            }
        }
        const addAttachment = (raw, name, kind, fallback) => {
            const u = httpUrl(raw, base);
            if (!u || u.href === httpUrl(base, base)?.href || isContactLink(u,name)) return;
            if (attachments.has(u.href)) return;
            // Do not fetch local network targets or account/action URLs from post links.
            if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[)/i.test(u.hostname)
                || /\/(logout|signout|unsubscribe|delete)(\/|$)/i.test(u.pathname)) return;
            const info=mediaInfo(httpUrl(fallback||u.href,base),postId);
            const candidates=info?[...(attachmentVariants.get(info.key)||[])].filter(v=>mediaInfo(new URL(v),postId)?.full):[];
            attachments.set(u.href, { url: u.href, name: sanitizeFileName(name || urlName(u.href)), kind, fallback, candidates });
        };
        for (const a of doc.querySelectorAll('a[data-tag="post-attachment-link"], [data-tag="post-attachments"] a[href], a[href*="/file?h="]')) {
            const name = a.querySelector('p')?.textContent.trim() || a.textContent.trim();
            addAttachment(a.getAttribute('href'), name, 'file', rawMedia.get(name));
        }
        for (const [name, url] of rawMedia) {
            if (![...attachments.values()].some(a => a.name === name)) addAttachment(url, name, 'file');
        }
        for(const el of doc.querySelectorAll('video[src],audio[src],video source[src],audio source[src]')){
            const raw=el.getAttribute('src');const u=httpUrl(raw,base);
            if(u&&/\.(mp[34]|mov|m4[av]|webm|wav|flac|ogg|ogv|aac|mkv)$/i.test(u.pathname))addAttachment(u.href,urlName(u.href),'file');
        }
        for (const a of contentEl?.querySelectorAll('a[href]') || []) {
            const raw = a.getAttribute('href');
            if (!raw || raw.startsWith('#')) continue;
            const u = httpUrl(raw, base);
            if (!u) continue;
            const media = mediaInfo(u, postId);
            if (media && imageGroups.has(media.key)) continue;
            const direct = a.hasAttribute('download') || FILE_EXT.test(u.pathname)
                || (/(^|\.)patreon\.com$/i.test(u.hostname) && u.pathname === '/file');
            const name = a.getAttribute('download') || (direct && FILE_EXT.test(u.pathname) ? urlName(u.href) : a.textContent.trim()) || urlName(u.href);
            addAttachment(u.href, name, direct ? 'file' : 'page');
        }
        return { images: [...imageGroups.entries()].map(([key,g]) => ({
            key,
            ext: g.ext, urls: [...g.candidates].sort((a,b) => b[1]-a[1]).map(x => x[0])
        })), attachments: [...attachments.values()] };
    }

    async function canContinue() {
        while (STATE.isPaused && !STATE.shouldStop) await sleep(250);
        return !STATE.shouldStop;
    }

    async function downloadCandidates(urls, path) {
        for (const url of urls.filter(Boolean)) {
            if (!await canContinue()) break;
            const result = await downloadFileGM(url, path);
            if (result.ok) {
                if (url !== urls[0]) addLog("Použita záložní varianta souboru.", "warn");
                return { ok: true, url };
            }
        }
        return { ok: false };
    }

    function requestLinked(url) {
        return new Promise((resolve,reject)=>{
            const clean=()=>{run.inflight=0;activeRequest=null;};
            const bad=message=>{clean();reject(new Error(message));};
            activeRequest=GM_xmlhttpRequest({method:'GET',url,anonymous:new URL(url).origin!==location.origin,responseType:'blob',timeout:180000,
                onprogress:e=>{run.inflight=e.loaded||0;downloadMetrics();},
                onload:r=>{clean();if(r.status>=200&&r.status<300&&r.response)resolve(r);else {const err=new Error('HTTP '+r.status);err.status=r.status;reject(err);}},
                onerror:e=>bad(transferError(e,'Síťová chyba')),ontimeout:e=>bad(transferError(e,'Timeout')),onabort:()=>bad('Přerušeno')});
        });
    }

    function headerFilename(headers) {
        const cd = headers.match(/^content-disposition:\s*(.+)$/im)?.[1] || '';
        const utf = cd.match(/filename\*\s*=\s*UTF-8''([^;]+)/i)?.[1];
        if (utf) { try { return decodeURIComponent(utf.trim()); } catch {} }
        return cd.match(/filename\s*=\s*"([^"]+)"/i)?.[1] || cd.match(/filename\s*=\s*([^;]+)/i)?.[1]?.trim() || '';
    }

    // Archiv odkazu je statická čitelná HTML kopie, bez spouštění cizích skriptů.
    function cleanMarkup(root, base, preserveImages = false) {
        root.querySelectorAll('script,iframe,frame,frameset,object,embed,form,input,button,link,meta,base,style,svg,math,noscript,template,video,audio,source').forEach(e => e.remove());
        root.querySelectorAll('*').forEach(e => {
            for (const a of [...e.attributes]) {
                if (!['href','src','alt','title','width','height','colspan','rowspan'].includes(a.name.toLowerCase())) e.removeAttribute(a.name);
            }
            for (const name of ['href','src']) {
                if (!e.hasAttribute(name)) continue;
                const u = httpUrl(e.getAttribute(name), base);
                if (!u || (name === 'src' && (!preserveImages || e.tagName !== 'IMG'))) e.removeAttribute(name);
                else e.setAttribute(name,u.href);
            }
        });
        if (!preserveImages) root.querySelectorAll('img').forEach(e => e.remove());
        return root.innerHTML;
    }

    async function saveAttachment(att, datePrefix, postId, usedNames) {
        const key='att:'+stableUrl(att.url,postId);
        const prior=priorFile(key,[stableUrl(att.url,postId)],'attachments');
        const reused=await reuseFile(key,prior,settings.mode==='all');
        if(reused?.record){usedNames.add(reused.path.split('/').pop().toLowerCase());return {...reused.record,url:att.url,relativePath:reused.path,reused:true};}
        let name = att.name.slice(0, 130) || 'soubor';
        let blob = null, pageHtml = null;
        if (att.kind === 'page') {
            let res;
            for(let attempt=0;attempt<=settings.retries;attempt++){
                if(!await canContinue())return null;
                try{res=await requestLinked(att.url);break;}catch(e){if(attempt===settings.retries)throw e;run.retries++;await sleep(1000*2**attempt);}
            }
            const headers = res.responseHeaders || '';
            const mime = (headers.match(/^content-type:\s*([^;\r\n]+)/im)?.[1] || res.response.type || '').toLowerCase().trim();
            const fileName = headerFilename(headers);
            if (/^(text\/html|application\/xhtml\+xml)$/.test(mime) && !/attachment/i.test(headers.match(/^content-disposition:.*$/im)?.[0] || '')) {
                if (!settings.dlLinkedPages) return { skipped: true };
                const linked = new DOMParser().parseFromString(await res.response.text(),'text/html');
                const title = linked.title || name;
                const body = cleanMarkup(linked.body, res.finalUrl || att.url);
                name = sanitizeFileName(title).slice(0,120) + '.html';
                pageHtml = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><title>' +
                    escapeHtml(title) + '</title><p>Zdroj: <a href="' + escapeHtml(att.url) + '">' + escapeHtml(att.url) + '</a></p>' + body;
            } else {
                if (/^(audio|video)\//.test(mime) ? !settings.dlAV : !settings.dlAttachments) return { skipped: true };
                blob = res.response;
                const extMap = {'application/pdf':'.pdf','application/zip':'.zip','application/rtf':'.rtf','text/plain':'.txt','image/jpeg':'.jpg','image/png':'.png','image/webp':'.webp','video/mp4':'.mp4','video/webm':'.webm','audio/mpeg':'.mp3','audio/mp4':'.m4a','audio/ogg':'.ogg','audio/wav':'.wav','audio/flac':'.flac'};
                name = sanitizeFileName(fileName || urlName(res.finalUrl || att.url));
                if (!/\.[a-z0-9]{1,8}$/i.test(name)) name += extMap[mime] || '.bin';
            }
        }
        name = sanitizeFileName(name);
        let fileName = `${datePrefix}_${postId}_att_${name}`;
        let index = 2;
        while (usedNames.has(fileName.toLowerCase()) || Object.entries(activePost.files).some(([k,f])=>k!==key&&f.path.split('/').pop().toLowerCase()===fileName.toLowerCase())) {
            fileName = `${datePrefix}_${postId}_att_${index++}_${name}`;
        }
        usedNames.add(fileName.toLowerCase());
        const relativePath = choosePath('attachments',fileName,postId,datePrefix,prior?.path);
        fileName=relativePath.split('/').pop();
        const path = STATE.baseFolder + '/' + relativePath;
        let result;
        if(pageHtml!==null)result=await downloadTextFileGM(pageHtml,path);
        else if(blob){await verifyAttachmentBlob(blob,name);result=await saveBlobOrGM(blob,path,att.url);}
        else result=await transferAttachment(att,path);
        if(!result.ok)throw new Error(result.error||'Uložení přílohy selhalo');
        const record={name,fileName,relativePath,url:att.url};
        logFile(key,relativePath,record,result);
        return record;
    }

    function localizeContent(content, base, postRecord) {
        if (!content) return '';
        const clone = content.cloneNode(true);
        cleanMarkup(clone, base, true);
        const links = new Map(postRecord.attachments.map(a => [a.url, relativeBetween(postRecord.htmlPostPath,a.relativePath)]));
        for (const a of clone.querySelectorAll('a[href]')) {
            const u = httpUrl(a.getAttribute('href'), base);
            if (u && links.has(u.href)) a.setAttribute('href', links.get(u.href));
        }
        // Stažené obrázky jsou již zobrazeny pod textem, nezobrazujeme je dvakrát.
        if (settings.dlImages && postRecord.images.length) clone.querySelectorAll('img').forEach(e => e.remove());
        return clone.innerHTML;
    }


    async function processPost(postUrl, postId) {
        addLog(`Načítám detail postu: ${postUrl}`, 'info');

        let response;
        for(let attempt=0;attempt<=settings.retries;attempt++){
            if(!await canContinue())return false;
            try{response=await fetch(postUrl,{credentials:'include',signal:AbortSignal.timeout(60000)});if(!response.ok)throw new Error('HTTP '+response.status);break;}
            catch(e){if(attempt===settings.retries||STATE.shouldStop)throw e;run.retries++;await sleep(1000*2**attempt);}
        }
        const htmlText = await response.text();

        const parser = new DOMParser();
        const doc = parser.parseFromString(htmlText, 'text/html');

        // 1. Titulek
        let title = 'Post_' + postId;
        const titleEl = doc.querySelector('[data-tag="post-title"]') || doc.querySelector('h1');
        if (titleEl && titleEl.textContent.trim()) {
            title = titleEl.textContent.trim();
        } else {
            const docTitle = doc.querySelector('title');
            if (docTitle) {
                title = docTitle.textContent.replace(/\|.*$/, '').trim();
            }
        }
        const cleanTitle = sanitizeFileName(title);

        // 2. Datum publikace
        let isoDate = '';
        const metaDate = doc.querySelector('meta[property="article:published_time"]')?.content;
        if (metaDate) {
            const m = metaDate.match(/^(\d{4}-\d{2}-\d{2})/);
            if (m) isoDate = m[1];
        }

        if (!isoDate) {
            const jsonIso = htmlText.replace(/\\+"/g,'"').match(/"published_at"\s*:\s*"(\d{4}-\d{2}-\d{2})/);
            if (jsonIso) isoDate = jsonIso[1];
        }

        let humanDate = '';
        const dateEl = doc.querySelector('.lMmGsG_creatorInfo span#track-click, [class*="creatorInfo"] span#track-click, .lMmGsG_timestampRow span#track-click, span#track-click, [data-tag="post-published-at"]');
        if (dateEl && dateEl.textContent.trim()) {
            humanDate = dateEl.textContent.trim();
        }

        const displayDate = humanDate ? (isoDate ? `${humanDate} (${isoDate})` : humanDate) : (isoDate || 'Neznámé datum');
        const datePrefix = isoDate || (humanDate ? sanitizeFileName(humanDate.replace(/[\s,]+/g, '_')) : 'Date');

        // 3. Tagy – DEDUPLIKOVÁNO
        const rawTags = Array.from(doc.querySelectorAll('[data-tag="post-tag"] p, [data-tag="post-tag"], [data-tag="post-collection"]'))
            .map(el => el.textContent.trim())
            .filter(t => t.length > 0 && t !== '•');

        const seenTags = new Set();
        const tags = [];
        rawTags.forEach(t => {
            const clean = t.replace(/^#/, '').trim();
            const key = clean.toLowerCase();
            if (clean && !seenTags.has(key)) {
                seenTags.add(key);
                tags.push(clean);
            }
        });

        if(!matchFilters(title,tags,isoDate)){addLog('Přeskočeno filtrem: '+title,'info');return 'filtered';}
        const contentEl=doc.querySelector('.patreon-post-content, [data-tag="post-content"], .Bg7dxW_postContent');
        const {images:fullImages,attachments}=collectPostMedia(doc,htmlText,postUrl,postId,contentEl);
        if(doc.querySelector('[data-tag="post-unlock-button"], [data-tag="post-locked"], [data-tag="locked-post-content"]'))throw new Error('Příspěvek není zpřístupněn.');
        if(!doc.querySelector('[data-tag="post-title"]')&&!contentEl)throw new Error('Detail příspěvku není dostupný nebo vyžaduje přihlášení.');
        const comments=await extractPostComments(postId,htmlText,doc);
        const cleaned=contentEl?cleanMarkup(contentEl.cloneNode(true),postUrl,true):'';
        const fp=await fingerprint([title,isoDate,tags,cleaned.replace(/https?:\/\/[^"' ]+/g,u=>stableUrl(u,postId)),fullImages.map(i=>i.key),attachments.map(a=>[stableUrl(a.url,postId),a.name]),comments.map(c=>[c.author,c.body])]);
        activePost=activeScope.posts[postId] ||= {files:{},complete:false};
        const old=activePost.record;
        const changed=!!activePost.fingerprint&&activePost.fingerprint!==fp;
        if(settings.mode==='updated'&&activePost.complete&&activePost.fingerprint===fp){STATE.stats.skippedDuplicates++;return 'filtered';}
        if(changed)run.updated++;
        activePost.complete=false;checkpoint();
        const postHtmlFileName=`${datePrefix}_${postId}.html`;
        const htmlPath=choosePath('posts',postHtmlFileName,postId,datePrefix,old?.htmlPostPath);
        const postRecord={id:postId,url:postUrl,title,date:displayDate,dateIso:isoDate,tags,contentHtml:'',commentsCount:comments.length,commentsText:comments.map(c=>c.author+': '+c.body).join('\n'),images:settings.dlImages?[]:(old?.images||[]),attachments:(settings.dlAttachments||settings.dlLinkedPages||settings.dlAV)?[]:(old?.attachments||[]),htmlPostPath:htmlPath};
        addLog(`Post "${cleanTitle}": ${fullImages.length} obrázků, ${attachments.length} příloh${changed?' – změněný':''}.`,'info');

        let complete = true;
        const fail = name => {
            complete = false;
            STATE.stats.errors++;
            addLog(`Nepodařilo se stáhnout: ${name}`, 'error');
        };
        // --- STAHOVÁNÍ OBRÁZKŮ ---
        if (settings.dlImages) {
            let imgIndex = 0;
            for (const img of fullImages) {
                if (!await canContinue()) return false;
                imgIndex++;
                const imgFileName = `${datePrefix}_${postId}_img${String(imgIndex).padStart(2, '0')}.${img.ext}`;
                const key='img:'+img.key;
                const prior=priorFile(key,img.urls.map(u=>stableUrl(u,postId)),'images');
                const cached=await reuseFile(key,prior,settings.mode==='all'||(prior?.record?.origUrl&&httpUrl(prior.record.origUrl,postUrl)&&mediaInfo(httpUrl(prior.record.origUrl,postUrl),postId)?.full===false));
                if(cached){postRecord.images.push({...cached.record,fileName:cached.path.split('/').pop(),relativePath:cached.path,origUrl:img.urls[0]});continue;}
                let relativePath=choosePath('images',imgFileName,postId,datePrefix,prior?.path);
                if(!prior&&(Object.values(activePost.files).some(f=>f.path===relativePath)||(old?.images||[]).some(f=>f.relativePath===relativePath))) relativePath=choosePath('images',imgFileName.replace(/\.[^.]+$/,m=>'_'+String(img.key).replace(/[^a-z0-9]/gi,'').slice(0,12)+m),postId,datePrefix);
                updateHUDStatus(`Stahuji obrázek ${imgIndex}/${fullImages.length} postu...`);
                const result=await archiveTransfer(img.urls,STATE.baseFolder+'/'+relativePath,'image');
                if(!result.ok){fail(imgFileName);continue;}
                const record={fileName:relativePath.split('/').pop(),relativePath,origUrl:result.url};
                postRecord.images.push(record);logFile(key,relativePath,record,result);
                STATE.stats.imagesDownloaded++;updateHUDStats();
                await sleep(200);
            }
        }

        // --- STAHOVÁNÍ PŘÍLOH A ODKAZŮ ---
        const usedNames = new Set();
        for (const att of attachments) {
            const av=/\.(mp[34]|mov|m4[av]|webm|wav|flac|ogg|ogv|aac|mkv)$/i.test(att.name)||/\.(mp[34]|mov|m4[av]|webm|wav|flac|ogg|ogv|aac|mkv)$/i.test(new URL(att.url).pathname);
            if(av?!settings.dlAV:att.kind==='page'?(!settings.dlLinkedPages&&!settings.dlAttachments&&!settings.dlAV):!settings.dlAttachments)continue;
            if (!await canContinue()) return false;
            updateHUDStatus(`Stahuji přílohu / odkaz: ${att.name}...`);
            try {
                const saved = await saveAttachment(att, datePrefix, postId, usedNames);
                if (saved?.skipped) continue;
                if (!saved) { fail(att.name); continue; }
                postRecord.attachments.push(saved);
                if (settings.dlImages && /\.(jpg|jpeg|png|webp|gif|avif|bmp)$/i.test(saved.fileName)) {
                    postRecord.images.push({ fileName: saved.fileName, relativePath: saved.relativePath, origUrl: saved.url });
                }
                if(!saved.reused) STATE.stats.attachmentsDownloaded++;
                updateHUDStats();
            } catch (err) {
                fail(att.name + ' (' + err.message + ')');
            }
            await sleep(200);
        }
        for(const record of old?.attachments||[]) if(!postRecord.attachments.some(a=>a.url===record.url)&&validPath(record.relativePath)) postRecord.attachments.push(record);
        for(const record of old?.images||[]) if(!postRecord.images.some(a=>a.relativePath===record.relativePath)&&validPath(record.relativePath)) postRecord.images.push(record);
        postRecord.contentHtml = localizeContent(contentEl, postUrl, postRecord);

        if(settings.dlPostsHtml){
            const key='html';
            const prior=activePost.files[key] || (old?.htmlPostPath?Object.values(activePost.files).find(f=>f.path===old.htmlPostPath)||{path:old.htmlPostPath,legacy:true}:null);
            const htmlSig=await fingerprint([driveEnabled()?'cloud-html-2.4':'local-html',fp,postRecord.images.map(x=>x.relativePath),postRecord.attachments.map(x=>x.relativePath),driveEnabled()?Object.values(activePost.files).filter(f=>f.done&&f.path!==htmlPath).map(f=>[f.path,f.driveId]).sort():null]);
            const cached=await reuseFile(key,prior,((driveEnabled()||settings.mode!=='missing')&&prior?.signature!==htmlSig)||(changed&&settings.mode!=='missing')||!activePost.fingerprint||settings.mode==='all'||prior?.path!==htmlPath||(!old?.htmlPostPath)||((old?.images||[]).length!==postRecord.images.length)||((old?.attachments||[]).length!==postRecord.attachments.length));
            if(!cached){
                const result=await downloadTextFileGM(buildOfflinePostHtml(postRecord,comments),STATE.baseFolder+'/'+htmlPath);
                if(!result.ok){fail(postHtmlFileName);postRecord.htmlPostPath=old?.htmlPostPath||'';}
                else {logFile(key,htmlPath,null,result);activePost.files[key].signature=htmlSig;checkpoint();STATE.stats.postsDownloaded++;}
            }
        }else postRecord.htmlPostPath=old?.htmlPostPath||'';
        activePost.record=postRecord;
        activePost.complete=complete&&!STATE.shouldStop&&!Object.values(activePost.files).some(f=>f.done===false);
        if(activePost.complete&&(settings.mode!=='missing'||!changed))activePost.fingerprint=fp;
        checkpoint();
        STATE.galleryCatalog=Object.values(activeScope.posts).map(p=>p.record).filter(Boolean);
        if(!driveEnabled())GM_setValue('patreon_catalog_'+STATE.creatorName+'_'+STATE.baseFolder,STATE.galleryCatalog);
        addLog(`Post "${cleanTitle}" ${complete ? 'dokončen' : 'nedokončen'} (${comments.length} komentářů).`, complete ? 'success' : 'warn');
        return activePost.complete;
    }

    // =========================================================================
    // 10. GENERÁTOR SAMOSTATNÉHO OFFLINE POSTU (HTML S KOMENTÁŘI)
    // =========================================================================
    function buildOfflinePostHtml(post, comments) {
        if(driveEnabled()){
            const files=Object.values(activePost?.files||{});
            const template=document.createElement('template');template.innerHTML=String(post.contentHtml||'');const parsed=template.content;
            for(const e of parsed.querySelectorAll('script,style,iframe,object,embed,img,video,audio'))e.remove();
            for(const e of parsed.querySelectorAll('p,div,li,br,h1,h2,h3,blockquote'))e.append(document.createTextNode('\n'));
            const seen=new Set(), links=[];
            for(const f of [...post.images,...post.attachments]){
                if(seen.has(f.relativePath))continue;seen.add(f.relativePath);
                const item=files.find(x=>x.done&&x.path===f.relativePath&&validDriveId(x.driveId));
                const label=escapeHtml(f.name||f.fileName||f.relativePath);
                links.push(item?'<li><a target="_blank" rel="noopener noreferrer" href="https://drive.google.com/file/d/'+item.driveId+'/view">'+label+'</a></li>':'<li>'+label+' – chybí / neověřeno</li>');
            }
            return `<!doctype html><html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escapeHtml(post.title)}</title><style>body{max-width:820px;margin:2rem auto;padding:0 1rem;font:16px system-ui;background:#101217;color:#edf1f7}a{color:#77b7ff;overflow-wrap:anywhere}p{white-space:pre-wrap;overflow-wrap:anywhere}li{margin:.5rem 0}</style><h1>${escapeHtml(post.title)}</h1><p>${escapeHtml(post.date)}</p><p>${escapeHtml(parsed.textContent.trim())}</p><p>Pro zobrazení obrázků a interaktivní galerie otevři Online katalog v downloaderu. Tento HTML soubor případně stáhni a otevři v běžném prohlížeči.</p><h2>Soubory na Google Disku</h2><ul>${links.join('')}</ul><h2>Komentáře (${comments.length})</h2>${comments.map(c=>'<p><strong>'+escapeHtml(c.author)+'</strong>\n'+escapeHtml(c.body)+'</p>').join('')}</html>`;
        }
        return `<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src file: 'self'; media-src file: 'self'">
    <title>${escapeHtml(post.title)} | Patreon Offline</title>
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <style>
        :root {
            --bg-color: #0e0e11;
            --surface-color: #18191f;
            --surface-border: #282933;
            --text-main: #f3f4f6;
            --text-muted: #9ca3af;
            --accent-color: #ff424d;
            --accent-hover: #e0323c;
        }
        * { box-sizing: border-box; }
        body {
            background-color: var(--bg-color);
            color: var(--text-main);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
            margin: 0;
            padding: 24px 16px;
            display: flex;
            justify-content: center;
        }
        .container {
            max-width: 820px;
            width: 100%;
            display: flex;
            flex-direction: column;
            gap: 20px;
        }
        .nav-back {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            color: var(--text-muted);
            text-decoration: none;
            font-size: 14px;
            font-weight: 600;
            margin-bottom: 8px;
        }
        .nav-back:hover { color: #fff; }
        .post-card {
            background: var(--surface-color);
            border: 1px solid var(--surface-border);
            border-radius: 16px;
            padding: 24px;
            display: flex;
            flex-direction: column;
            gap: 20px;
        }
        .post-title {
            margin: 0;
            font-size: 26px;
            font-weight: 800;
            line-height: 1.3;
            color: #fff;
        }
        .post-meta {
            display: flex;
            align-items: center;
            gap: 16px;
            font-size: 13px;
            color: var(--text-muted);
            border-bottom: 1px solid var(--surface-border);
            padding-bottom: 16px;
            flex-wrap: wrap;
        }
        .tag-pill {
            background: #252630;
            color: #d1d5db;
            padding: 4px 12px;
            border-radius: 20px;
            font-size: 12px;
            text-decoration: none;
            border: 1px solid #363845;
            transition: all 0.2s;
        }
        .tag-pill:hover {
            background: var(--accent-color);
            color: #fff;
            border-color: var(--accent-color);
        }
        .post-content {
            font-size: 16px;
            line-height: 1.6;
            color: #e5e7eb;
        }
        .post-gallery {
            display: flex;
            flex-direction: column;
            gap: 16px;
        }
        .post-gallery img {
            width: 100%;
            border-radius: 12px;
            border: 1px solid var(--surface-border);
            background: #000;
        }
        .attachments-box {
            background: #14151a;
            border: 1px solid var(--surface-border);
            border-radius: 12px;
            padding: 16px;
            display: flex;
            flex-direction: column;
            gap: 10px;
        }
        .attachments-title {
            font-size: 13px;
            font-weight: 700;
            color: var(--text-muted);
            text-transform: uppercase;
        }
        .att-item {
            display: flex;
            align-items: center;
            gap: 10px;
            color: var(--accent-color);
            text-decoration: none;
            font-weight: 600;
            font-size: 14px;
        }
        .att-item:hover { text-decoration: underline; }
        .comments-section {
            display: flex;
            flex-direction: column;
            gap: 16px;
            margin-top: 10px;
        }
        .comments-header {
            font-size: 18px;
            font-weight: 700;
            color: #fff;
            border-bottom: 1px solid var(--surface-border);
            padding-bottom: 10px;
        }
        .comment-item {
            display: flex;
            gap: 12px;
            padding: 12px;
            background: #15161c;
            border-radius: 10px;
            border: 1px solid var(--surface-border);
        }
        .comment-avatar {
            width: 36px;
            height: 36px;
            border-radius: 50%;
            background: #2d2f38;
            flex-shrink: 0;
            object-fit: cover;
        }
        .comment-body-wrapper {
            display: flex;
            flex-direction: column;
            gap: 4px;
        }
        .comment-author {
            font-weight: 700;
            font-size: 13px;
            color: #fff;
        }
        .comment-text {
            font-size: 14px;
            color: #d1d5db;
            line-height: 1.4;
            white-space: pre-wrap;
        }
    </style>
</head>
<body>
    <div class="container">
        <a href="${escapeHtml(relativeBetween(post.htmlPostPath,'gallery.html'))}" class="nav-back">← Zpět do galerie</a>
        <div class="post-card">
            <h1 class="post-title">${escapeHtml(post.title)}</h1>
            <div class="post-meta">
                <span>📅 ${escapeHtml(post.date)}</span>
                <span>💬 ${comments.length} komentářů</span>
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                    ${post.tags.map(t => `<a href="${escapeHtml(relativeBetween(post.htmlPostPath,'gallery.html'))}?tag=${encodeURIComponent(t.toLowerCase())}" class="tag-pill" title="Filtrovat galerii podle #${escapeHtml(t)}">#${escapeHtml(t)}</a>`).join('')}
                </div>
            </div>

            ${post.contentHtml ? `<div class="post-content">${post.contentHtml}</div>` : ''}

            ${post.images.length > 0 ? `
                <div class="post-gallery">
                    ${post.images.map(img => `<img src="${escapeHtml(relativeBetween(post.htmlPostPath,img.relativePath))}" alt="Obrázek" loading="lazy">`).join('')}
                </div>
            ` : ''}

            ${post.attachments.length > 0 ? `
                <div class="attachments-box">
                    <div class="attachments-title">Přílohy ke stažení (${post.attachments.length})</div>
                    ${post.attachments.map(att => `
                        ${/\.(mp4|webm|mov|ogv|m4v)$/i.test(att.fileName)?`<video controls preload="none" style="max-width:100%" src="${escapeHtml(relativeBetween(post.htmlPostPath,att.relativePath))}"></video>`:/\.(mp3|wav|flac|ogg|m4a|aac)$/i.test(att.fileName)?`<audio controls preload="none" src="${escapeHtml(relativeBetween(post.htmlPostPath,att.relativePath))}"></audio>`:''}
                        <a href="${escapeHtml(relativeBetween(post.htmlPostPath,att.relativePath))}" class="att-item" ${att.fileName.endsWith('.html') ? '' : 'download'}>
                            📎 ${escapeHtml(att.name)}
                        </a>
                    `).join('')}
                </div>
            ` : ''}

            <div class="comments-section">
                <div class="comments-header">Komentáře (${comments.length})</div>
                ${comments.length === 0 ? '<div style="color:var(--text-muted); font-size:14px;">Žádné komentáře k tomuto postu.</div>' : ''}
                ${comments.map(c => `
                    <div class="comment-item">
                        <div class="comment-avatar"></div>
                        <div class="comment-body-wrapper">
                            <span class="comment-author">${escapeHtml(c.author)}</span>
                            <span class="comment-text">${escapeHtml(c.body)}</span>
                        </div>
                    </div>
                `).join('')}
            </div>
        </div>
    </div>
</body>
</html>`;
    }

    // =========================================================================
    // 11. GENERÁTOR INTERAKTIVNÍ OFFLINE HTML GALERIE S LIGHTBOXEM
    // =========================================================================
    function galleryRuntime() {
        'use strict';
        const data=JSON.parse(document.getElementById('catalog').textContent);
        const $=id=>document.getElementById(id);
        const all=data.posts;
        let bridge=null, serial=0;
        const pending=new Map(), queued=[];
        const send=(action,path)=>new Promise(resolve=>{
            if(!data.live||!path){resolve({reason:'OFFLINE'});return;}
            const id=++serial,entry={id,action,path};
            const timeout=setTimeout(()=>{pending.delete(id);resolve({reason:'TIMEOUT'});},180000);
            pending.set(id,r=>{clearTimeout(timeout);resolve(r);});
            if(bridge)bridge.postMessage(entry);else queued.push(entry);
        });
        if(data.live&&window.opener){
            const opener=window.opener;
            const init=e=>{
                if(e.source!==opener||e.origin!==location.origin||e.data?.type!=='pdl-gallery-port'||!e.ports[0])return;
                window.removeEventListener('message',init);bridge=e.ports[0];
                bridge.onmessage=ev=>{const r=ev.data,done=pending.get(r?.id);if(done){pending.delete(r.id);done(r);}};
                queued.splice(0).forEach(m=>{if(pending.has(m.id))bridge.postMessage(m);});
                try{window.opener=null;}catch{}
            };
            window.addEventListener('message',init);opener.postMessage({type:'pdl-gallery-ready'},location.origin);
        }
        const cache=new Map();
        async function privateImage(file,thumb){
            const key=(thumb?'thumbnail':'image')+'|'+file.archivePath;
            if(cache.has(key))return cache.get(key);
            const task=send(thumb?'thumbnail':'image',file.archivePath);
            if(thumb)cache.set(key,task);
            if(cache.size>12)cache.delete(cache.keys().next().value);
            const r=await task;if(!r.value)cache.delete(key);return r;
        }
        const observer=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{for(const e of entries)if(e.isIntersecting){observer.unobserve(e.target);e.target._pdlLoad?.();}},{rootMargin:'100px'}):null;
        if(data.online){const note=document.createElement('p');note.textContent=data.diagnostic||'Probíhá ověřování souborů a načítání náhledů z Disku…';document.querySelector('header')?.append(note);}
        const id=p=>p.creator+'|'+p.id+'|'+(p.htmlPostPath||'');
        const make=(tag,text,cls)=>{const e=document.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e;};
        const read=(key,d)=>{try{return JSON.parse(localStorage.getItem('pdl2:'+data.name+':'+key))??d;}catch{return d;}};
        const put=(key,v)=>{try{localStorage.setItem('pdl2:'+data.name+':'+key,JSON.stringify(v));}catch{}};
        let preferences=read('prefs',{}), filtered=[], slides=[], position=0, zoom=1, timer=null, pan={x:0,y:0};
        const favorite=p=>!!preferences[id(p)]?.favorite;
        const hidden=p=>!!preferences[id(p)]?.hidden;
        const rating=p=>Number(preferences[id(p)]?.rating)||0;
        function pref(p,k,v){preferences[id(p)]={...preferences[id(p)],[k]:v};put('prefs',preferences);render();}
        function mediaType(path) {
            if(/\.(mp4|webm|mov|ogv|m4v|mkv)$/i.test(path))return 'video';
            if(/\.(mp3|wav|flac|ogg|m4a|aac)$/i.test(path))return 'audio';
            return /\.(jpg|jpeg|png|webp|gif|avif|bmp|tiff?)$/i.test(path)?'image':'file';
        }
        function files(p){
            const seen=new Set(),out=[];
            for(const f of [...(p.images||[]),...(p.attachments||[])]){
                if(!f.relativePath||seen.has(f.relativePath))continue;
                seen.add(f.relativePath);out.push({...f,type:mediaType(f.relativePath)});
            }
            return out;
        }
        function cloudLink(file){return /^[\w-]{10,}$/.test(file?.driveId||'')?'https://drive.google.com/file/d/'+file.driveId+'/view':'';}
        function mediaSource(node,file,thumb=false){
            const isImage=node.tagName==='IMG';
            const valid=value=>/^data:image\/(jpeg|png|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(value||'');
            if(!data.online){node.src=file.relativePath;return;}
            if(!isImage){node.replaceWith(make('p','Video/audio otevři odkazem Originál na Disku.'));return;}
            if(valid(file.embeddedThumb))node.src=file.embeddedThumb;
            if(!file.driveId){node.alt=file.integrity==='missing'?'Soubor chybí':'Soubor není ověřen';return;}
            if(!data.live){node.alt='Náhled není vložen – otevři živou galerii v downloaderu.';return;}
            const load=async()=>{
                const result=await privateImage(file,thumb);
                if(!node.isConnected)return;
                if(valid(result.value)){node.src=result.value;node.title=thumb?'Náhled':'Originální obrázek';}
                else if(!thumb){const fallback=await privateImage(file,true);if(node.isConnected&&valid(fallback.value)){node.src=fallback.value;node.title='Pouze náhled; originál na Disku ('+result.reason+')';}else node.alt='Obrázek nelze načíst: '+result.reason;}
                else node.alt='Náhled není dostupný: '+result.reason;
            };
            if(thumb&&observer){node._pdlLoad=load;observer.observe(node);}else queueMicrotask(load);
        }
        function link(path,text){const a=make('a',text);a.href=path;a.target='_blank';a.rel='noopener';if(path.startsWith('https://drive.google.com/')){const wrap=make('span');wrap.append(a,document.createTextNode(' '),button('Kopírovat URL',()=>{try{if(navigator.clipboard?.writeText){navigator.clipboard.writeText(path).catch(()=>prompt('Zkopíruj adresu do nové karty:',path));}else prompt('Zkopíruj adresu do nové karty:',path);}catch{prompt('Zkopíruj adresu do nové karty:',path);}}));return wrap;}return a;}
        function button(text,fn){const b=make('button',text);b.type='button';b.onclick=fn;return b;}
        function option(el,value,label){const o=make('option',label);o.value=value;el.append(o);}
        [...new Set(all.map(p=>p.creator))].sort().forEach(x=>option($('creator'),x,x));
        [...new Set(all.flatMap(p=>p.tags||[]))].sort().forEach(x=>option($('tag'),x,x));
        const fromTag=new URLSearchParams(location.search).get('tag');
        if(fromTag){const v=[...$('tag').options].find(o=>o.value.toLowerCase()===fromTag.toLowerCase());if(v)$('tag').value=v.value;}
        $('theme').onclick=()=>{const v=document.body.classList.toggle('light');put('light',v);};
        if(read('light',false))document.body.classList.add('light');
        $('layout').value=read('layout','grid');
        function render(){
            const q=$('search').value.toLowerCase().trim(), creator=$('creator').value, tag=$('tag').value, mode=$('mode').value, sort=$('sort').value;
            filtered=all.filter(p=>{
                const text=[p.title,p.creator,(p.tags||[]).join(' '),(p.contentHtml||'').replace(/<[^>]+>/g,' '),(p.attachments||[]).map(a=>a.name).join(' '),p.commentsText||'',preferences[id(p)]?.tags||''].join(' ').toLowerCase();
                return (!q||text.includes(q))&&(!creator||creator===p.creator)&&(!tag||(p.tags||[]).includes(tag))
                    &&(mode==='hidden'?hidden(p):!hidden(p))&&(mode!=='favorites'||favorite(p));
            });
            filtered.sort((a,b)=>sort==='oldest'?Number(a.id)-Number(b.id):sort==='title'?a.title.localeCompare(b.title):sort==='rating'?rating(b)-rating(a):Number(b.id)-Number(a.id));
            const grid=$('grid');observer?.disconnect();grid.textContent='';grid.className=$('layout').value;
            put('layout',$('layout').value);slides=[];
            let images=0,attachments=0,videos=0;
            for(const p of filtered){
                const fs=files(p);const media=fs.filter(f=>f.type!=='file');
                const first=slides.length;media.forEach(f=>slides.push({p,f}));
                images+=fs.filter(f=>f.type==='image').length;videos+=fs.filter(f=>f.type==='video'||f.type==='audio').length;attachments+=(p.attachments||[]).length;
                const article=make('article',null,'post');
                const thumb=media.find(f=>f.type==='image');
                if(thumb){const img=make('img',null,'thumb');img.alt=p.title;mediaSource(img,thumb,true);img.loading='lazy';img.onclick=()=>open(first+media.indexOf(thumb));article.append(img);}
                else if(media.length){const tile=button('▶ Přehrát média',()=>open(first));tile.className='placeholder';article.append(tile);}
                else{const ph=make('div','Příspěvek bez náhledu','placeholder');article.append(ph);}
                const body=make('div',null,'body');
                body.append(make('h2',p.title),make('div',p.creator+' · '+(p.date||'Neznámé datum'),'muted'));
                body.append(make('p',(p.tags||[]).map(t=>'#'+t).join(' '),'tags'));
                const actions=make('div',null,'actions');
                if(data.online)actions.append(button('Celý příspěvek',()=>{detail.hidden=!detail.hidden;if(!detail.hidden)detail.scrollIntoView({block:'nearest'});}));else if(p.htmlPostPath)actions.append(link(p.htmlPostPath,'Celý příspěvek'));if(cloudLink({driveId:p.htmlDriveId}))actions.append(link(cloudLink({driveId:p.htmlDriveId}),'Příspěvek na Disku'));if(thumb&&cloudLink(thumb))actions.append(link(cloudLink(thumb),'Obrázek na Disku'));
                if(media.length)actions.append(button('Média ('+media.length+')',()=>open(first)));
                actions.append(button(favorite(p)?'★ Oblíbené':'☆ Oblíbit',()=>pref(p,'favorite',!favorite(p))),button(hidden(p)?'Zobrazit':'Skrýt',()=>pref(p,'hidden',!hidden(p))));
                const rate=make('select');rate.setAttribute('aria-label','Hodnocení');option(rate,'0','Bez hodnocení');for(let n=1;n<=5;n++)option(rate,String(n),'★'.repeat(n));rate.value=String(rating(p));rate.onchange=()=>pref(p,'rating',Number(rate.value));actions.append(rate);
                actions.append(button('Vlastní tagy',()=>{const v=prompt('Vlastní tagy',preferences[id(p)]?.tags||'');if(v!==null)pref(p,'tags',v);}));
                body.append(actions);
                const detail=make('section',null,'post-detail');detail.hidden=true;
                if(data.online){
                    const template=document.createElement('template');template.innerHTML=String(p.contentHtml||'');const parsed=template.content;
                    for(const e of parsed.querySelectorAll('script,style,iframe,object,embed,img,video,audio'))e.remove();
                    for(const e of parsed.querySelectorAll('p,div,li,br,h1,h2,h3,blockquote'))e.append(document.createTextNode('\n'));
                    detail.append(make('p',parsed.textContent.trim()||'Bez uloženého textu.'));
                    if(p.commentsText){detail.append(make('h3','Komentáře ('+(p.commentsCount||0)+')'),make('p',p.commentsText));}
                    for(const f of fs){const line=make('div',null,'file');const href=cloudLink(f);if(href)line.append(link(href,f.fileName||f.name||'Soubor'));else line.append(make('span',(f.fileName||f.name||'Soubor')+' – '+(f.integrity==='missing'?'chybí':'neověřeno')));detail.append(line);}
                    body.append(detail);
                }
                const localTags=preferences[id(p)]?.tags;if(localTags)body.append(make('div',localTags,'muted'));
                if(p.attachments?.length){const list=make('details');list.append(make('summary','Přílohy ('+p.attachments.length+')'));for(const a of p.attachments){const line=make('div',null,'file');if(!data.online)line.append(link(a.relativePath,a.name||a.fileName||'Soubor'));else line.append(make('span',(a.name||a.fileName||'Soubor')+(cloudLink(a)?'':' – chybí / neověřeno')));if(cloudLink(a))line.append(document.createTextNode(' · '),link(cloudLink(a),'Google Disk'));list.append(line);}body.append(list);}
                article.append(body);grid.append(article);
            }
            $('stats').textContent=filtered.length+' příspěvků · '+images+' obrázků · '+attachments+' příloh · '+videos+' video/audio';
            $('empty').hidden=!!filtered.length;
        }
        function open(n){
            if(!slides.length)return;
            position=(n+slides.length)%slides.length;zoom=1;pan={x:0,y:0};$('modal').hidden=false;document.body.style.overflow='hidden';show();
        }
        function show(){
            const item=slides[position];if(!item)return;
            const stage=$('stage');stage.textContent='';
            const node=make(data.online&&item.f.type!=='image'?'p':item.f.type==='image'?'img':item.f.type);if(node.tagName==='P')node.textContent='Video/audio otevři odkazem Originál na Disku.';else mediaSource(node,item.f);
            if(item.f.type!=='image'){node.controls=true;node.preload='metadata';}
            node.id='active-media';stage.append(node);$('slideTitle').textContent=item.p.title+' · '+(position+1)+' / '+slides.length;
            const href=cloudLink(item.f)||(!data.online?(item.p.htmlPostPath||item.f.relativePath):'');if(href)$('origin').href=href;else $('origin').removeAttribute('href');$('origin').textContent=cloudLink(item.f)?'Originál na Disku':data.online?'Soubor není dostupný':'Příspěvek';put('last',{id:id(item.p),path:item.f.relativePath});
            transform();
        }
        function transform(){const n=$('active-media');if(n?.tagName==='IMG')n.style.transform='translate('+pan.x+'px,'+pan.y+'px) scale('+zoom+')';}
        function step(by){open(position+by);}
        function close(){clearInterval(timer);timer=null;$('play').textContent='Prezentace';$('stage').textContent='';$('modal').hidden=true;document.body.style.overflow='';}
        $('prev').onclick=()=>step(-1);$('next').onclick=()=>step(1);$('close').onclick=close;
        $('plus').onclick=()=>{zoom=Math.min(8,zoom*1.25);transform();};$('minus').onclick=()=>{zoom=Math.max(.2,zoom/1.25);transform();};
        $('fit').onclick=()=>{zoom=1;pan={x:0,y:0};const n=$('active-media');if(n)n.classList.remove('native');transform();};
        $('native').onclick=()=>{const n=$('active-media');if(n?.tagName==='IMG'){n.classList.toggle('native');zoom=1;pan={x:0,y:0};transform();}};
        $('full').onclick=()=>{if(document.fullscreenElement)document.exitFullscreen?.();else $('modal').requestFullscreen?.();};
        $('play').onclick=()=>{if(timer){clearInterval(timer);timer=null;$('play').textContent='Prezentace';}else{timer=setInterval(()=>step(1),Math.max(1,Number($('interval').value)||5)*1000);$('play').textContent='Zastavit prezentaci';}};
        $('resume').onclick=()=>{const last=read('last',null);const n=slides.findIndex(x=>last&&id(x.p)===last.id&&x.f.relativePath===last.path);if(n>=0)open(n);};
        $('stage').addEventListener('wheel',e=>{if($('active-media')?.tagName==='IMG'){e.preventDefault();zoom=Math.max(.2,Math.min(8,zoom*(e.deltaY<0?1.12:.9)));transform();}},{passive:false});
        let drag=null;
        $('stage').addEventListener('pointerdown',e=>{if($('active-media')?.tagName==='IMG'){e.preventDefault();drag={x:e.clientX-pan.x,y:e.clientY-pan.y};$('stage').setPointerCapture(e.pointerId);}});
        $('stage').addEventListener('pointermove',e=>{if(drag){pan={x:e.clientX-drag.x,y:e.clientY-drag.y};transform();}});
        $('stage').addEventListener('pointerup',()=>drag=null);$('stage').addEventListener('pointercancel',()=>drag=null);
        document.addEventListener('keydown',e=>{if($('modal').hidden)return;if(e.key==='Escape')close();if(e.key==='ArrowLeft')step(-1);if(e.key==='ArrowRight')step(1);});
        for(const k of ['search','creator','tag','mode','sort','layout'])$(k).addEventListener(k==='search'?'input':'change',render);
        render();
    }

    function buildGallery(name,posts,online=false,diagnostic='',live=false) {
        const payload=JSON.stringify({name,posts,online,diagnostic,live}).replace(/</g,'\\u003c');
        return `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' file: data:; media-src 'self' file:"><title>${escapeHtml(name)} | Patreon archiv</title>
<style>
*{box-sizing:border-box}body{--bg:#101217;--panel:#1b2029;--text:#edf1f7;--muted:#a4aebc;--border:#364050;--accent:#77b7ff;margin:0;background:var(--bg);color:var(--text);font:15px system-ui,sans-serif}body.light{--bg:#eef2f6;--panel:white;--text:#17212d;--muted:#576475;--border:#cbd5e1;--accent:#075ea9}header{position:sticky;top:0;z-index:2;background:var(--panel);padding:18px 4vw;border-bottom:1px solid var(--border)}h1{font-size:24px;margin:0 0 8px}h2{font-size:17px;margin:0 0 5px;line-height:1.35}.filters,.actions,.tools{display:flex;gap:8px;align-items:center;flex-wrap:wrap}input,select,button,a{font:inherit}input,select,button{padding:9px 11px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px}button{cursor:pointer}button:hover{border-color:var(--accent)}a{color:var(--accent);text-decoration:none;overflow-wrap:anywhere}a:hover{text-decoration:underline}#search{flex:1;min-width:190px}.muted,#stats{color:var(--muted);font-size:13px}.grid,.mosaic,.list,.timeline{padding:20px 4vw;display:grid;gap:16px;grid-template-columns:repeat(auto-fill,minmax(255px,1fr))}.mosaic{display:block;columns:260px;column-gap:16px}.mosaic article{break-inside:avoid;margin-bottom:16px}.mosaic .thumb{height:auto;max-height:420px;object-fit:contain}.list,.timeline{grid-template-columns:1fr}.list article{display:flex}.list .thumb,.list .placeholder{width:160px;height:120px;flex-shrink:0}.timeline article{border-left:4px solid var(--accent)}.post{min-width:0;background:var(--panel);border:1px solid var(--border);border-radius:12px;overflow:hidden}.body{padding:15px;min-width:0;flex:1}.thumb{width:100%;height:220px;object-fit:contain;background:#090b10;cursor:zoom-in;display:block}.placeholder{height:120px;width:100%;display:grid;place-items:center;color:var(--muted)}.tags{color:var(--accent);font-size:12px;overflow-wrap:anywhere}.actions button,.actions select{padding:5px 8px;font-size:12px}.file{margin:8px 0}.post-detail{white-space:pre-wrap;overflow-wrap:anywhere;border-top:1px solid var(--border);margin-top:12px}.post details{margin-top:12px;font-size:13px}.post summary{cursor:pointer}#empty{text-align:center;padding:40px}#modal[hidden],#empty[hidden]{display:none}#modal{position:fixed;inset:0;background:#08090dee;z-index:9;display:flex;flex-direction:column;color:white}.tools{padding:10px;background:#1a202b}#stage{flex:1;min-height:0;overflow:hidden;display:flex;align-items:center;justify-content:center;touch-action:none}#stage img{max-width:95%;max-height:96%;object-fit:contain;cursor:grab}#stage img.native{max-width:none;max-height:none}#stage video{max-width:95%;max-height:96%}#stage audio{width:min(90%,650px)}#slideTitle{flex:1;min-width:130px}#interval{width:65px}@media(max-width:600px){header{position:relative}.grid{grid-template-columns:1fr}.list .thumb{width:90px}.tools button{padding:5px}}
</style></head><body><header><h1>${escapeHtml(name)}</h1><p id="stats"></p><div class="filters"><input id="search" placeholder="Hledat název, tag, text, komentář, přílohu…"><select id="creator" aria-label="Autor"><option value="">Všichni autoři</option></select><select id="tag" aria-label="Tag"><option value="">Všechny tagy</option></select><select id="mode" aria-label="Filtr"><option value="">Vše</option><option value="favorites">Oblíbené</option><option value="hidden">Skryté</option></select><select id="sort" aria-label="Řazení"><option value="newest">Nejnovější</option><option value="oldest">Nejstarší</option><option value="title">Název</option><option value="rating">Hodnocení</option></select><select id="layout" aria-label="Zobrazení"><option value="grid">Mřížka</option><option value="list">Seznam</option><option value="mosaic">Mozaika</option><option value="timeline">Časová osa</option></select><button id="theme">Světlý / tmavý</button><button id="resume">Pokračovat v prohlížení</button></div></header>
<main id="grid" class="grid"></main><p id="empty" hidden>Žádné odpovídající příspěvky.</p><div id="modal" hidden><div class="tools"><strong id="slideTitle"></strong><button id="prev">◀</button><button id="next">▶</button><button id="minus">−</button><button id="plus">+</button><button id="fit">Přizpůsobit</button><button id="native">100 %</button><button id="full">Celá obrazovka</button><label>Interval <input id="interval" type="number" min="1" value="5"></label><button id="play">Prezentace</button><a id="origin" target="_blank" rel="noopener">Příspěvek</a><button id="close">Zavřít ×</button></div><div id="stage"></div></div>
<script id="catalog" type="application/json">${payload}</script><script>(${galleryRuntime.toString()})();</script></body></html>`;
    }
    function buildDriveCatalog(){
        const rows=[];
        for(const scope of Object.values(archive.scopes).filter(s=>s.target===archiveTarget())){
            for(const post of Object.values(scope.posts)){
                const p=post.record;if(!p)continue;
                const files=Object.values(post.files||{}).filter(f=>f.done&&validDriveId(f.driveId)&&validPath(f.path));
                const links=files.map(f=>'<li><a target="_blank" rel="noopener noreferrer" href="https://drive.google.com/file/d/'+f.driveId+'/view">'+escapeHtml(f.path.split('/').pop())+'</a></li>').join('');
                rows.push({date:p.dateIso||'',html:'<details><summary>'+escapeHtml(scope.creator)+' · '+escapeHtml(p.date)+' · '+escapeHtml(p.title)+(post.complete?'':' (nedokončeno)')+'</summary><ul>'+links+'</ul></details>'});
            }
        }
        rows.sort((a,b)=>b.date.localeCompare(a.date));
        return `<!doctype html><html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Patreon – Google Disk</title><style>body{background:#12151b;color:#e8eef8;font:16px system-ui;max-width:980px;margin:2rem auto;padding:0 1rem}a{color:#8acbff;overflow-wrap:anywhere}details{background:#202631;padding:1rem;margin:.5rem 0;border-radius:.5rem}summary{cursor:pointer}li{margin:.5rem 0}</style><h1>Patreon – online katalog</h1><p>${rows.length} příspěvků z historie tohoto prohlížeče. Odkazy vyžadují přístup k souborům na Google Disku.</p>${rows.map(r=>r.html).join('')}</html>`;
    }
    async function openDriveCatalog(){
        if(!driveEnabled()||!validDrivePair(drivePair)||STATE.isRunning||galleryBusy||drivePairBusy||destinationLock){addLog('Online galerii otevři po ukončení stahování a kontroly.','warn');return;}
        const tab=window.open('about:blank','_blank');
        if(!tab){addLog('Povol vyskakovací okna pro online galerii.','warn');return;}
        destinationLock=true;
        const pair=drivePair;
        let postListener=null,port=null,watch=null;
        const clean=()=>{if(postListener)window.removeEventListener('message',postListener);if(port)port.close();clearInterval(watch);};
        try{
            tab.document.title='Patreon – načítání archivu';tab.document.body.textContent='Ověřuji katalog a aktuální soubory na Disku…';
            await assertDriveReady();
            getCreatorInfo();
            const own=scopeFor(STATE.creatorName,STATE.baseFolder);
            await readScopeCatalog(own);
            const scopes=Object.values(archive.scopes).filter(s=>s.target===archiveTarget()&&validPath(s.folder));
            const reports=[];
            for(const scope of scopes){if(tab.closed)return;const r=await auditScope(scope);if(r)reports.push(r.summary);}
            const posts=scopes.flatMap(s=>Object.values(s.posts).filter(p=>p.record).map(p=>galleryRecord(p.record,s,true)));
            const allowed=new Map();
            for(const p of posts)for(const f of [...p.images,...p.attachments])if(validDriveId(f.driveId)&&f.archivePath&&/\.(jpe?g|png|gif|webp|bmp|avif)$/i.test(f.archivePath))allowed.set(f.archivePath,f.driveId);
            if(tab.closed)return;
            const channel=new MessageChannel();port=channel.port1;
            // Do not hand over the pairing token. Only read verified image paths from this snapshot.
            let chain=Promise.resolve();
            port.onmessage=e=>{
                const m=e.data;if(!m||typeof m.id!=='number'||!['thumbnail','image'].includes(m.action)||!allowed.has(m.path))return;
                chain=chain.then(async()=>{
                    if(tab.closed||drivePair!==pair||!driveEnabled())throw new Error('Připojení se změnilo. Otevři galerii znovu.');
                    const result=await driveCall(m.action,{path:m.path},pair,false);
                    const value=result[m.action];
                    if(result.fileId!==allowed.get(m.path)||!validImageData(value))return {reason:result.reason||'FILE_CHANGED'};
                    return {value};
                }).then(r=>port.postMessage({id:m.id,...r}),e=>port.postMessage({id:m.id,reason:e.message})).catch(()=>{});
            };
            postListener=e=>{
                if(e.source!==tab||e.origin!==location.origin||e.data?.type!=='pdl-gallery-ready')return;
                window.removeEventListener('message',postListener);postListener=null;
                tab.postMessage({type:'pdl-gallery-port'},location.origin,[channel.port2]);
            };
            window.addEventListener('message',postListener);
            watch=setInterval(()=>{if(tab.closed||drivePair!==pair)clean();},2000);
            const url=URL.createObjectURL(new Blob([buildGallery('Patreon – online galerie',posts,true,reports.join(' | '),true)],{type:'text/html'}));
            tab.location.replace(url);
            setTimeout(()=>URL.revokeObjectURL(url),120000);
        }catch(e){clean();if(!tab.closed)tab.document.body.textContent='Galerii nelze otevřít: '+e.message;addLog('Online galerie: '+e.message,'error');}
        finally{destinationLock=false;}
    }
    function validImageData(value){return typeof value==='string'&&/^data:image\/(jpeg|png|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(value);}
    function galleryRecord(record,scope,central) {
        const prefix=central?localPath(scope.folder)+'/':'';
        const mapPath=p=>validPath(p)?prefix+localPath(p):'';
        const entries=Object.values(scope.posts?.[record.id]?.files||{});
        const driveIdFor=p=>entries.some(f=>f.path===p&&!f.done)?undefined:entries.find(f=>f.done&&f.path===p&&validDriveId(f.driveId))?.driveId;
        const statusFor=p=>entries.some(f=>f.path===p&&f.done)?'ok':entries.find(f=>f.path===p&&!f.done)?.integrity||'unknown';
        return {...record,creator:scope.creator,
            htmlDriveId:driveIdFor(record.htmlPostPath),htmlStatus:statusFor(record.htmlPostPath),
            htmlPostPath:mapPath(record.htmlPostPath),
            images:(record.images||[]).filter(f=>validPath(f.relativePath)).map(f=>({...f,relativePath:mapPath(f.relativePath),driveId:driveIdFor(f.relativePath),integrity:statusFor(f.relativePath),archivePath:scope.folder+'/'+f.relativePath,origUrl:undefined})),
            attachments:(record.attachments||[]).filter(f=>validPath(f.relativePath)).map(f=>({...f,relativePath:mapPath(f.relativePath),driveId:driveIdFor(f.relativePath),integrity:statusFor(f.relativePath),archivePath:scope.folder+'/'+f.relativePath,url:undefined})),
            url:undefined};
    }
    const embeddedThumbCache=new Map();
    async function embedDriveThumbs(posts){
        if(!driveEnabled())return;
        const cancellable=STATE.isRunning;
        let budget=12000000, failed=0, missing=0, empty=0, loaded=0, attempted=0;
        const seen=new Map();
        thumbnails: for(const p of posts){
            for(const f of [...(p.images||[]),...(p.attachments||[])]){
                if(cancellable&&STATE.shouldStop)break thumbnails;
                if(!f.archivePath||!/\.(jpe?g|png|gif|webp|bmp|avif)$/i.test(f.archivePath))continue;
                if(budget<=0)break thumbnails;
                if(seen.has(f.archivePath)){Object.assign(f,seen.get(f.archivePath));continue;}
                attempted++;
                try{
                    if(!validDriveId(f.driveId)){missing++;continue;}
                    const key=archiveTarget()+'|'+f.driveId;
                    let thumb=embeddedThumbCache.get(key);
                    if(!thumb){
                        const response=await driveCall('thumbnail',{path:f.archivePath});
                        thumb=response.thumbnail;
                        if(response.fileId===f.driveId&&validImageData(thumb)){
                            if(embeddedThumbCache.size>=200)embeddedThumbCache.delete(embeddedThumbCache.keys().next().value);
                            embeddedThumbCache.set(key,thumb);
                        }else{if(response.reason==='NOT_FOUND'){missing++;delete f.driveId;f.integrity='missing';continue;}empty++;addLog('Galerie: GAS nevrátil náhled ('+(response.reason||'bez důvodu – ověř verzi GAS')+'): '+f.archivePath,'warn');thumb=null;}
                    }
                    if(thumb&&thumb.length<=budget){f.embeddedThumb=thumb;budget-=thumb.length;loaded++;}
                    seen.set(f.archivePath,{driveId:f.driveId,embeddedThumb:f.embeddedThumb});
                }catch(e){if(cancellable&&STATE.shouldStop)break thumbnails;failed++;addLog('Galerie: '+f.archivePath+' — '+e.message,'warn');if(/Neplatný požadavek|Nepodporovaná akce|Neplatný nebo zrušený/i.test(e.message))break;}
            }
        }
        const summary='Náhledy: '+loaded+'/'+attempted+'; chybí soubor: '+missing+'; bez náhledu: '+empty+'; chyby: '+failed;
        addLog(summary,failed||missing||empty?'warn':'info');
        return summary;
    }
    async function generateAndSaveGallery() {
        updateHUDStatus('Ukládám galerie a katalog…');
        if(STATE.isRunning&&STATE.shouldStop)return false;
        const cloud=driveEnabled();
        // Catalog is the recovery checkpoint; save it before optional gallery rendering.
        let result=await downloadTextFileGM(JSON.stringify({schema:2,creator:STATE.creatorName,scope:activeScope},null,2),STATE.baseFolder+'/catalog.json','application/json');
        if(!result.ok)throw new Error('Zápis catalog.json selhal: '+(result.error||'neznámá chyba'));
        if(STATE.isRunning&&STATE.shouldStop)return false;
        const own=STATE.galleryCatalog.map(p=>galleryRecord(p,activeScope,false));
        // Live gallery uses lazy, private GAS requests. Manual exports embed bounded thumbnails.
        const diagnostic=cloud?(STATE.isRunning?'Pro živé náhledy otevři Online katalog v downloaderu.':await embedDriveThumbs(own)):'';
        if(STATE.isRunning&&STATE.shouldStop)return false;
        result=await downloadTextFileGM(buildGallery(STATE.creatorName,own,cloud,diagnostic),STATE.baseFolder+'/gallery.html');
        if(!result.ok)throw new Error('Zápis vlastní galerie selhal: '+(result.error||'neznámá chyba'));
        if(!settings.centralGallery)return true;
        if(!cloud&&typeof GM_listValues==='function')for(const k of GM_listValues()){
            const m=k.match(/^patreon_catalog_(.+)_(Patreon\/[^/]+)$/);if(!m)continue;
            const catalog=GM_getValue(k,[]);if(Array.isArray(catalog))migrateCatalog(scopeFor(m[1],m[2],'local'),catalog);
        }
        persistArchive();
        const all=Object.values(archive.scopes).filter(s=>validPath(s.folder)&&(s.target||'local')===archiveTarget()).flatMap(scope=>Object.values(scope.posts).filter(p=>p.record).map(p=>galleryRecord(p.record,scope,true)));
        const embedded=new Map(own.flatMap(p=>[...p.images,...p.attachments]).filter(f=>f.embeddedThumb).map(f=>[f.archivePath,f.embeddedThumb]));
        for(const p of all)for(const f of [...p.images,...p.attachments])if(embedded.has(f.archivePath))f.embeddedThumb=embedded.get(f.archivePath);
        if(STATE.isRunning&&STATE.shouldStop)return false;
        result=await downloadTextFileGM(buildGallery('Patreon – všichni autoři',all,cloud,diagnostic),'Patreon-gallery.html');
        if(!result.ok)throw new Error('Zápis centrální galerie selhal: '+(result.error||'neznámá chyba'));
        return true;
    }

    function escapeHtml(str) {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    // =========================================================================
    // 12. INICIALIZACE PŘI NAČTENÍ STRÁNKY
    // =========================================================================
    window.addEventListener('load', () => {
        setTimeout(createHUD, 1500);
    });

    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        setTimeout(createHUD, 1500);
    }
})();
