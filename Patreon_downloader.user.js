// ==UserScript==
// @name         Patreon Downloader & Offline Gallery
// @namespace    https://patreon.com/
// @version      2.7.0
// @description  Stahuje posty, plná rozlišení obrázků, přílohy a vytváří offline HTML galerii s moderním lightboxem ve stylu Patreonu.
// @author       Kamdar
// @match        https://www.patreon.com/*
// @icon         https://www.patreon.com/favicon.ico
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_listValues
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @connect      patreon.com
// @connect      patreonusercontent.com
// @connect      script.google.com
// @connect      script.googleusercontent.com
// @connect      www.googleapis.com
// @connect      upload.googleapis.com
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
    const DEFAULT_SETTINGS = Object.freeze({
        dlImages: true,
        dlAttachments: true,
        dlLinkedPages: true,
        dlPostsHtml: true,
        generateGallery: true,
        preferLargeVariants: true,
        delayBetweenPosts: 1.5,
        customFolder: '',
        mode: 'sync', keyword: '', tagFilter: '', dateFrom: '', dateTo: '', selectedIds: '',
        storageTarget: 'local', layout: 'legacy', reorganize: false, retries: 2, dlAV: true, centralGallery: true, compactList: false, galleryEvery: 25, order:'newest', dlComments:true, externalLinks:'ask', galleryPageSize:100, notifyDone:false
    });
    const settings=Object.assign({},DEFAULT_SETTINGS,GM_getValue(SETTINGS_KEY,{}));
    let profileCreator='',legacyProfileOwner=GM_getValue('pdl_legacy_profile_owner','');
    const PROFILE_PREFIX='pdl_profile_25:';
    function normalizeSettings(value={}){
        const result={...DEFAULT_SETTINGS};
        for(const [key,def] of Object.entries(DEFAULT_SETTINGS))if(Object.hasOwn(value,key)&&typeof value[key]===typeof def)result[key]=value[key];
        for(const [key,choices] of Object.entries({storageTarget:['local','drive'],mode:['sync','new','missing','updated','all','current','selected','failed'],layout:['legacy','post','year','flat'],order:['newest','oldest'],externalLinks:['ask','allow','off']}))if(!choices.includes(result[key]))result[key]=DEFAULT_SETTINGS[key];
        result.retries=Math.min(4,Math.max(0,Math.floor(result.retries)||0));
        result.delayBetweenPosts=Math.min(60,Math.max(.5,Number(result.delayBetweenPosts)||1.5));
        result.galleryEvery=Math.min(100,Math.max(1,Math.floor(result.galleryEvery)||25));
        result.galleryPageSize=result.galleryPageSize===0?0:Math.min(500,Math.max(10,Math.floor(result.galleryPageSize)||100));
        return result;
    }
    function newProfileSettings(creator){
        const stored=GM_getValue(PROFILE_PREFIX+creator,null);
        if(stored)return normalizeSettings(stored);
        if(!legacyProfileOwner){
            legacyProfileOwner=creator;GM_setValue('pdl_legacy_profile_owner',creator);
            return normalizeSettings(GM_getValue(SETTINGS_KEY,{}));
        }
        return normalizeSettings({...GM_getValue(SETTINGS_KEY,{}),customFolder:'',keyword:'',tagFilter:'',dateFrom:'',dateTo:'',selectedIds:'',mode:'sync'});
    }

    // 2.0 – local archive, checkpoint and transfer layer. Never changes the old folder layout by default.
    const ARCHIVE_KEY = 'patreon_archive_v2';
    const SCOPE_PREFIX='pdl_scope_26:', RUN_PREFIX='pdl-run-26:', SHARED_LOCK='patreon-downloader-archive-v2', ADMISSION_LOCK='pdl-admission-26', LIMIT_KEY='pdl_parallel_limit_26', METRIC_PREFIX='pdl_metric_26:', RATE_PREFIX='pdl_rate_26:';
    const MAX_PARALLEL=6;
    let runLease=null,lastMetricAt=0,lastPanelAt=0,sessionPanelBusy=false;
    const MAX_HASH = 256 * 1024 * 1024;
    let archive = freshArchive();
    let rootHandle=null,rootId='',rootNeedsPermission=false,rootRestoring=true,activeScope=null,activePost=null,activeRequest=null,activePostId='',activePriorRecord=null;
    let runAbort=null,archiveRelease=null,archiveLockPending=false,externalApproved=null,nextNetworkAt=0;
    const pendingFetches=new Set(),auditCache=new Map();
    const SESSION_ID=globalThis.crypto?.randomUUID?.()||Date.now()+'-'+Math.random().toString(36).slice(2);
    function scopeStorageKey(key){return SCOPE_PREFIX+encodeURIComponent(key);}
    function freshArchive(){
        const value=GM_getValue(ARCHIVE_KEY,{schema:2,scopes:{}});
        const result={schema:2,scopes:Object.assign(Object.create(null),value?.schema===2&&value.scopes&&typeof value.scopes==='object'?value.scopes:{})};
        for(const name of GM_listValues()){
            if(!name.startsWith(SCOPE_PREFIX))continue;
            try{
                const key=decodeURIComponent(name.slice(SCOPE_PREFIX.length)),scope=GM_getValue(name,null);
                if(scope&&scope.posts&&typeof scope.posts==='object'&&typeof scope.creator==='string'&&validPath(scope.folder))result.scopes[key]=scope;
            }catch{}
        }
        return result;
    }
    function parallelLimit(){return Math.max(1,Math.min(MAX_PARALLEL,Math.floor(Number(GM_getValue(LIMIT_KEY,3)))||3));}
    function archiveKey(creator,folder,target){return target==='local'?creator+'|'+folder:target+'|'+creator+'|'+folder;}
    function lockDescriptor(name){
        if(!name?.startsWith(RUN_PREFIX))return null;
        try{const d=JSON.parse(decodeURIComponent(name.slice(RUN_PREFIX.length)));return d&&typeof d.target==='string'&&validPath(d.folder)&&typeof d.id==='string'&&Number.isInteger(d.slot)&&d.slot>=1&&d.slot<=MAX_PARALLEL?d:null;}catch{return null;}
    }
    async function heldRuns(){const q=await navigator.locks.query();return (q.held||[]).map(l=>lockDescriptor(l.name)).filter(Boolean);}
    function pathsOverlap(a,b){
        const norm=x=>String(x).normalize('NFC').toLowerCase().split('/').map(p=>p.replace(/[. ]+$/g,'')).join('/');
        a=norm(a);b=norm(b);return a===b||a.startsWith(b+'/')||b.startsWith(a+'/');
    }
    async function conflictingDestination(a,b){
        if(a.target===b.target)return pathsOverlap(a.folder,b.folder);
        // Two selected local roots can be aliases or nested. Compare registered directory handles;
        // fail closed if their relationship cannot be established. Distinct Drive pairings also
        // cannot be proven disjoint without walking the remote folder tree.
        if(a.target.startsWith('local:')&&b.target.startsWith('local:')){
            try{
                const roots=await storedHandle(undefined,false,'roots25')||[],other=roots.find(r=>'local:'+r.id===b.target)?.handle;
                if(!rootHandle||!other||!rootHandle.resolve||!other.resolve)return true;
                return await rootHandle.isSameEntry(other)||await rootHandle.resolve(other)!==null||await other.resolve(rootHandle)!==null;
            }catch{return true;}
        }
        return a.target.startsWith('drive:')&&b.target.startsWith('drive:');
    }
    async function holdLock(name,mode='exclusive'){
        let release,request;
        const held=new Promise(resolve=>{release=resolve;});
        const ready=new Promise((resolve,reject)=>{
            request=navigator.locks.request(name,{mode,ifAvailable:true},async lock=>{
                if(!lock){resolve(false);return;}
                resolve(true);await held;
            });request.catch(reject);
        });
        if(!await ready)return null;
        let done=false;
        return async()=>{if(!done){done=true;release();await request;}};
    }
    // Shared legacy gate prevents a 2.5.x tab from writing an old snapshot during 2.6 runs.
    // Maintenance uses exclusive access; runs use a short admission lock plus a scoped lease.
    async function acquireArchiveLock(destination=null){
        if(archiveRelease||archiveLockPending)throw new Error('Archiv již používá tato karta.');
        if(!navigator.locks?.request||destination&&!navigator.locks.query)throw new Error('Pro bezpečný zápis je nutná podpora Web Locks API. Použij aktuální Edge nebo Chrome.');
        archiveLockPending=true;
        let gate=null,lease=null;
        try{
            gate=await holdLock(SHARED_LOCK,destination?'shared':'exclusive');
            if(!gate)throw new Error('Jiná karta provádí údržbu archivu nebo používá starší verzi skriptu. Ukonči ji.');
            if(destination){
                await navigator.locks.request(ADMISSION_LOCK,async()=>{
                    const active=await heldRuns(),limit=parallelLimit();
                    for(const d of active)if(await conflictingDestination(destination,d))throw new Error('Tento cílový adresář (nebo překrývající se archiv) už používá '+(d.creator||'jiná karta')+'.');
                    if(active.length>=limit)throw new Error('Limit souběžných galerií: '+active.length+'/'+limit+'. Počkej na dokončení jiné karty nebo uprav společný limit.');
                    const slot=Array.from({length:MAX_PARALLEL},(_,i)=>i+1).find(n=>!active.some(d=>d.slot===n));
                    const d={...destination,id:SESSION_ID,slot};
                    lease=await holdLock(RUN_PREFIX+encodeURIComponent(JSON.stringify(d)));
                    if(!lease)throw new Error('Nepodařilo se rezervovat archiv.');
                    runLease=d;lastMetricAt=0;
                });
            }
            archive=freshArchive();
            archiveRelease=async()=>{const r=lease,g=gate;runLease=null;archiveRelease=null;try{if(r)await r();}finally{await g();}};
        }catch(e){try{if(lease)await lease();}finally{runLease=null;if(gate)await gate();}throw e;}
        finally{archiveLockPending=false;}
    }
    async function releaseArchiveLock(){if(archiveRelease)await archiveRelease();updateSessionsPanel(true);}
    async function lockedArchive(fn){
        let acquired=false;
        try{await acquireArchiveLock();acquired=true;return await fn();}
        catch(e){addLog(e.message,'error');}
        finally{if(acquired)await releaseArchiveLock();}
    }
    function stopError(){return Object.assign(new Error('Přerušeno uživatelem'),{code:'STOP'});}
    function isAbort(e){return STATE.shouldStop||e?.code==='STOP'||runAbort?.signal.aborted;}
    function redactLog(value){
        return String(value??'').replace(/PDL2\|[^|\s]+\|[a-f0-9]{64}/gi,'[párovací kód skryt]').replace(/https?:\/\/[^\s<>"'|]+/gi,raw=>{
            try{const u=new URL(raw);u.username='';u.password='';const secret=u.search||u.hash;u.search='';u.hash='';return u.href+(secret?' [parametry skryty]':'');}
            catch{return '[URL skryta]';}
        }).replace(/(?:PDL2\|[^\s]+\||\b(?:token|access_token|authorization|signature|upload_id|key)\s*[:=]\s*)[^\s,;]+/gi,'[citlivý údaj skryt]');
    }
    const run={started:0,transferStarted:0,bytes:0,inflight:0,known:0,finished:0,completed:0,skipped:0,failed:0,reused:0,checked:0,updated:0,retries:0,pausedAt:0,pausedMs:0,phase:'idle',sizeUnknown:false};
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
    function archiveTarget(){return driveEnabled()?'drive:'+(drivePair?.rootId||'unpaired'):'local:'+(rootId||'unselected');}
    function driveSessionURL(raw){
        try{
            const u=new URL(raw);
            return ['https://www.googleapis.com','https://upload.googleapis.com'].includes(u.origin)&&!u.username&&!u.password&&/^\/upload\/drive\/v3\/files(?:\/[\w-]+)?$/.test(u.pathname)&&u.searchParams.get('upload_id')?u.href:null;
        }catch{return null;}
    }
    async function driveRequest(options,track=true){
        if((STATE.isRunning&&!STATE.shouldStop)||runLease&&!STATE.isRunning)await networkGate();
        // No cookies; authentication is the private pairing key or temporary upload session.
        return new Promise((resolve,reject)=>{
            let done=false;
            const finish=(ok,result)=>{if(done)return;done=true;if(track)activeRequest=null;ok?resolve(result):reject(new Error(result));};
            try{const req=GM_xmlhttpRequest({...options,anonymous:true,timeout:180000,responseType:'text',
                onload:r=>{if(r.status===429||r.status===503)httpFailure(r.status,r.responseHeaders);finish(true,r);},onerror:()=>finish(false,'Google Disk: síťová chyba'),ontimeout:()=>finish(false,'Google Disk: časový limit'),onabort:()=>finish(false,'Google Disk: přerušeno')});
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
        }catch(e){if(e.code==='RATE'||isAbort(e)||/přerušeno/i.test(e.message))throw e;throw new Error('Google Disk: '+e.message.replace(/^Google Disk: /,'')+'. Zkontroluj povolení script.google.com a script.googleusercontent.com ve správci userscriptů.');}
        if([301,302,303].includes(r.status)){
            // ContentService may redirect to a one-time Google-hosted response URL.
            // Send a new GET only to that exact Google origin, without the pairing token.
            const raw=(r.responseHeaders||'').match(/^location:\s*(\S+)\s*$/im)?.[1];
            let redirect;try{const u=new URL(raw);if(u.origin==='https://script.googleusercontent.com'&&!u.username&&!u.password)redirect=u.href;}catch{}
            if(redirect)r=await driveRequest({method:'GET',url:redirect},track);
        }
        if(r.status===429)throw httpFailure(429,r.responseHeaders);if(r.status<200||r.status>=300)throw new Error(driveResponseError(r));
        let data;
        try{data=JSON.parse(r.responseText||r.response);}catch{throw new Error(driveResponseError(r));}
        if(!data?.ok){
            if(data?.code==='BUSY'){const e=statusError('BUSY','Google Disk je právě zaneprázdněný.');e.retryAfter=2000;throw e;}
            if(data?.code==='API_QUOTA'){publishRateDeadline(Date.now()+60000);throw statusError('RATE','Google Disk omezil požadavky nebo je vyčerpaná kvóta. Zkus později.',429);}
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
        const cached=auditCache.get(path);
        const data=cached?{file:cached}:await driveCall('stat',{path});
        const f=data.file;
        if(!f||!validDriveId(f.id)||!Number.isSafeInteger(f.size)||f.size<=0||(expected.size!=null&&expected.size!==f.size))return null;
        const sha256=typeof f.sha256==='string'&&/^[a-f0-9]{64}$/i.test(f.sha256)?f.sha256.toLowerCase():null;
        if(expected.sha256&&(!sha256||expected.sha256.toLowerCase()!==sha256))return null;
        run.checked++;
        return {size:f.size,sha256:sha256||expected.sha256||null,driveId:f.id,verified:expected.sha256&&sha256?'drive-sha256':'drive-size'};
    }
    function driveOffset(response,size){
        if(response.status===200||response.status===201)return size;
        if(response.status!==308)throw httpFailure(response.status,response.responseHeaders);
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
                        if(![200,201,308].includes(response.status))throw httpFailure(response.status,response.responseHeaders);
                    }catch(error){
                        if((!allowStopped&&STATE.shouldStop)||failed++>=settings.retries)throw error;
                        await retryWait(error,failed-1);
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
                auditCache.delete(path);
                const checked=await checkDrive(path,expected);
                if(!checked||checked.driveId!==init.fileId)throw new Error('Google Disk: kontrola velikosti nebo kontrolního součtu selhala.');
                run.bytes+=blob.size;return checked;
            }catch(e){
                last=e;
                if((STATE.shouldStop&&!allowStopped)||attempt===settings.retries)throw e;
                // The last PUT may have completed even though its response was lost.
                if(expected.sha256){
                    try{auditCache.delete(path);const checked=await checkDrive(path,expected);if(checked?.verified==='drive-sha256'){run.bytes+=blob.size;return checked;}}catch{}
                }
                if(e.code==='RATE'&&!e.retryAfter)throw e;await retryWait(e,attempt);
            }finally{run.inflight=0;downloadMetrics();}
        }
        throw last||new Error('Google Disk: uložení selhalo.');
    }
    function persistArchive(){
        if(runLease){const key=archiveKey(runLease.creator,runLease.folder,runLease.target),scope=archive.scopes[key];if(scope)GM_setValue(scopeStorageKey(key),scope);return;}
        // Exclusive maintenance/migration. Keep the 2.5 baseline as a read-only fallback.
        for(const [key,scope] of Object.entries(archive.scopes))GM_setValue(scopeStorageKey(key),scope);
    }
    const LEGACY_ROOT_KEY='pdl_legacy_root_25';
    function isLocalTarget(target){return target==='local'||String(target).startsWith('local:');}
    function initScope(scope){
        scope.posts ||= {};scope.pending=Array.isArray(scope.pending)?scope.pending:[];
        scope.failures ||= {};scope.discovery ||= {complete:false};scope.catalogDirty=!!scope.catalogDirty;return scope;
    }
    function makePending(post){
        const parsed=postURL(post?.url||('https://www.patreon.com/posts/'+String(post?.id||'')));
        if(!parsed||parsed.id!==String(post?.id))return null;
        return {...parsed,title:String(post.title||''),publishedAt:normalizedDate(post.publishedAt||post.dateIso||post.date),date:String(post.date||'')};
    }
    function mergePending(a=[],b=[]){
        const map=new Map();
        for(const item of [...a,...b]){
            const p=makePending(item);if(!p)continue;
            const old=map.get(p.id);
            map.set(p.id,{...old,...p,title:p.title||old?.title||'',publishedAt:p.publishedAt||old?.publishedAt||'',date:p.date||old?.date||''});
        }
        return [...map.values()];
    }
    function currentCoverage(){return {images:settings.dlImages,attachments:settings.dlAttachments,linkedPages:settings.dlLinkedPages,av:settings.dlAV,html:settings.dlPostsHtml,comments:settings.dlComments};}
    function completeForSettings(entry){
        const requested=currentCoverage();
        const wantsExternal=settings.externalLinks!=='off'&&['images','attachments','linkedPages','av'].some(k=>requested[k]);
        return !!entry?.complete&&(!wantsExternal||entry.coverage?.externalPolicy==='allow')&&Object.entries(requested).every(([k,v])=>!v||entry.coverage?.[k]===true);
    }
    function safePostFailure(scope,post,key,kind,error,status='retryable',name='',path='',persist=true){
        if(!scope||!post?.id)return;
        initScope(scope);const id=String(post.id),fid=id+'|'+String(key),old=scope.failures[fid];
        scope.failures[fid]={postId:id,url:postURL(post.url||'https://www.patreon.com/posts/'+id)?.url,title:String(post.title||''),key:String(key),kind,status,name:String(name||''),path:validPath(path)?path:'',error:redactLog(error?.message||error),httpStatus:Number(error?.status)||null,attempts:(old?.attempts||0)+1,at:new Date().toISOString()};
        scope.catalogDirty=true;if(persist)persistArchive();
    }
    function clearPostFailure(scope,id,key){if(scope?.failures)delete scope.failures[String(id)+'|'+String(key)];}
    function clearResolvedFailures(scope,id,keys){
        for(const [k,f] of Object.entries(scope.failures||{}))if(f.postId===String(id)&&(f.key==='detail'||keys.has(f.key)))delete scope.failures[k];
    }
    function statusError(status,message,httpStatus){return Object.assign(new Error(message),{code:status,status:httpStatus});}
    function classifyError(e){
        if(isAbort(e))return 'stopped';
        if(e?.code==='LOCKED')return 'locked';
        if(e?.code==='UNAVAILABLE'||e?.status===404||e?.status===410)return 'unavailable';
        if(e?.code==='AUTH'||e?.status===401||e?.status===403)return 'auth';
        if(e?.code==='RATE'||e?.status===429)return 'rate_limited';
        return 'retryable';
    }
    function validPath(path) {
        return typeof path === 'string' && path.length > 0 && !/^[\\/]|[\\:\x00-\x1f]/.test(path)
            && path.split('/').every(p => p && p !== '.' && p !== '..');
    }
    function safeFolder(raw) { if(String(raw||'').split(/[\\/]/).some(s=>s==='.'||s==='..')||/^[\\/]|^[A-Za-z]:/.test(String(raw||'')))return ''; return String(raw || '').replace(/\\/g,'/').replace(/\/+$/,'').split('/').filter(Boolean).map(sanitizeFileName).join('/'); }
    function scopeFor(creator, folder, target=archiveTarget()) {
        const key=archiveKey(creator,folder,target);
        if(!Object.hasOwn(archive.scopes,key)){
            const legacy=archive.scopes[creator+'|'+folder];
            const mayAdopt=isLocalTarget(target)&&target!=='local'&&rootId&&GM_getValue(LEGACY_ROOT_KEY,'')===rootId&&legacy&&isLocalTarget(legacy.target||'local');
            archive.scopes[key]=mayAdopt?{...JSON.parse(JSON.stringify(legacy)),target,creator,folder}:{creator,folder,target,posts:{},pending:[]};
            if(mayAdopt)for(const p of Object.values(archive.scopes[key].posts||{}))p.complete=false;
        }
        return initScope(archive.scopes[key]);
    }
    function migrateCatalog(scope, catalog) {
        for (const p of catalog) {
            if (!/^\d+$/.test(String(p.id))) continue;
            const entry = scope.posts[p.id] ||= {files:{},complete:false};
            entry.record ||= p;
        }
    }

    const catalogPrevious=new Map();
    function scopeKey(scope){return scope.target+'|'+scope.creator+'|'+scope.folder;}
    async function readCatalogObject(path){
        if(driveEnabled()){
            const reply=await driveCall('catalog',{path});if(reply.catalog)return reply.catalog;
            if(reply.reason==='NOT_FOUND')return null;
            throw new Error('Katalog: '+(reply.reason||'neplatná odpověď'));
        }
        try{
            const file=await (await fileHandle(path)).getFile();
            if(file.size>32000000)throw new Error('Katalog překračuje 32 MB; obnov ze zálohy nebo vytvoř nový po kontrole.');
            return JSON.parse(await file.text());
        }catch(e){if(e.name==='NotFoundError')return null;throw e;}
    }
    function compatibleCatalog(saved,scope){
        return saved?.creator===scope.creator&&saved?.folder===scope.folder&&
            ((saved.target||'local')===scope.target||(isLocalTarget(saved.target||'local')&&isLocalTarget(scope.target)))&&
            saved.posts&&typeof saved.posts==='object'&&!Array.isArray(saved.posts);
    }
    async function decodeCatalog(data,scope){
        if(!data)return null;
        if(data.schema===2&&data.scope&&compatibleCatalog(data.scope,scope))return data.scope;
        if(data.schema!==2||data.format!=='pdl-catalog-parts'||data.creator!==scope.creator||data.folder!==scope.folder||!Array.isArray(data.parts)||data.parts.length>1000||!data.parts.length)throw new Error('Neplatná struktura katalogu.');
        const chunks=[];
        for(let i=0;i<data.parts.length;i++){
            const item=data.parts[i];
            if(typeof item!=='string'||!/^_pdl-catalog\/gen-[a-z0-9-]+\/part-\d+\/catalog\.json$/i.test(item))throw new Error('Neplatná cesta části katalogu.');
            const part=await readCatalogObject(scope.folder+'/'+item);
            if(part?.schema!==2||part.index!==i||typeof part.chunk!=='string')throw new Error('Neúplná část katalogu '+i);
            chunks.push(part.chunk);
        }
        const raw=chunks.join('');
        if(data.sha256&&await hashBlob(new Blob([raw]))!==data.sha256)throw new Error('Nesouhlasí kontrolní součet katalogu.');
        const decoded=JSON.parse(raw);
        if(!compatibleCatalog(decoded.scope,scope))throw new Error('Katalog patří jinému autorovi nebo úložišti.');
        return decoded.scope;
    }
    function mergeCatalog(scope,saved){
        let merged=0;
        for(const [id,p] of Object.entries(saved.posts||{})){
            if(!/^\d+$/.test(id)||!p||typeof p.files!=='object'||!p.files)continue;
            if(p.record&&(String(p.record.id)!==id||!Array.isArray(p.record.images)||!Array.isArray(p.record.attachments)))continue;
            const safeFiles=Object.fromEntries(Object.entries(p.files).filter(([k,f])=>k!=='__proto__'&&f&&validPath(f.path)));
            const old=scope.posts[id];
            if(!old){scope.posts[id]={...p,complete:false,files:safeFiles};merged++;}
            else {
                const newer=String(p.updatedAt||'')>String(old.updatedAt||'');
                const preferred=newer?p:old;
                scope.posts[id]={...p,...old,...preferred,files:newer?{...old.files,...safeFiles}:{...safeFiles,...old.files}};
                if(newer)scope.posts[id].complete=false;
            }
        }
        scope.pending=mergePending((Array.isArray(saved.pending)?saved.pending:[]).filter(p=>{const current=scope.posts[p.id],old=saved.posts?.[p.id];return !(current?.complete&&String(current.updatedAt||'')>String(old?.updatedAt||''));}),scope.pending);
        for(const f of Object.values(saved.failures||{})){
            if(!f||!/^\d+$/.test(String(f.postId))||typeof f.key!=='string')continue;
            const k=f.postId+'|'+f.key;
            if(scope.posts[f.postId]?.complete&&String(scope.posts[f.postId].updatedAt||'')>String(f.at||''))continue;
            if(!scope.failures[k]||String(f.at||'')>String(scope.failures[k].at||''))scope.failures[k]={...f,error:redactLog(f.error)};
        }
        return merged;
    }
    async function readScopeCatalog(scope){
        const primary=scope.folder+'/catalog.json',backup=scope.folder+'/_pdl-catalog/backup/catalog.json';
        let data,saved,primaryError=null,fromBackup=false;
        try{data=await readCatalogObject(primary);saved=await decodeCatalog(data,scope);}catch(e){primaryError=e;addLog('Hlavní katalog nelze číst: '+e.message,'warn');}
        if(primaryError||!saved){
            try{const b=await readCatalogObject(backup);const bs=await decodeCatalog(b,scope);if(bs){data=b;saved=bs;fromBackup=true;addLog('Katalog obnoven z poslední ověřené zálohy.','warn');}}
            catch(e){addLog('Záložní katalog: '+e.message,'warn');}
        }
        if(primaryError&&!saved){
            // Do not silently overwrite an unreadable catalog.
            if(!Object.keys(scope.posts).length||!confirm('Hlavní katalog je poškozený a záloha není dostupná. Obnovit jej z evidence tohoto prohlížeče? Původní data nebudou automaticky smazána.'))throw new Error('Katalog není čitelný. Ponechán beze změny; obnov zálohu JSON nebo zvol jinou složku.');
            if(!driveEnabled()){
                const bad=await (await fileHandle(primary)).getFile();
                const recovery=scope.folder+'/_pdl-catalog/corrupt-'+Date.now()+'.json';
                await writeDisk(recovery,bad);
                addLog('Poškozený katalog zachován: '+recovery,'warn');
            }else{
                // GAS 2.4.0 cannot read corrupt raw bytes. Preserve the existing catalog rather than overwrite it.
                throw new Error('Poškozený katalog na Google Disku ručně přejmenuj (např. catalog-corrupt.json) a spusť znovu. Nic jsem nepřepsal.');
            }
        }
        if(!saved)return;
        catalogPrevious.set(scopeKey(scope),data);
        const count=mergeCatalog(scope,saved);
        if(fromBackup)scope.catalogDirty=true;
        if(count||fromBackup){persistArchive();addLog('Z katalogu obnoveno '+count+' příspěvků, fronta sloučena.','success');}
    }
    async function saveCatalogCheckpoint(scope,force=false,allowStopped=false){
        if(!scope||!scope.catalogDirty&&!force)return true;
        if(STATE.isRunning&&STATE.shouldStop&&!allowStopped)return false;
        const key=scopeKey(scope),raw=JSON.stringify({schema:2,creator:scope.creator,scope});
        let data=JSON.parse(raw);
        if(new Blob([raw]).size>6500000){
            const generation='gen-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,8),parts=[];
            let index=0;
            for(let pos=0;pos<raw.length;pos+=1000000){
                if(STATE.isRunning&&STATE.shouldStop&&!allowStopped)return false;
                const rel='_pdl-catalog/'+generation+'/part-'+index+'/catalog.json';
                const result=await saveArchiveText(JSON.stringify({schema:2,index,chunk:raw.slice(pos,pos+1000000)}),scope.folder+'/'+rel,'application/json',allowStopped);
                if(!result.ok)throw new Error('Zápis části katalogu: '+result.error);
                parts.push(rel);index++;
            }
            data={schema:2,format:'pdl-catalog-parts',creator:scope.creator,folder:scope.folder,parts,sha256:await hashBlob(new Blob([raw]))};
        }
        const previous=catalogPrevious.get(key);
        if(previous){
            const b=await saveArchiveText(JSON.stringify(previous),scope.folder+'/_pdl-catalog/backup/catalog.json','application/json',allowStopped);
            if(!b.ok)throw new Error('Záložní katalog nebyl bezpečně uložen: '+b.error);
        }
        const result=await saveArchiveText(JSON.stringify(data),scope.folder+'/catalog.json','application/json',allowStopped);
        if(!result.ok)throw new Error('Katalog nebyl uložen: '+result.error);
        catalogPrevious.set(key,data);scope.catalogDirty=false;persistArchive();return true;
    }
    function scopeReferences(scope){
        const refs=new Map();
        for(const [id,post] of Object.entries(scope.posts)){
            if(!/^\d+$/.test(id)||!post)continue;
            post.files ||= {};
            const add=(path,key,kind,record)=>{
                if(!validPath(path))return;
                const full=scope.folder+'/'+path;
                if(!refs.has(full))refs.set(full,[]);
                if(!refs.get(full).some(r=>r.post===post&&r.key===key))refs.get(full).push({post,id,path,key,kind,record});
            };
            const oldEntries=Object.entries(post.files).filter(([,f])=>f&&validPath(f.path));
            for(const [key,f] of oldEntries)add(f.path,key,'file',f.record);
            const record=post.record||{};
            for(const f of [...(record.images||[]),...(record.attachments||[])]){
                if(!f||!validPath(f.relativePath))continue;
                const found=oldEntries.find(([,e])=>e.path===f.relativePath);
                if(!found)add(f.relativePath,'audit:'+f.relativePath,'media',f);
            }
            if(validPath(record.htmlPostPath)&&!oldEntries.some(([,f])=>f.path===record.htmlPostPath))add(record.htmlPostPath,'html','html',null);
        }
        return refs;
    }
    async function auditScope(scope,{deep=false}={}){
        embeddedThumbCache.clear();auditCache.clear();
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
                try{const f=await (await fileHandle(path)).getFile();const prior=refs.get(path)?.map(r=>r.post.files[r.key]).find(x=>x?.sha256&&x.size===f.size&&x.lastModified===f.lastModified);results.set(path,{size:f.size,lastModified:f.lastModified,sha256:!deep&&prior?prior.sha256:await hashBlob(f),verified:!deep&&prior?'mtime-size':'sha256'});}
                catch(e){if(e.name==='NotFoundError')results.set(path,null);else throw e;}
            }
        }
        if(STATE.isRunning&&STATE.shouldStop)return null;
        let missing=0,damaged=0,ok=0;const affected=new Set();
        for(const [path,items] of refs){
            const f=results.get(path);auditCache.set(path,f);let status='ok';
            if(!f||!Number.isSafeInteger(f.size)||f.size<=0||(driveEnabled()&&!validDriveId(f.id)))status='missing';
            for(const r of items){
                const prior=r.post.files[r.key]||{};
                const expected=prior.size!=null&&prior.size!==f?.size||prior.sha256&&(!f?.sha256||prior.sha256.toLowerCase()!==f.sha256.toLowerCase());
                const good=status!=='missing'&&!expected;
                if(good){
                    const fid=r.id+'|'+r.key;if(scope.failures[fid]?.kind==='audit')delete scope.failures[fid];
                    r.post.files[r.key]={...prior,path:r.path,record:prior.record||r.record,done:true,size:f.size,lastModified:f.lastModified??null,sha256:f.sha256||null,verified:driveEnabled()?'drive-audit':f.verified||'local-audit',integrity:'ok',...(driveEnabled()?{driveId:f.id}:{})};
                }else{
                    const entry={...prior,path:r.path,record:prior.record||r.record,done:false,integrity:status==='missing'?'missing':'mismatch'};delete entry.driveId;
                    r.post.files[r.key]=entry;if(!prior.archived){r.post.complete=false;r.post.status='partial';affected.add(r.id);const rec=r.post.record||{};safePostFailure(scope,{id:r.id,url:rec.url,title:rec.title},r.key,'audit',new Error('Kontrola archivu: '+entry.integrity),'retryable',path.split('/').pop(),r.path,false);}
                    if(status!=='missing')status='mismatch';
                    addLog('Archiv: '+entry.integrity+' – '+path,'warn');
                }
            }
            if(status==='missing')missing++;else if(status==='mismatch')damaged++;else ok++;
        }
        const pending=new Map((scope.pending||[]).filter(p=>p&&/^\d+$/.test(p.id)).map(p=>[p.id,p]));
        for(const id of affected){const p=scope.posts[id].record||{};pending.set(id,{id,url:postURL(p.url)?.id===id?postURL(p.url).url:'https://www.patreon.com/posts/'+id,title:String(p.title||''),publishedAt:p.publishedAt||p.dateIso||''});}
        scope.pending=[...pending.values()];scope.catalogDirty=true;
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
            else await assertLocalReady();
            const scope=scopeFor(STATE.creatorName,STATE.baseFolder);
            if(!driveEnabled()&&GM_getValue(LEGACY_ROOT_KEY,'')===rootId)migrateCatalog(scope,GM_getValue('patreon_catalog_'+STATE.creatorName+'_'+STATE.baseFolder,[]));
            await readScopeCatalog(scope);
            const result=await auditScope(scope,{deep:true});
            if(result){updateHUDStatus(result.summary);addLog('Chybějící soubory doplníš režimem Doplnit chybějící → Spustit. Nic nebylo smazáno.','info');}
        }catch(e){addLog('Kontrola archivu: '+e.message,'error');}
        finally{destinationLock=false;}
    }

    function checkpoint(){if(activeScope&&activePost){activePost.updatedAt=new Date().toISOString();activeScope.catalogDirty=true;persistArchive();}}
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
    async function storedHandle(value, write = false,key='root') {
        const db = await archiveDB();
        try { return await new Promise((resolve,reject) => {
            const tx = db.transaction('handles',write ? 'readwrite':'readonly');
            const req = write ? tx.objectStore('handles').put(value,key) : tx.objectStore('handles').get(key);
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
        if(el){
            const destination=validPath(STATE.baseFolder)?STATE.baseFolder:'(neplatná relativní cesta)';
            el.textContent=rootHandle
                ? 'Cíl: '+rootHandle.name+'/'+destination+' • podsložky se vytvářejí automaticky'
                : rootRestoring ? 'Obnovuji vybranou složku…'
                : rootNeedsPermission ? 'Kořen uložen, ale bez povolení. Vyber jej znovu.'
                : 'Není vybrán kořen. Vyber složku; bez povolení se lokálně nic neuloží.';
            el.style.color=rootHandle?'#86efac':'#fbbf24';
        }
    }
    async function pickArchiveRoot() {
        if(STATE.isRunning||driveEnabled()||galleryBusy||destinationLock||drivePairBusy||rootRestoring)return false;
        const picker=window.showDirectoryPicker||globalThis.showDirectoryPicker;
        if(typeof picker!=='function'){
            addLog('Přímý zápis do složek není v tomto prohlížeči dostupný. Použij desktopový Edge/Chrome nebo Google Disk.','error');
            return false;
        }
        destinationLock=true;
        const start=document.getElementById('pdl-btn-start');
        if(start)start.disabled=true;
        try{
            const chosen=await picker.call(window,{mode:'readwrite',id:'patreonArchive'});
            if(await chosen.queryPermission({mode:'readwrite'})!=='granted')throw new Error('Zápis do vybrané složky nebyl povolen.');
            await rememberRoot(chosen);rootNeedsPermission=false;
            getCreatorInfo();displayRoot();
            addLog('Lokální kořen vybrán: '+rootHandle.name+'. Zvolená relativní cesta: '+STATE.baseFolder+'.','success');
            return true;
        }catch(e){
            if(e.name==='AbortError')addLog('Výběr zrušen nebo složka není povolena. Pokud je Downloads chráněná, vyber vlastní podsložku.','warn');
            else addLog('Výběr složky: '+e.message,'error');
            return false;
        }finally{destinationLock=false;if(start&&!STATE.isRunning)start.disabled=false;}
    }
    async function rememberRoot(handle,knownId='',legacyTrusted=false){
        if(navigator.locks?.request)return navigator.locks.request('pdl-root-registry-26',()=>rememberRootInner(handle,knownId,legacyTrusted));
        return rememberRootInner(handle,knownId,legacyTrusted);
    }
    async function rememberRootInner(handle,knownId='',legacyTrusted=false){
        let roots=[];try{roots=await storedHandle(undefined,false,'roots25')||[];}catch{}
        let id=knownId;
        if(!id)for(const r of roots)try{if(await handle.isSameEntry(r.handle)){id=r.id;break;}}catch{}
        if(!id)id=globalThis.crypto?.randomUUID?.()||SESSION_ID;
        rootHandle=handle;rootId=id;
        if(!GM_getValue(LEGACY_ROOT_KEY,'')){
            const legacy=Object.values(freshArchive().scopes).some(x=>(x.target||'local')==='local');
            if(!legacy||legacyTrusted||confirm('Je vybraná složka původním kořenem archivu verze 2.4.x? Jen v takovém případě převezmu starou evidenci a ověřím soubory.'))GM_setValue(LEGACY_ROOT_KEY,id);
        }
        try{
            roots=roots.filter(r=>r.id!==id);roots.push({id,handle});
            await storedHandle(roots,true,'roots25');await storedHandle({id,handle},true);
        }catch{addLog('Prohlížeč nepovolil trvalé zapamatování kořene; výběr platí pro tuto stránku.','warn');}
    }
    async function restoreRoot(){
        try{
            const stored=await storedHandle(),root=stored?.handle||stored;
            if(root&&!STATE.isRunning){
                if(await root.queryPermission({mode:'readwrite'})==='granted'){await rememberRoot(root,stored?.id||'',!stored?.id);rootNeedsPermission=false;}
                else{rootHandle=null;rootId='';rootNeedsPermission=true;}
            }
        }catch(e){rootHandle=null;rootId='';}
        finally{rootRestoring=false;displayRoot();}
    }
    async function assertLocalReady(createFolder=''){
        if(!rootHandle||rootRestoring)throw new Error('Lokální archivace vyžaduje zvolit kořenový adresář. Klikni na „Vybrat kořenový adresář“ a povol zápis.');
        if(await rootHandle.queryPermission({mode:'readwrite'})!=='granted'){
            rootHandle=null;rootId='';rootNeedsPermission=true;displayRoot();
            throw new Error('Oprávnění k lokální složce vypršelo. Znovu vyber kořenový adresář a povol zápis.');
        }
        if(createFolder)await directoryHandle(createFolder,true);
    }
    async function directoryHandle(path,create=false){
        if(!rootHandle||!validPath(path))throw new Error('Neplatná cesta nebo nevybraný kořenový adresář: '+path);
        let dir=rootHandle;
        for(const part of path.split('/'))dir=await dir.getDirectoryHandle(part,{create});
        return dir;
    }
    async function fileHandle(path,create=false){
        if(!rootHandle||!validPath(path))throw new Error('Neplatná cesta nebo nevybraný adresář');
        const parts=path.split('/'),name=parts.pop();
        const dir=parts.length?await directoryHandle(parts.join('/'),create):rootHandle;
        return dir.getFileHandle(name,{create});
    }
    async function checkDisk(path,expected={},deep=false){
        try{
            const file=await (await fileHandle(path)).getFile();
            if(!file.size||(expected.size!=null&&file.size!==expected.size))return null;
            const cache=auditCache.get(path);
            const same=!deep&&expected.sha256&&expected.lastModified===file.lastModified&&expected.size===file.size;
            const sha256=same?expected.sha256:(!deep&&cache?.size===file.size&&cache?.lastModified===file.lastModified&&cache.sha256?cache.sha256:await hashBlob(file));
            if(expected.sha256&&sha256!==expected.sha256)return null;
            run.checked++;
            return {size:file.size,sha256,lastModified:file.lastModified,verified:same?'mtime-size':expected.sha256?'sha256':expected.size!=null?'size':'baseline'};
        }catch(e){if(e.name==='NotFoundError')return null;throw e;}
    }
    async function rawDiskWrite(handle,blob){
        const writer=await handle.createWritable();
        try{await writer.write(blob);await writer.close();}
        catch(e){try{await writer.abort();}catch{}throw e;}
    }
    async function writeDisk(path,blob){
        if(!blob.size)throw new Error('Prázdný soubor');
        const expected={size:blob.size,sha256:await hashBlob(blob)};
        const handle=await fileHandle(path,true);
        const old=await handle.getFile();
        let recovery=null,recoveryPath='';
        if(old.size){
            const priorHash=await hashBlob(old);
            if(expected.sha256&&priorHash===expected.sha256&&old.size===blob.size)return {size:old.size,sha256:priorHash,lastModified:old.lastModified,verified:'sha256'};
            // Keep a separate temporary recovery copy until the replacement has been verified.
            const parent=path.split('/').slice(0,-1).join('/');
            recoveryPath=(parent?parent+'/':'')+'_pdl-recovery/'+Date.now()+'-'+Math.random().toString(36).slice(2,8)+'-'+path.split('/').pop().slice(0,120);
            recovery=await fileHandle(recoveryPath,true);await rawDiskWrite(recovery,old);
            const backup=await recovery.getFile();
            if(backup.size!==old.size||priorHash&&await hashBlob(backup)!==priorHash)throw new Error('Ochranná kopie nesouhlasí; původní soubor nebyl přepsán.');
        }
        try{
            await rawDiskWrite(handle,blob);auditCache.delete(path);
            const checked=await checkDisk(path,expected,true);
            if(!checked)throw new Error('Ověření zápisu selhalo');
            if(recovery){try{const parts=recoveryPath.split('/'),name=parts.pop();await (await directoryHandle(parts.join('/'))).removeEntry(name);}catch{addLog('Ochranná kopie zůstala v '+recoveryPath,'info');}}
            return checked;
        }catch(e){
            if(recovery){
                try{await rawDiskWrite(handle,await recovery.getFile());auditCache.delete(path);addLog('Původní soubor obnoven; ochranná kopie: '+recoveryPath,'warn');}
                catch(restore){addLog('Obnov soubor z '+recoveryPath+': '+restore.message,'error');}
            }
            throw e;
        }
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
        const record=activePriorRecord||activePost?.record;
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
        } else {
            // A recorded browser download is never assumed to exist at the expected relative path.
            info=await checkDisk(STATE.baseFolder+'/'+prior.path,prior);
            if(!info)return null;
        }
        run.reused++;
        const r={...prior,...info,done:true,integrity:'ok',archived:false};
        if(activePost){for(const k of Object.keys(activePost.files))if(k!==key&&activePost.files[k].path===r.path)delete activePost.files[k];activePost.files[key]=r;clearPostFailure(activeScope,activePostId,key);checkpoint();}
        updateHUDStats();
        return r;
    }
    async function saveArchiveBlob(blob,path,allowStopped=false){
        if(!blob?.size)return {ok:false,error:'Prázdný soubor'};
        if(!validPath(path))return {ok:false,error:'Neplatná relativní cesta: '+path,permanent:true};
        if(!allowStopped&&STATE.isRunning&&!await canContinue())return {ok:false,error:'Přerušeno',permanent:true};
        if(driveEnabled()){
            // A failed resumable upload must not replace a verified media file. New differing media gets a new sibling path.
            let actualPath=path;
            const fixed=allowStopped||/\/(?:catalog|gallery)\.json$|(?:^|\/)gallery\.html$|^Patreon-gallery\.html$/.test(path);
            if(!fixed){
                const prior=await checkDrive(path,{}),sha=await hashBlob(blob);
                if(prior&&sha&&prior.sha256===sha&&prior.size===blob.size)return {ok:true,...prior,actualPath:path};
                if(prior){const dot=path.lastIndexOf('.'),slash=path.lastIndexOf('/'),suffix='-rev-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,6);actualPath=dot>slash?path.slice(0,dot)+suffix+path.slice(dot):path+suffix;}
            }
            const result=await writeDrive(actualPath,blob,allowStopped);
            return {ok:true,...result,actualPath};
        }
        if(!rootHandle)return {ok:false,error:'Kořenový adresář není vybrán. Nic nebylo uloženo do Downloads.',permanent:true};
        try{
            const result=await writeDisk(path,blob);
            run.bytes+=blob.size;
            return {ok:true,...result,actualPath:path};
        }catch(e){
            const lost=['NotAllowedError','SecurityError'].includes(e?.name);
            const error='Lokální zápis '+path+': '+e.message;
            if(lost){
                rootHandle=null;rootNeedsPermission=true;displayRoot();
                if(STATE.isRunning){STATE.shouldStop=true;runAbort?.abort();}
                addLog(error,'error');
            }
            return {ok:false,error,permanent:true};
        }
    }
    function nativePatreonAttachment(url){
        try{
            const u=new URL(url);
            return /(^|\.)patreon\.com$/i.test(u.hostname)&&u.pathname==='/file';
        }catch{return false;}
    }
    function trustedPatreonURL(raw){
        try{const u=new URL(String(raw));return u.protocol==='https:'&&!u.port&&!u.username&&!u.password&&/(^|\.)(patreon\.com|patreonusercontent\.com)$/i.test(u.hostname);}catch{return false;}
    }
    function publicHttpsURL(raw){
        try{
            const u=new URL(String(raw));const host=u.hostname.toLowerCase().replace(/\.$/,'');
            if(u.protocol!=='https:'||u.port||u.username||u.password||!host.includes('.')||/^(?:localhost|\[|\d+\.\d+\.\d+\.\d+$)/i.test(host)||/\.(?:local|localhost|internal|lan|home|test|invalid)$/i.test(host))return null;
            if(/\/(?:logout|signout|unsubscribe|delete|remove|revoke|oauth|authorize|login|account|settings)(?:\/|$)/i.test(u.pathname))return null;
            return u;
        }catch{return null;}
    }
    function externalAllowed(url,promptUser=true){
        if(trustedPatreonURL(url))return true;
        if(!publicHttpsURL(url)||settings.externalLinks==='off')return false;
        if(settings.externalLinks==='allow')return true;
        if(!promptUser)return externalApproved!==false;
        if(externalApproved===null)externalApproved=confirm('Povolit pro tuto relaci veřejné externí HTTPS odkazy bez cookies a bez automatického přesměrování? Patreon a jeho CDN zůstávají povolené.');
        return externalApproved;
    }
    async function sniffBlob(blob){
        if(!blob?.size)return {kind:'empty',ext:''};
        const b=new Uint8Array(await blob.slice(0,512).arrayBuffer()),ascii=String.fromCharCode(...b),at=(...v)=>v.every((x,i)=>b[i]===x),prefix=(x)=>ascii.startsWith(x);
        const clean=ascii.replace(/^\xEF\xBB\xBF/,'').trimStart();
        if(/^<(?:!doctype\s+html|html|head|body|script)\b/i.test(clean))return {kind:'html',ext:'html'};
        if(at(0xff,0xd8,0xff))return {kind:'image',ext:'jpg'};
        if(at(137,80,78,71,13,10,26,10))return {kind:'image',ext:'png'};
        if(prefix('GIF87a')||prefix('GIF89a'))return {kind:'image',ext:'gif'};
        if(prefix('RIFF')&&ascii.slice(8,12)==='WEBP')return {kind:'image',ext:'webp'};
        if(ascii.slice(4,8)==='ftyp'&&/avif|avis/.test(ascii.slice(8,40)))return {kind:'image',ext:'avif'};
        if(prefix('BM'))return {kind:'image',ext:'bmp'};
        if(at(73,73,42,0)||at(77,77,0,42))return {kind:'image',ext:'tiff'};
        if(prefix('%PDF-'))return {kind:'document',ext:'pdf'};
        if(/^\{\\rtf\d/i.test(clean))return {kind:'document',ext:'rtf'};
        if(at(80,75,3,4)||at(80,75,5,6)||at(80,75,7,8))return {kind:'container',ext:'zip'};
        if(at(0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1))return {kind:'container',ext:'ole'};
        if(prefix('Rar!'))return {kind:'container',ext:'rar'};
        if(at(0x37,0x7a,0xbc,0xaf,0x27,0x1c))return {kind:'container',ext:'7z'};
        if(at(31,139))return {kind:'container',ext:'gz'};
        if(prefix('RIFF')&&ascii.slice(8,12)==='WAVE')return {kind:'audio',ext:'wav'};
        if(prefix('fLaC'))return {kind:'audio',ext:'flac'};
        if(prefix('OggS'))return {kind:'audio',ext:'ogg'};
        if(prefix('ID3')||b[0]===255&&(b[1]&224)===224)return {kind:'audio',ext:'mp3'};
        if(ascii.slice(4,8)==='ftyp')return {kind:'media',ext:'mp4'};
        if(at(0x1a,0x45,0xdf,0xa3))return {kind:'media',ext:'webm'};
        if(at(77,90)||at(0x7f,69,76,70))return {kind:'executable',ext:''};
        return {kind:'unknown',ext:''};
    }
    async function verifyAttachmentBlob(blob,name,headers=''){
        if(!blob?.size)throw new Error('Server vrátil prázdný soubor');
        const mime=(headers.match(/^content-type:\s*([^;\r\n]+)/im)?.[1]||blob.type||'').trim().toLowerCase();
        const actual=await sniffBlob(blob),ext=String(name).split('.').pop().toLowerCase();
        if(actual.kind==='html'||/^(text\/html|application\/xhtml\+xml)$/.test(mime))throw new Error('Server vrátil HTML namísto přílohy.');
        if(actual.kind==='executable'||/^(exe|msi|bat|cmd|ps1|vbs|scr|com|dll|js|jar|apk|hta|lnk)$/i.test(ext))throw statusError('EXTERNAL_BLOCKED','Spustitelný soubor není automaticky archivován.');
        const expected={rtf:['rtf'],pdf:['pdf'],jpg:['jpg'],jpeg:['jpg'],png:['png'],gif:['gif'],webp:['webp'],avif:['avif'],bmp:['bmp'],tif:['tiff'],tiff:['tiff'],zip:['zip'],docx:['zip'],xlsx:['zip'],pptx:['zip'],odt:['zip'],ods:['zip'],epub:['zip'],doc:['ole'],xls:['ole'],ppt:['ole'],rar:['rar'], '7z':['7z'],gz:['gz'],mp3:['mp3'],wav:['wav'],flac:['flac'],ogg:['ogg'],ogv:['ogg'],mp4:['mp4'],m4a:['mp4'],m4v:['mp4'],mov:['mp4'],mkv:['webm'],webm:['webm']};
        if(expected[ext]&&!expected[ext].includes(actual.ext))throw new Error('Formát neodpovídá příponě .'+ext+' (zjištěno '+(actual.ext||'neznámý formát')+').');
        if(!['json','txt','csv','xml'].includes(ext)&&/application\/json/.test(mime)&&actual.kind==='unknown')throw new Error('Server vrátil JSON místo souboru.');
        return actual;
    }
    async function fetchAttachment(url){
        try{return await requestLinked(url);}
        catch(e){
            if(!nativePatreonAttachment(url)||isAbort(e)||e?.status===429||e?.code==='EXTERNAL_BLOCKED')throw e;
            try{
                const r=await controlledFetch(url,{credentials:'include',pdlResponse:'blob'});
                if(!trustedPatreonURL(r.response.url))throw new Error('Přesměrování mimo Patreon odmítnuto.');
                return {response:r.body,responseHeaders:[...r.response.headers].map(([k,v])=>k+': '+v).join('\r\n'),finalUrl:r.response.url};
            }catch(f){if(isAbort(f))throw f;throw Object.assign(new Error('GM XHR: '+e.message+'; fetch: '+f.message),{status:f.status||e.status,code:f.code||e.code,retryAfter:f.retryAfter||e.retryAfter});}
        }
    }
    async function transferAttachment(att,path){
        const urls=[...new Set([att.fallback,att.url,...(att.candidates||[])].filter(Boolean))];
        let last=null;
        for(let attempt=0;attempt<=settings.retries;attempt++){
            for(const url of urls){
                if(!await canContinue())throw stopError();
                try{
                    const res=await fetchAttachment(url);
                    await verifyAttachmentBlob(res.response,att.name,res.responseHeaders||'');
                    const result=await saveArchiveBlob(res.response,path);
                    if(result.ok){addLog('Příloha uložena: '+att.name+' ('+res.response.size+' B).','success');return {...result,url};}
                    if(result.permanent)return result;
                    last=new Error(result.error||'Uložení selhalo');
                }catch(e){if(isAbort(e)||e.code==='EXTERNAL_BLOCKED')throw e;last=e;addLog('Příloha '+att.name+': '+e.message,'warn');if(e.status===429)break;}
            }
            if(last?.status===403||last?.status===404)break; // refresh the detail instead of retrying an expired URL
            if(attempt<settings.retries&&!STATE.shouldStop)await retryWait(last,attempt);
        }
        throw last||new Error('Žádná dostupná varianta přílohy');
    }
    async function archiveTransfer(urls,path,kind){
        let last=null;
        for(let attempt=0;attempt<=settings.retries;attempt++){
            for(const url of [...new Set(urls.filter(Boolean))]){
                if(!await canContinue())throw stopError();
                try{
                    const r=await requestLinked(url),blob=r.response;
                    if(!await canContinue())throw stopError();
                    const actual=await sniffBlob(blob);
                    if(kind==='image'&&actual.kind!=='image')throw new Error('Odpověď není platný obrázek ('+(actual.ext||'neznámý formát')+').');
                    if(actual.kind==='empty'||actual.kind==='html'&&kind!=='page')throw new Error('Neočekávaná odpověď: '+actual.kind);
                    const adjusted=kind==='image'&&actual.ext?path.replace(/\.[^.\/]+$/,'.'+actual.ext):path;
                    const written=await saveArchiveBlob(blob,adjusted);
                    if(written.ok)return {...written,url,actualPath:written.actualPath||adjusted};
                    if(written.permanent)return written;
                    last=new Error(written.error||'Uložení selhalo');
                }catch(e){if(isAbort(e)||e.code==='EXTERNAL_BLOCKED')throw e;last=e;addLog('Přenos: '+e.message,'warn');if(e.status===429)break;}
            }
            if(last?.status===403||last?.status===404)break;
            if(attempt<settings.retries&&!STATE.shouldStop)await retryWait(last,attempt);
        }
        return {ok:false,error:last?.message||'Přenos selhal',status:last?.status};
    }
    function logFile(key,path,record,result) {
        if (!activePost) return;
        for(const k of Object.keys(activePost.files))if(k!==key&&activePost.files[k].path===path)delete activePost.files[k];
        const previous=activePost.files[key];if(previous?.path&&previous.path!==path&&previous.done){activePost.fileVersions||=[];activePost.fileVersions.push({...previous,archived:true});}
        activePost.files[key] = {path,record,done:true,size:result.size??null,sha256:result.sha256??null,lastModified:result.lastModified??null,verified:result.verified||'size',...(result.driveId?{driveId:result.driveId}:{})};
        clearPostFailure(activeScope,activePostId,key);checkpoint();
    }
    function downloadMetrics(){
        const now=Date.now(),paused=run.pausedAt?now-run.pausedAt:0;
        const elapsed=Math.max(0,(now-run.started)/1000);
        const transferSeconds=run.transferStarted?Math.max(.001,(now-run.transferStarted-run.pausedMs-paused)/1000):0;
        const rate=transferSeconds?Math.max(0,run.bytes-(run.transferBaseline||0)+run.inflight)/transferSeconds:0;
        const remaining=run.phase==='transfer'&&run.finished?transferSeconds/run.finished*Math.max(0,run.known-run.finished):null;
        const fmt=t=>Math.floor(t/3600)+':'+String(Math.floor(t/60)%60).padStart(2,'0')+':'+String(Math.floor(t)%60).padStart(2,'0');
        const mb=n=>(n/1048576).toFixed(1)+' MB';
        publishSessionMetric(rate,now);
        updateSessionsPanel();
        const el=document.getElementById('pdl-metrics');
        if(el)el.textContent=(run.phase==='discovery'?'Index: '+run.known+' nalezeno':run.phase==='audit'?'Kontrola archivu':run.finished+'/'+run.known+' příspěvků')+
            ' | '+run.completed+' hotovo | '+run.skipped+' přeskočeno | '+run.failed+' nedokončeno | '+run.reused+' soub. převzato | '+mb(run.bytes+run.inflight)+' | '+mb(rate)+'/s (průměr) | '+(run.started?fmt(elapsed):'0:00:00')+' | ETA '+(remaining==null?'—':fmt(remaining));
    }
    function publishSessionMetric(rate,now=Date.now()){
        if(!runLease||now-lastMetricAt<1500)return;
        lastMetricAt=now;
        GM_setValue(METRIC_PREFIX+runLease.slot,{id:runLease.id,at:now,phase:STATE.isPaused?'paused':run.phase,finished:run.finished,known:run.known,rate:STATE.isPaused?0:rate});
    }
    async function updateSessionsPanel(force=false){
        const el=document.getElementById('pdl-sessions');if(!el||!navigator.locks?.query||sessionPanelBusy)return;
        const now=Date.now();if(!force&&now-lastPanelAt<3000)return;lastPanelAt=now;sessionPanelBusy=true;
        try{
            const active=await heldRuns(),limit=parallelLimit();let total=0;
            const lines=active.map(d=>{
                const m=GM_getValue(METRIC_PREFIX+d.slot,null),valid=m?.id===d.id,stale=!valid||now-m.at>15000;
                if(valid&&!stale&&Number.isFinite(m.rate))total+=Math.max(0,m.rate);
                return d.creator+' – '+(!valid?'připravuji':stale?'stav neaktualizován (karta může být uspaná)':m.phase==='paused'?'pozastaveno':m.phase==='discovery'?'načítám seznam':m.phase==='audit'?'kontrola archivu':m.finished+'/'+m.known+' příspěvků')+(d.id===SESSION_ID?' (tato karta)':'');
            });
            el.textContent='Aktivní galerie: '+active.length+'/'+limit+' · '+(total/1048576).toFixed(1)+' MB/s (součet průměrů)'+(lines.length?'\n'+lines.join('\n'):'');
            const input=document.getElementById('pdl-parallel-limit');if(input&&document.activeElement!==input)input.value=String(limit);
        }catch{el.textContent='Přehled souběhu není dostupný.';}
        finally{sessionPanelBusy=false;}
    }
    function matchFilters(title,tags,date){
        const query=settings.keyword.trim().toLowerCase(),tag=settings.tagFilter.trim().toLowerCase();
        if(query&&!String(title).toLowerCase().includes(query))return false;
        if(tag&&!(tags||[]).some(t=>t.toLowerCase().includes(tag)))return false;
        if(settings.dateFrom||settings.dateTo){
            if(!/^\d{4}-\d{2}-\d{2}$/.test(date))return false;
            if(settings.dateFrom&&date<settings.dateFrom)return false;
            if(settings.dateTo&&date>settings.dateTo)return false;
        }
        return true;
    }
    function normalizedDate(raw){
        const value=String(raw||'').trim();
        if(!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value))return '';
        if(!Number.isFinite(Date.parse(value)))return '';
        if(value.length===10){const check=new Date(value+'T00:00:00Z').toISOString().slice(0,10);return check===value?value:'';}
        if(!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value))return '';
        return new Date(value).toISOString();
    }
    function compareId(a,b){
        const x=String(a||''),y=String(b||'');return x.length-y.length||x.localeCompare(y);
    }
    function orderPosts(posts,order=settings.order){
        const oldest=order==='oldest';
        return [...posts].sort((a,b)=>{
            const x=normalizedDate(a.publishedAt||a.dateIso||a.date),y=normalizedDate(b.publishedAt||b.dateIso||b.date);
            if(!x!==!y)return x?-1:1;
            const byDate=x&&y?Date.parse(x)-Date.parse(y):0;
            return (oldest?1:-1)*(byDate||compareId(a.id,b.id));
        });
    }
    function publishedFromDoc(doc,html=''){
        const candidate=doc.querySelector('meta[property="article:published_time"],meta[itemprop="datePublished"]')?.content||
            doc.querySelector('[data-tag="post-published-at"] time[datetime], time[itemprop="datePublished"][datetime], article time[datetime]')?.getAttribute('datetime')||
            doc.querySelector('[data-tag="post-published-at"][datetime]')?.getAttribute('datetime');
        if(normalizedDate(candidate))return normalizedDate(candidate);
        const match=String(html).replace(/\\+"/g,'"').match(/"published_at"\s*:\s*"([^"]+)"/);
        return normalizedDate(match?.[1]);
    }
    async function waitCancelable(ms){
        const end=Date.now()+Math.max(0,ms);
        if(STATE.isRunning&&!await canContinue())throw stopError();
        if(Date.now()<end)await deadlineSleep(end-Date.now(),STATE.isRunning?runAbort?.signal:null);
        if(STATE.isRunning&&!await canContinue())throw stopError();
    }
    function retryAfterMs(value){
        if(!value)return 0;const n=Number(value);
        return Number.isFinite(n)&&n>=0?n*1000:Math.max(0,Date.parse(value)-Date.now())||0;
    }
    function sharedRateDeadline(){
        let deadline=nextNetworkAt;
        for(let i=0;i<=MAX_PARALLEL;i++)deadline=Math.max(deadline,Number(GM_getValue(RATE_PREFIX+i,0))||0);
        return deadline;
    }
    function publishRateDeadline(deadline){
        const key=RATE_PREFIX+(runLease?.slot||0);
        nextNetworkAt=Math.max(nextNetworkAt,deadline);
        GM_setValue(key,Math.max(Number(GM_getValue(key,0))||0,deadline));
    }
    function httpFailure(status,headers){
        const after=typeof headers?.get==='function'?headers.get('Retry-After'):String(headers||'').match(/^retry-after:\s*([^\r\n]+)/im)?.[1];
        const e=statusError(status===429?'RATE':status===401?'AUTH':status===404||status===410?'UNAVAILABLE':'HTTP','HTTP '+status,status);
        e.retryAfter=retryAfterMs(after);
        if(status===429||status===503&&e.retryAfter){const delay=e.retryAfter||10000;publishRateDeadline(Date.now()+delay);}
        return e;
    }
    async function networkGate(){
        for(;;){
            const delay=sharedRateDeadline()-Date.now();
            if(delay<=0)return;
            if(delay>300000)throw statusError('RATE','Server požaduje delší prodlevu; položka zůstává ve frontě.',429);
            addLog('Společné omezení serveru: čekám '+Math.ceil(delay/1000)+' s.','warn');
            await waitCancelable(delay);
        }
    }
    async function retryWait(error,attempt){
        if(isAbort(error))throw stopError();
        if(error?.retryAfter>300000)throw statusError('RATE','Server požaduje čekání delší než 5 minut; pokračuj později.',429);
        run.retries++;
        await waitCancelable(Math.max(error?.retryAfter||0,1000*2**attempt)+Math.random()*200);
    }
    async function controlledFetch(url,options={},timeout=60000){
        if(STATE.isRunning&&!await canContinue())throw stopError();
        await networkGate();
        const ctrl=new AbortController(),parent=runAbort?.signal;
        const abort=()=>ctrl.abort();
        if(parent?.aborted)throw stopError();
        parent?.addEventListener('abort',abort,{once:true});pendingFetches.add(ctrl);
        const timer=setTimeout(()=>ctrl.abort(),timeout);
        try{
            const res=await fetch(url,{...options,signal:ctrl.signal});
            if(!res.ok)throw httpFailure(res.status,res.headers);
            // Read the body before releasing the timeout/abort registration.
            return {response:res,body:await (options.pdlResponse==='blob'?res.blob():options.pdlResponse==='json'?res.json():res.text())};
        }catch(e){if(parent?.aborted||STATE.shouldStop&&STATE.isRunning)throw stopError();throw e;}
        finally{clearTimeout(timer);pendingFetches.delete(ctrl);parent?.removeEventListener('abort',abort);}
    }
    function backupData() {
        const legacy={};
        if(typeof GM_listValues==='function') for(const k of GM_listValues()) if(/^patreon_(history_|catalog_)/.test(k)) legacy[k]=GM_getValue(k);
        const profiles={};if(typeof GM_listValues==='function')for(const k of GM_listValues())if(k.startsWith(PROFILE_PREFIX))profiles[k.slice(PROFILE_PREFIX.length)]=GM_getValue(k);return {format:'patreon-downloader-backup',schema:2,settings:{...settings},profiles,archive,legacy};
    }
    async function exportBackup() {
        if(STATE.isRunning||galleryBusy||drivePairBusy||destinationLock) return;
        destinationLock=true;
        try{
            if(driveEnabled())await assertDriveReady();
            else await assertLocalReady();
            const out=await saveArchiveText(JSON.stringify(backupData(),null,2),'Patreon-backup-'+new Date().toISOString().slice(0,10)+'.json','application/json',true);
            addLog(out.ok?'Záloha uložena.':'Záloha selhala.',out.ok?'success':'error');
        }catch(e){addLog('Záloha: '+e.message,'error');}
        finally{destinationLock=false;}
    }
    function importBackup(data) {
        if(data?.format!=='patreon-downloader-backup'||data.schema!==2||data.archive?.schema!==2||!data.archive.scopes||typeof data.archive.scopes!=='object') throw new Error('Neplatná záloha');
        for(const [key,scope] of Object.entries(data.archive.scopes)) {
            if(!scope||typeof scope.creator!=='string'||!validPath(scope.folder)||!scope.posts||typeof scope.posts!=='object') continue;
            const destination=scope.target||'local';
            if(!isLocalTarget(destination)&&!/^drive:[\w-]{10,}$/.test(destination))continue;
            const target=scopeFor(scope.creator,scope.folder,destination);
            for(const [id,p] of Object.entries(scope.posts)) {
                if(!/^\d+$/.test(id)||!p||typeof p.files!=='object') continue;
                const safeFiles=Object.fromEntries(Object.entries(p.files).filter(([k,f])=>k!=='__proto__'&&f&&validPath(f.path)));
                const old=target.posts[id];
                target.posts[id]={...p,...old,files:{...safeFiles,...old?.files}};
            }
            target.pending=mergePending(scope.pending,target.pending);
            for(const f of Object.values(scope.failures||{}))if(f&&/^\d+$/.test(String(f.postId))&&typeof f.key==='string')target.failures[f.postId+'|'+f.key]={...f,error:redactLog(f.error)};
            target.catalogDirty=true;
        }
        for(const [k,v] of Object.entries(data.legacy||{})) if(/^patreon_(history_|catalog_)/.test(k)&&Array.isArray(v)) {
            if(k.startsWith('patreon_history_')) GM_setValue(k,[...new Set([...v,...GM_getValue(k,[])])]);
            else GM_setValue(k,[...new Map([...v,...GM_getValue(k,[])].filter(p=>p&&/^\d+$/.test(String(p.id))).map(p=>[String(p.id),p])).values()]);
        }
        for(const k of Object.keys(settings)) if(Object.hasOwn(data.settings||{},k)&&typeof data.settings[k]===typeof settings[k]) settings[k]=data.settings[k];
        settings.retries=Math.min(4,Math.max(0,Number(settings.retries)||0));
        if(!['sync','new','missing','updated','all','current','selected','failed'].includes(settings.mode))settings.mode='sync';
        if(!['legacy','post','year','flat'].includes(settings.layout))settings.layout='legacy';
        if(!['local','drive'].includes(settings.storageTarget))settings.storageTarget='local';
        for(const [creator,value] of Object.entries(data.profiles||{}))if(creator&&creator.length<=150&&value&&typeof value==='object')GM_setValue(PROFILE_PREFIX+creator,normalizeSettings(value));
        saveSettings();persistArchive();
    }

    function saveSettings(){
        if(profileCreator)GM_setValue(PROFILE_PREFIX+profileCreator,{...settings});
        // Global fallback never preserves a custom path or active filters from another author.
        GM_setValue(SETTINGS_KEY,{...settings,customFolder:'',keyword:'',tagFilter:'',dateFrom:'',dateTo:'',selectedIds:''});
    }
    function creatorFromDoc(doc=document,url=location.href){
        try{
            const u=new URL(url,'https://www.patreon.com');
            const parts=u.pathname.split('/').filter(Boolean);
            const reserved=new Set(['cw','c','m','collection','posts','home','messages','settings','notifications','login','signup','membership','explore','search']);
            if(postURL(u.href)){
                const link=doc.querySelector('a[aria-label="Link to creator\'s page"], [data-tag="creator-name"] a[href], a[data-tag="creator-name"]');
                if(link){
                    const p=new URL(link.getAttribute('href')||link.href,u).pathname.split('/').filter(Boolean);
                    const candidate=p.filter(x=>!reserved.has(x.toLowerCase())).at(-1);if(candidate)return sanitizeFileName(candidate);
                }
                const idx=parts.indexOf('posts');if(idx>0){const value=parts[idx-1];if(!reserved.has(value.toLowerCase()))return sanitizeFileName(value);}
                return '';
            }
            const value=parts.find(x=>!reserved.has(x.toLowerCase()));
            if(value)return sanitizeFileName(value);
            const name=doc.querySelector('[data-tag="creator-page-title"],[data-tag="creator-name"]')?.textContent?.trim();
            return name&&!reserved.has(name.toLowerCase())?sanitizeFileName(name):'';
        }catch{return '';}
    }
    const CHECKBOX_IDS={dlImages:'pdl-opt-img',dlAttachments:'pdl-opt-att',dlLinkedPages:'pdl-opt-links',dlPostsHtml:'pdl-opt-post',generateGallery:'pdl-opt-gallery',preferLargeVariants:'pdl-opt-prefer-large'};
    const PROFILE_CONTROLS=['storageTarget','mode','selectedIds','keyword','tagFilter','dateFrom','dateTo','layout','retries','dlAV','centralGallery','compactList','galleryEvery','order','dlComments','externalLinks','delayBetweenPosts','galleryPageSize','notifyDone'];
    function applyProfileControls(){
        for(const [key,id] of Object.entries(CHECKBOX_IDS)){const el=document.getElementById(id);if(el)el.checked=!!settings[key];}
        for(const key of PROFILE_CONTROLS){const el=document.getElementById('pdl-'+key);if(!el)continue;if(el.type==='checkbox')el.checked=settings[key];else el.value=settings[key];}
        const folder=document.getElementById('pdl-folder');if(folder)folder.value=STATE.baseFolder;
        const label=document.getElementById('pdl-profile');if(label)label.textContent=STATE.creatorName?'Autor: '+STATE.creatorName:'Otevři stránku konkrétního autora.';
        displayRoot();
    }
    function getCreatorInfo(){
        const detected=creatorFromDoc();
        if(!detected){STATE.creatorName='';STATE.baseFolder='';return '';}
        if(profileCreator!==detected){
            if(STATE.isRunning)return STATE.creatorName;
            Object.assign(settings,newProfileSettings(detected));profileCreator=detected;
            STATE.creatorName=detected;STATE.baseFolder=safeFolder(settings.customFolder||'Patreon/'+detected);
            applyProfileControls();
        }else{
            STATE.creatorName=detected;
            STATE.baseFolder=safeFolder(settings.customFolder||'Patreon/'+detected);
        }
        return STATE.creatorName;
    }
    function getHistoryStorageKey() {
        return 'patreon_history_25:'+archiveTarget()+'|'+STATE.baseFolder+'|'+(STATE.creatorName||'default');
    }

    function loadDownloadedHistory() {
        const hist = GM_getValue(getHistoryStorageKey(), []);
        return new Set(hist.map(String));
    }

    function saveToDownloadedHistory(postId) {
        const set=loadDownloadedHistory();set.add(String(postId));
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
    #patreon-dl-hud .pdl-section{background:#1a1b20;border:1px solid #262830;border-radius:8px;padding:8px}
    #patreon-dl-hud .pdl-section summary{cursor:pointer;font-size:12px;font-weight:650;margin-bottom:6px;color:#e5e7eb}
    #patreon-dl-hud .pdl-section:not([open]) summary{margin-bottom:0}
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
                <div id="pdl-profile" style="color:#9ca3af;font-size:12px">${escapeHtml(STATE.creatorName||'Otevři konkrétního autora')}</div>
                <details open class="pdl-section"><summary>Obsah archivu</summary>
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

                </details>
                <details open class="pdl-section"><summary>Cílové úložiště</summary>
                <div class="pdl-input-group">
                    <label>Umístění uvnitř cílové složky:</label>
                    <input type="text" class="pdl-input" id="pdl-folder" value="${escapeHtml(STATE.baseFolder)}">
                </div>

                <div class="pdl-input-group">
                    <label>Cíl archivace</label>
                    <select class="pdl-input" id="pdl-storageTarget"><option value="local">Lokální složka (přímý zápis)</option><option value="drive">Google Disk (online)</option></select>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-drive-pair" hidden>Spárovat Google Disk (1 kód)</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-drive-test" hidden>Ověřit připojení</button>
                    <span id="pdl-drive-status" hidden style="font-size:12px;line-height:1.4;color:#9ca3af;overflow-wrap:anywhere" role="status"></span>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-drive-unpair" hidden>Zrušit párování</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-drive-open" hidden>Otevřít složku na Disku</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-drive-catalog" hidden>Online katalog příspěvků</button>
                    <a id="pdl-drive-help" href="https://github.com/Kamdar-Wolf/Script/tree/main/Patreon-Drive" target="_blank" rel="noopener noreferrer" hidden style="color:#9ca3af;font-size:12px">Návod k jednorázovému připojení</a>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-pick-root">Vybrat kořenový adresář</button>
                    <span id="pdl-root-info" style="font-size:11px;color:#9ca3af;overflow-wrap:anywhere" role="status">Vyber kořen a povol zápis.</span>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-clear-root">Odebrat výběr složky</button>
                    </div></details><details open class="pdl-section"><summary>Pořadí a režim archivace</summary><div class="pdl-input-group"><label>Pořadí stahování</label><select class="pdl-input" id="pdl-order"><option value="newest">Nejnovější → nejstarší</option><option value="oldest">Nejstarší → nejnovější</option></select><label>Režim archivace</label>
                    <select class="pdl-input" id="pdl-mode">
                        <option value="sync">Synchronizovat nové, změny a chybějící</option>
                        <option value="new">Pouze nové (podle historie)</option>
                        <option value="missing">Doplnit chybějící</option>
                        <option value="updated">Zkontrolovat změny příspěvků</option>
                        <option value="all">Znovu stáhnout vše</option>
                        <option value="current">Pouze aktuální příspěvek</option>
                        <option value="selected">Vybrané ID / odkazy</option><option value="failed">Opakovat chybné / nedokončené</option>
                    </select>
                    <textarea id="pdl-selectedIds" class="pdl-input" placeholder="ID nebo adresy příspěvků (režim Vybrané)"></textarea>
                    <input id="pdl-keyword" class="pdl-input" placeholder="Název obsahuje…">
                    <input id="pdl-tagFilter" class="pdl-input" placeholder="Tag / kolekce obsahuje…">
                    <label>Datum od – do (volitelné)</label>
                    <div style="display:flex;gap:4px"><input type="date" id="pdl-dateFrom" class="pdl-input" style="min-width:0;width:50%"><input type="date" id="pdl-dateTo" class="pdl-input" style="min-width:0;width:50%"></div>
                    </div></details><details class="pdl-section"><summary>Pokročilé nastavení</summary><div class="pdl-input-group"><label>Struktura nových souborů</label>
                    <select id="pdl-layout" class="pdl-input"><option value="legacy">Původní (podle typu)</option><option value="post">Každý příspěvek zvlášť</option><option value="year">Podle roku a typu</option><option value="flat">Vše v jedné složce</option></select>
                    <label>Opakování přenosu</label><input id="pdl-retries" class="pdl-input" type="number" min="0" max="4"><label>Prodleva mezi příspěvky (s)</label><input id="pdl-delayBetweenPosts" class="pdl-input" type="number" min="0.5" max="60" step="0.5"><label>Externí odkazy</label><select id="pdl-externalLinks" class="pdl-input"><option value="ask">Povolit až po potvrzení (mimo Patreon)</option><option value="off">Pouze Patreon a jeho CDN</option><option value="allow">HTTPS odkazy (bez přihlášení)</option></select><label class="pdl-checkbox-label"><input id="pdl-dlComments" type="checkbox"> Komentáře včetně dostupných dalších stránek</label><label class="pdl-checkbox-label"><input id="pdl-notifyDone" type="checkbox"> Upozornit na dokončení archivace</label><label>Počet položek galerie na stránku</label><input id="pdl-galleryPageSize" class="pdl-input" type="number" min="0" max="500" title="0 = všechny příspěvky; 10–500 = počet na stránku">
                    <label class="pdl-checkbox-label"><input id="pdl-dlAV" type="checkbox"> Video a audio (přímé soubory)</label>
                    <label>Průběžná galerie – po kolika příspěvcích</label><input id="pdl-galleryEvery" class="pdl-input" type="number" min="1" max="100">
                    <label class="pdl-checkbox-label"><input id="pdl-centralGallery" type="checkbox"> Centrální galerie všech autorů</label>
                    <label class="pdl-checkbox-label"><input id="pdl-compactList" type="checkbox"> Odlehčený výpis (jen názvy a datumy)</label>
                </div>
                </details><div class="pdl-actions">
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
                <details class="pdl-section"><summary>Souběžná stahování</summary><div id="pdl-sessions" style="font-size:11px;white-space:pre-line;color:#b9c1cd"></div><label>Společný limit galerií (1–6)</label><input id="pdl-parallel-limit" class="pdl-input" type="number" min="1" max="6" step="1"><button class="pdl-btn pdl-btn-secondary" id="pdl-sessions-refresh">Obnovit přehled</button></details>
                <div class="pdl-actions">
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-audit">Hloubková kontrola</button><button class="pdl-btn pdl-btn-secondary" id="pdl-failures">Chyby a fronta</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-gallery-now">Uložit galerii nyní</button><button class="pdl-btn pdl-btn-secondary" id="pdl-rebuild-html">Přegenerovat HTML archiv</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-log-open">Celý log</button>
                    <button class="pdl-btn pdl-btn-secondary" id="pdl-log-copy">Kopírovat log</button>
                </div>
                <div class="pdl-logs" id="pdl-logs">
                    <div class="pdl-log-line pdl-log-info">[Systém] Skript připraven (v2.7.0). Klikněte na Spustit.</div>
                </div>
            </div>
        `;

        document.body.appendChild(hudEl);
        bindHUDEvents();installLifecycle();updateSessionsPanel(true);
        setInterval(()=>{if(!document.hidden)updateSessionsPanel();},5000);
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
        resetHistBtn.addEventListener('click',()=>{if(!STATE.isRunning&&!destinationLock&&!galleryBusy&&!drivePairBusy)lockedArchive(async()=>{if(driveEnabled())await assertDriveReady();else await assertLocalReady();clearDownloadedHistory();});});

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
            if(STATE.isRunning||destinationLock||galleryBusy){e.target.value=STATE.baseFolder;return;}
            settings.customFolder = e.target.value.trim();
            saveSettings();
            getCreatorInfo();
            displayRoot();
        });

        for(const key of PROFILE_CONTROLS) {
            const el=document.getElementById('pdl-'+key);
            if(el.type==='checkbox') el.checked=settings[key]; else el.value=settings[key];
            el.addEventListener('change',()=>{if(STATE.isRunning||galleryBusy||drivePairBusy||destinationLock){if(el.type==='checkbox')el.checked=settings[key];else el.value=settings[key];return;}settings[key]=el.type==='checkbox'?el.checked:el.type==='number'?Number(el.value):el.value;Object.assign(settings,normalizeSettings(settings));saveSettings();if(key==='compactList')configureCompact();if(key==='storageTarget')displayRoot();});
        }
        const parallelInput=document.getElementById('pdl-parallel-limit');parallelInput.value=String(parallelLimit());parallelInput.onchange=()=>{GM_setValue(LIMIT_KEY,Math.max(1,Math.min(MAX_PARALLEL,Math.floor(Number(parallelInput.value))||3)));updateSessionsPanel(true);};
        document.getElementById('pdl-sessions-refresh').onclick=()=>updateSessionsPanel(true);
        document.getElementById('pdl-drive-pair').onclick=pairGoogleDrive;
        document.getElementById('pdl-drive-test').onclick=testGoogleDrive;
        document.getElementById('pdl-drive-unpair').onclick=()=>{
            if(STATE.isRunning||galleryBusy||drivePairBusy||destinationLock||!confirm('Zrušit uložené párování? Soubory na Disku zůstanou.'))return;
            GM_setValue(DRIVE_PAIR_KEY,null);drivePair=null;driveConnectionStatus='';displayRoot();addLog('Párování Google Disku odebráno z prohlížeče.','info');
        };
        document.getElementById('pdl-drive-open').onclick=()=>{if(validDrivePair(drivePair))window.open('https://drive.google.com/drive/folders/'+drivePair.rootId,'_blank','noopener,noreferrer');};
        document.getElementById('pdl-drive-catalog').onclick=()=>{if(!driveEnabled()||STATE.isRunning||galleryBusy||drivePairBusy||destinationLock)return;const tab=window.open('about:blank','_blank');if(!tab){addLog('Povol vyskakovací okna pro online galerii.','warn');return;}lockedArchive(()=>openDriveCatalog(tab));};
        document.getElementById('pdl-audit').onclick=()=>lockedArchive(requestArchiveAudit);document.getElementById('pdl-failures').onclick=showFailureQueue;
        displayRoot();
        document.getElementById('pdl-pick-root').onclick=pickArchiveRoot;
        document.getElementById('pdl-clear-root').onclick=async()=>{
            if(STATE.isRunning||driveEnabled()||galleryBusy||destinationLock||drivePairBusy||rootRestoring)return;
            destinationLock=true;
            try{rootHandle=null;rootId='';rootNeedsPermission=false;await storedHandle(null,true);}
            catch{addLog('Kořen odebrán pro tuto stránku; uloženou volbu se nepodařilo vymazat.','warn');}
            finally{destinationLock=false;displayRoot();}
        };
        document.getElementById('pdl-backup').onclick=()=>lockedArchive(exportBackup);
        document.getElementById('pdl-import').onclick=()=>{if(!STATE.isRunning&&!destinationLock&&!galleryBusy&&!drivePairBusy)document.getElementById('pdl-import-file').click();};
        document.getElementById('pdl-import-file').onchange=async e=>{try{if(STATE.isRunning||destinationLock||galleryBusy||drivePairBusy)return;const f=e.target.files[0];if(!f)return;await lockedArchive(async()=>{importBackup(JSON.parse(await f.text()));applyProfileControls();addLog('Záloha sloučena.','success');});}catch(err){addLog('Import: '+err.message,'error');}finally{e.target.value='';}};
        startBtn.disabled=true;
        configureCompact();
        document.getElementById('pdl-gallery-now').onclick=()=>STATE.isRunning?requestGalleryNow():lockedArchive(requestGalleryNow);
        document.getElementById('pdl-rebuild-html').onclick=()=>{if(!STATE.isRunning&&!galleryBusy&&!destinationLock&&!drivePairBusy)lockedArchive(requestHtmlRebuild);};
        document.getElementById('pdl-log-open').onclick=openFullLog;
        document.getElementById('pdl-log-copy').onclick=copyFullLog;
        restoreRoot().finally(()=>{if(!STATE.isRunning)startBtn.disabled=false;});
        let lastLocation=location.href;setInterval(()=>{if(location.href===lastLocation)return;lastLocation=location.href;if(STATE.isRunning){addLog('Změna stránky během archivace; zastavuji, aby se nesmíchali autoři.','warn');stopScraping();return;}if(destinationLock||galleryBusy)return;getCreatorInfo();applyProfileControls();configureCompact();},800);
        startBtn.addEventListener('click', () => {
            if (!STATE.isRunning) {
                if(drivePairBusy||galleryBusy||destinationLock)return;
                startBtn.disabled=true;
                startScraping().catch(err=>{
                    STATE.stats.errors++;addLog(err.message,'error');
                    startBtn.disabled=false;updateHUDStatus('Nelze spustit – zkontroluj log a cílovou složku.');
                });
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

    const sessionLog=['[Systém] Skript připraven (v2.5.0).'];
    function addLog(msg,type='info'){
        const text='['+new Date().toLocaleTimeString()+'] '+redactLog(msg);
        sessionLog.push(text);if(sessionLog.length>30000)sessionLog.splice(0,1000);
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
    // A single deadline, not a series of short chained timers. Worker is optional: CSP or browser
    // policy may block it. Main timer + lifecycle events always remain the fallback.
    let deadlineWorker=null,workerUnavailable=false,deadlineId=0;
    const deadlineWaits=new Map(),pauseWaiters=new Set();
    function stopDeadlineWorker(){
        if(deadlineWorker){deadlineWorker.terminate();deadlineWorker=null;}
    }
    function getDeadlineWorker(){
        if(deadlineWorker||workerUnavailable)return deadlineWorker;
        let url;
        try{
            if(typeof Worker!=='function'||typeof URL.createObjectURL!=='function')return null;
            url=URL.createObjectURL(new Blob(["const timers=new Map();onmessage=e=>{const {id,ms,cancel}=e.data;if(cancel){clearTimeout(timers.get(id));timers.delete(id);return;}timers.set(id,setTimeout(()=>{timers.delete(id);postMessage(id)},ms))}"],{type:'text/javascript'}));
            const w=new Worker(url);deadlineWorker=w;
            w.onmessage=e=>deadlineWaits.get(e.data)?.check();
            w.onerror=e=>{e.preventDefault?.();workerUnavailable=true;stopDeadlineWorker();};
            return w;
        }catch{workerUnavailable=true;return null;}
        finally{if(url)URL.revokeObjectURL(url);}
    }
    function deadlineSleep(ms,signal=null){
        if(signal?.aborted)return Promise.reject(stopError());
        const due=Date.now()+Math.max(0,Number(ms)||0),id=++deadlineId;
        if(due<=Date.now())return Promise.resolve();
        return new Promise((resolve,reject)=>{
            let timer,finished=false;
            const worker=STATE.isRunning?getDeadlineWorker():null;
            const finish=(error=null)=>{
                if(finished)return;finished=true;clearTimeout(timer);deadlineWaits.delete(id);
                signal?.removeEventListener('abort',cancel);
                try{worker?.postMessage({id,cancel:true});}catch{}
                error?reject(error):resolve();
            };
            const cancel=()=>finish(stopError());
            const check=()=>{if(Date.now()>=due)finish();};
            deadlineWaits.set(id,{check});signal?.addEventListener('abort',cancel,{once:true});
            const mainTick=()=>{check();if(!finished)timer=setTimeout(mainTick,Math.max(1,due-Date.now()));};
            timer=setTimeout(mainTick,Math.max(1,due-Date.now()));
            try{worker?.postMessage({id,ms:Math.max(1,due-Date.now())});}catch{}
        });
    }
    function sleep(ms){return deadlineSleep(ms);}
    function wakePauseWaiters(){for(const fn of [...pauseWaiters])fn();}
    function checkDeadlines(){for(const item of [...deadlineWaits.values()])item.check();}
    let hiddenAt=0,lastLifecycleNotice=0;
    function handleLifecycle(){
        checkDeadlines();wakePauseWaiters();
        const now=Date.now();
        if(document.hidden){if(!hiddenAt)hiddenAt=now;return;}
        if(STATE.isRunning&&hiddenAt&&now-hiddenAt>5000&&now-lastLifecycleNotice>5000){
            addLog('Karta opět aktivní po '+Math.round((now-hiddenAt)/1000)+' s. Čekání a uložená fronta pokračují; případné omezení prohlížeče nelze obejít.','info');lastLifecycleNotice=now;
        }
        hiddenAt=0;updateSessionsPanel(true);
    }
    function installLifecycle(){
        document.addEventListener('visibilitychange',handleLifecycle);
        document.addEventListener('freeze',()=>{if(STATE.isRunning){persistArchive();addLog('Prohlížeč uspává kartu; stav je uložen.','warn');}});
        document.addEventListener('resume',handleLifecycle);
        window.addEventListener('pageshow',handleLifecycle);
        window.addEventListener('online',handleLifecycle);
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
    async function saveArchiveText(content,subpath,mime='text/html',allowStopped=false){
        try{return await saveArchiveBlob(new Blob([content],{type:mime}),subpath,allowStopped);}
        catch(e){addLog(e.message,'error');return {ok:false,error:e.message};}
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
            const p={...parsed,title:title||'',date:date||'',publishedAt:normalizedDate(date)};
            const old=unique.get(parsed.id);unique.set(parsed.id,{...old,...p,title:p.title||old?.title||'',date:p.date||old?.date||'',publishedAt:p.publishedAt||old?.publishedAt||''});
        };
        const cards=Array.from(doc.querySelectorAll('[data-tag="post-card"]'));
        for(const card of cards){
            const title=card.querySelector('[data-tag="post-title"]');
            const titleLink=title?.matches?.('a[href]')?title:title?.querySelector('a[href]');
            const date=card.querySelector('[data-tag="post-published-at"]');
            const dateLink=date?.matches?.('a[href]')?date:date?.querySelector('a[href]');
            const href=titleLink?.getAttribute('href')||dateLink?.getAttribute('href');
            if(href){const dt=date?.getAttribute('datetime')||date?.querySelector('time[datetime]')?.getAttribute('datetime')||card.querySelector('time[datetime]')?.getAttribute('datetime')||date?.textContent.trim();add(href,title?.textContent.trim(),dt);}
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
            const publishedAt=normalizedDate(a.published_at);posts.push({...parsed,title:a.title,date:publishedAt.slice(0,10),publishedAt});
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
        const res=await controlledFetch(url,{credentials:'include',headers:{Accept:'application/json'},pdlResponse:'json'},30000);
        return parseIndexPage(res.body,url,campaignId);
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
    async function openLightFeed(force=false){
        if((!force&&!settings.compactList)||!isPostListing()||location.search)return false;
        const id=creatorCampaignId();
        if(!id){addLog('Odlehčený index: ID autora nenalezeno, použiji stránkování výpisu.','warn');return false;}
        try{
            const visible=collectVisiblePosts(),url=apiURL(id),first=await fetchIndexPage(url,id);
            if(STATE.shouldStop)return false;
            if(!first.posts.length||(visible.length&&!first.posts.some(p=>visible.some(v=>v.id===p.id))))throw new Error('Index neodpovídá otevřenému výpisu');
            if(!first.next&&visible.length>first.posts.length)throw new Error('Index neobsahuje všechny načtené položky');
            lightFeed={active:true,campaignId:id,posts:new Map(),next:first.next,seen:new Set([url]),rendered:new Set(),emptyPages:0};
            for(const p of mergePending(visible,first.posts))lightFeed.posts.set(p.id,p);
            if(settings.compactList)renderLightIndex([...lightFeed.posts.values()]);
            addLog('Odlehčený index aktivní – načítám jen názvy, ID a datumy.','success');return true;
        }catch(e){if(isAbort(e))throw e;addLog('Odlehčený index nedostupný: '+e.message+'; použiji běžný výpis.','warn');return false;}
    }
    async function nextLightPage(){
        if(!lightFeed?.active||!lightFeed.next)return false;
        const url=lightFeed.next;
        if(lightFeed.seen.has(url))throw new Error('Opakovaný kurzor indexu');
        const page=await fetchIndexPage(url,lightFeed.campaignId);
        if(STATE.shouldStop)throw stopError();
        lightFeed.seen.add(url);lightFeed.next=page.next;
        const fresh=page.posts.filter(p=>!lightFeed.posts.has(p.id));
        for(const p of mergePending([...lightFeed.posts.values()],page.posts))lightFeed.posts.set(p.id,p);
        if(settings.compactList)renderLightIndex(fresh);
        lightFeed.emptyPages=fresh.length?0:lightFeed.emptyPages+1;
        if(lightFeed.emptyPages>=12&&page.next)throw new Error('Dvanáct stránek bez nových ID');
        return !!fresh.length||!!page.next;
    }
    function getUniquePostsFromPage(){
        if(isPostDetail()){
            const p=postURL(location.href||location.origin+location.pathname);
            return [{...p,title:document.querySelector('[data-tag="post-title"]')?.textContent.trim()||document.title,date:'',publishedAt:publishedFromDoc(document)}];
        }
        if(lightFeed?.active)return markVariants([...lightFeed.posts.values()]);
        return collectVisiblePosts();
    }

    // =========================================================================
    // 6. HLAVNÍ CYKLUS STAHOVÁNÍ
    // =========================================================================
    let lastGalleryAt=0,lastGalleryFinished=-1,lastCatalogAt=0,lastCatalogFinished=-1,galleryRequested=false,galleryBusy=false;
    function putQueue(scope,posts,{replace=false}={}){
        scope.pending=mergePending(replace?[]:scope.pending,posts);scope.catalogDirty=true;persistArchive();
    }
    function showFailureQueue(){
        const current=freshArchive(),scope=current.scopes[archiveTarget()+'|'+STATE.creatorName+'|'+STATE.baseFolder];
        const failures=Object.values(scope?.failures||{}),pending=scope?.pending||[];
        const report=redactLog(['Fronta: '+pending.length+' příspěvků','Chyby: '+failures.length,...failures.map(f=>'['+f.status+'] '+(f.title||f.postId)+' / '+(f.name||f.kind)+' – '+f.error),...pending.map(p=>'Čeká: '+(p.publishedAt||'datum neznámé')+' '+(p.title||p.id))].join('\n'));
        let panel=document.getElementById('pdl-failure-panel');if(panel)panel.remove();
        panel=document.createElement('section');panel.id='pdl-failure-panel';panel.style.cssText='position:fixed;inset:10vh 10vw;z-index:100000001;background:#141518;color:#eee;border:1px solid #444;border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:8px';
        const title=document.createElement('strong');title.textContent='Fronta a neúspěšné soubory';
        const area=document.createElement('textarea');area.value=report;area.readOnly=true;area.style.cssText='flex:1;background:#0e0e11;color:#eee;padding:10px;font:12px monospace';
        const buttons=document.createElement('div');buttons.className='pdl-actions';
        for(const [label,fn] of [['Kopírovat',()=>navigator.clipboard.writeText(report).catch(()=>{area.select();document.execCommand('copy');})],['Opakovat chyby',()=>{if(!STATE.isRunning){settings.mode='failed';saveSettings();applyProfileControls();panel.remove();}}],['Zavřít',()=>panel.remove()]]){const btn=document.createElement('button');btn.className='pdl-btn pdl-btn-secondary';btn.textContent=label;btn.onclick=fn;buttons.append(btn);}
        panel.append(title,area,buttons);document.body.append(panel);
    }
    async function saveGalleryCheckpoint(force=false){
        if(galleryBusy||!activeScope)return;
        const now=Date.now(),interval=Math.min(100,Math.max(1,Number(settings.galleryEvery)||25));
        const catalogDue=force||activeScope.catalogDirty&&(!lastCatalogAt||run.finished-lastCatalogFinished>=interval||now-lastCatalogAt>=300000);
        const galleryDue=(settings.generateGallery||galleryRequested)&&STATE.galleryCatalog.length&&(force||galleryRequested||!lastGalleryAt||run.finished-lastGalleryFinished>=interval||now-lastGalleryAt>=300000);
        if(!catalogDue&&!galleryDue)return;
        galleryBusy=true;
        try{
            if(catalogDue){if(!await saveCatalogCheckpoint(activeScope,force,!driveEnabled()&&STATE.shouldStop))return;lastCatalogAt=Date.now();lastCatalogFinished=run.finished;}
            if(galleryDue&&!STATE.shouldStop){
                if(await generateAndSaveGallery()){lastGalleryAt=Date.now();lastGalleryFinished=run.finished;galleryRequested=false;addLog('Galerie uložena: '+STATE.galleryCatalog.length+' příspěvků.','success');}
            }
        }catch(e){STATE.stats.errors++;addLog('Katalog / galerie: '+e.message,'error');}
        finally{galleryBusy=false;}
    }
    async function requestGalleryNow(){
        if(STATE.isRunning){galleryRequested=true;addLog('Uložení galerie naplánováno po aktuálním příspěvku.','info');return;}
        if(galleryBusy||drivePairBusy||destinationLock)return;
        destinationLock=true;
        try{
            STATE.shouldStop=false;getCreatorInfo();
            if(!STATE.creatorName||!validPath(STATE.baseFolder))throw new Error('Neplatná cílová složka nebo autor.');
            if(driveEnabled())await assertDriveReady();else await assertLocalReady(STATE.baseFolder);
            activeScope=scopeFor(STATE.creatorName,STATE.baseFolder);
            await readScopeCatalog(activeScope);await auditScope(activeScope);
            STATE.galleryCatalog=Object.values(activeScope.posts).map(p=>p.record).filter(Boolean);
            galleryRequested=true;await saveGalleryCheckpoint(true);
        }catch(e){addLog('Galerie: '+e.message,'error');}
        finally{destinationLock=false;}
    }
    function rebuildablePost(entry){
        const p=entry?.record;
        if(!p||typeof p.contentHtml!=='string'||typeof p.title!=='string'||!Array.isArray(p.images)||!Array.isArray(p.attachments)||!Array.isArray(p.tags)||!validPath(p.htmlPostPath)||!p.htmlPostPath.toLowerCase().endsWith('.html'))return false;
        if([...p.images,...p.attachments].some(f=>!f||!validPath(f.relativePath)))return false;
        if((Number(p.commentsCount)||0)>0&&(!Array.isArray(p.comments)||p.comments.length<Number(p.commentsCount)))return false;
        return (Array.isArray(p.comments)&&p.comments.every(c=>c&&typeof c.author==='string'&&typeof c.body==='string'))||!p.commentsText&&!p.commentsCount;
    }
    async function rebuildScopeHtml(scope,onProgress=()=>{}){
        let upgraded=0,skipped=0,failed=0,finished=0;
        const posts=Object.values(scope.posts);
        for(const entry of posts){
            try{
                if(!rebuildablePost(entry)){skipped++;continue;}
                const p=entry.record,oldPath=p.htmlPostPath;
                const pair=Object.entries(entry.files||{}).find(([key,f])=>f?.path===oldPath&&f.done&&f.sha256&&(/^(?:html:|html$|legacy:html|post:)/.test(key)||key==='html'));
                // Only overwrite HTML that still matches the archived bytes. Manual changes and
                // legacy unverified records are deliberately left in place.
                if(!pair){skipped++;continue;}
                const [key,prior]=pair,path=scope.folder+'/'+oldPath;
                const actual=driveEnabled()?await checkDrive(path,{size:prior.size,sha256:prior.sha256}):await checkDisk(path,{size:prior.size,sha256:prior.sha256},true);
                if(!actual){skipped++;continue;}
                const html=buildOfflinePostHtml(p,p.comments||[],entry.files);
                const result=await saveArchiveText(html,path);
                if(!result.ok)throw new Error(result.error||'HTML nebylo uloženo');
                const newPath=result.actualPath?.startsWith(scope.folder+'/')?result.actualPath.slice(scope.folder.length+1):oldPath;
                if(newPath!==oldPath){entry.fileVersions||=[];entry.fileVersions.push({...prior,archived:true});}
                p.htmlPostPath=newPath;entry.files[key]={...prior,path:newPath,done:true,size:result.size,sha256:result.sha256,lastModified:result.lastModified??null,verified:result.verified||'sha256',...(result.driveId?{driveId:result.driveId}:{})};
                entry.files[key].signature=await fingerprint(['html-2.7',driveEnabled()?'drive':'local',entry.fingerprint,p.images.map(x=>x.relativePath),p.attachments.map(x=>x.relativePath),!!p.commentsComplete,driveEnabled()?Object.values(entry.files).filter(f=>f.done&&f.path!==newPath).map(f=>[f.path,f.driveId]).sort():null]);
                scope.catalogDirty=true;entry.updatedAt=new Date().toISOString();
                GM_setValue(scopeStorageKey(archiveKey(scope.creator,scope.folder,scope.target)),scope);
                upgraded++;
            }catch(e){failed++;addLog('Regenerace '+(entry?.record?.title||'příspěvku')+': '+e.message,'warn');}
            finally{finished++;onProgress(finished,posts.length);}
        }
        return {upgraded,skipped,failed};
    }
    async function requestHtmlRebuild(){
        if(STATE.isRunning||galleryBusy||drivePairBusy||destinationLock)return;
        getCreatorInfo();if(!STATE.creatorName||!validPath(STATE.baseFolder))throw new Error('Otevři stránku konkrétního autora.');
        if(!confirm('Přegenerovat ověřené HTML příspěvky a galerii autora '+STATE.creatorName+' z existujícího katalogu? Původní obrázky, přílohy ani videa se nebudou stahovat z Patreonu. Neúplné a ručně změněné HTML soubory zůstanou beze změny.'))return;
        destinationLock=true;STATE.shouldStop=false;
        try{
            if(driveEnabled())await assertDriveReady();else await assertLocalReady(STATE.baseFolder);
            activeScope=scopeFor(STATE.creatorName,STATE.baseFolder);
            await readScopeCatalog(activeScope);
            const summary=await rebuildScopeHtml(activeScope,(n,total)=>updateHUDStatus('Regenerace HTML '+n+' / '+total,total?100*n/total:100));
            await saveCatalogCheckpoint(activeScope,true);
            STATE.galleryCatalog=Object.values(activeScope.posts).map(p=>p.record).filter(Boolean);
            await generateAndSaveGallery();
            const msg='HTML: '+summary.upgraded+' obnoveno, '+summary.skipped+' zachováno, '+summary.failed+' chyb.';
            updateHUDStatus(msg,100);addLog(msg,summary.failed?'warn':'success');
        }finally{destinationLock=false;}
    }
    async function readPostMetadata(post){
        try{
            const r=await controlledFetch(post.url,{credentials:'include'},30000);
            const doc=new DOMParser().parseFromString(r.body,'text/html');
            const date=publishedFromDoc(doc,r.body);
            return {...post,publishedAt:date||post.publishedAt,date:date?date.slice(0,10):post.date,title:post.title||doc.querySelector('[data-tag="post-title"],h1')?.textContent.trim()||''};
        }catch(e){if(isAbort(e))throw e;return post;}
    }
    async function discoverQueue(scope){
        const single=isPostDetail(),selected=settings.mode==='selected',failed=settings.mode==='failed';
        let queue=[];
        function merge(posts){queue=mergePending(queue,posts);run.known=queue.length;putQueue(scope,queue);updateHUDStatus('Načítám seznam: '+queue.length+' příspěvků',0);downloadMetrics();}
        if(settings.mode==='current'&&!single)throw new Error('Otevři konkrétní příspěvek.');
        if(selected){
            for(const t of settings.selectedIds.split(/[\s,;]+/).filter(Boolean)){const id=/^\d+$/.test(t)?t:extractPostId(t);if(id)queue.push({id,url:postURL(t)?.url||'https://www.patreon.com/posts/'+id,title:''});}
            if(!queue.length)throw new Error('Zadej alespoň jedno platné ID příspěvku.');
        }else if(failed){
            queue=mergePending(scope.pending,Object.values(scope.failures||{}).map(f=>({id:f.postId,url:f.url,title:f.title})));
        }else if(single)queue=getUniquePostsFromPage();
        else{
            queue=mergePending(scope.pending,[]);
            scope.discovery={complete:false,order:settings.order,at:new Date().toISOString(),source:'index'};putQueue(scope,queue);
            closeLightIndex();configureCompact();
            let index=false,complete=false;
            try{
                index=await openLightFeed(true);
                if(index){
                    merge(getUniquePostsFromPage());
                    while(lightFeed.next){if(!await canContinue())throw stopError();await nextLightPage();merge(getUniquePostsFromPage());}
                    complete=true;
                }
            }catch(e){if(isAbort(e))throw e;addLog('Index přerušen: '+e.message+'; doplním seznam z běžného výpisu.','warn');closeLightIndex();}
            if(!complete){
                closeLightIndex();configureCompact();merge(collectVisiblePosts());
                let quiet=0,stagnant=0;const observed=new Set(collectVisiblePosts().map(p=>p.id));
                for(let page=0;page<10000;page++){
                    if(!await canContinue())throw stopError();
                    const next=await triggerLoadMore();
                    const visible=collectVisiblePosts(),fresh=visible.filter(p=>!observed.has(p.id));visible.forEach(p=>observed.add(p.id));merge(visible);
                    if(next){quiet=0;stagnant=fresh.length?0:stagnant+1;if(stagnant>=4)throw new Error('Stránkování opakuje již známé karty; úplnost seznamu není ověřena.');}
                    else if(++quiet>=2){
                        const load=document.querySelector('[data-tag*="load-more"]:not([disabled]), [aria-label*="loading posts"], [aria-label*="loading more"]');
                        if(load&&load.offsetParent!==null)throw new Error('Výpis se stále načítá nebo stránkování selhalo; úplné pořadí není ověřeno. Fronta zůstává uložena.');
                        complete=true;break;
                    }
                }
                if(!complete)throw new Error('Dosažen bezpečnostní limit stránkování. Fronta byla uložena; pokračuj po kontrole.');
                addLog('Výpis ukončen po dvou kontrolách bez dalších položek. Úplnost DOM závisí na zobrazení Patreonu.','info');
            }
            scope.discovery={complete:true,order:settings.order,source:index?'index/DOM':'DOM',at:new Date().toISOString()};
        }
        queue=mergePending([],queue);run.known=queue.length;
        // Publication dates from a previous verified record may eliminate repeated metadata requests.
        for(let i=0;i<queue.length;i++){
            if(!await canContinue())throw stopError();
            const p=queue[i],record=scope.posts[p.id]?.record;
            if(!p.publishedAt)p.publishedAt=normalizedDate(record?.publishedAt||record?.dateIso);
            if((!p.publishedAt||p.publishedAt.length===10)&&queue.length>1){
                updateHUDStatus('Ověřuji datumy: '+(i+1)+' / '+queue.length,0);
                queue[i]=await readPostMetadata(p);
                if(i%20===0)putQueue(scope,queue);
                await waitCancelable(250);
            }
        }
        queue=orderPosts(markVariants(queue),settings.order);
        const unknown=queue.filter(p=>!p.publishedAt).length;
        if(unknown)addLog(unknown+' příspěvků nemá ověřitelné datum; budou zpracovány až za datovanými položkami.','warn');
        const dayOnly=queue.filter(p=>p.publishedAt?.length===10).length;if(dayOnly)addLog(dayOnly+' příspěvků má pouze den publikace; shody dne řadím stabilně podle ID.','warn');
        // Persist the complete snapshot without dropping unrelated pending IDs.
        putQueue(scope,queue);
        addLog('Fronta sestavena: '+queue.length+' příspěvků, '+(settings.order==='oldest'?'od nejstaršího':'od nejnovějšího')+'.','success');
        return queue;
    }
    async function startScraping(){
        if(STATE.isRunning||galleryBusy||drivePairBusy||destinationLock||rootRestoring)return;
        let acquired=false,syncTimer=null;
        const initialURL=location.href;
        destinationLock=true;
        try{
            activeScope=null;activePost=null;activePostId='';activePriorRecord=null;
            getCreatorInfo();
            if(!STATE.creatorName||!validPath(STATE.baseFolder))throw new Error('Otevři konkrétního autora a zadej platnou relativní složku.');
            if(settings.dateFrom&&settings.dateTo&&settings.dateFrom>settings.dateTo)throw new Error('Datum od musí být před datem do.');
            if(driveEnabled()){if(!validDrivePair(drivePair))throw new Error('Nejdřív spáruj Google Disk.');}else await assertLocalReady();
            await acquireArchiveLock({creator:STATE.creatorName,folder:STATE.baseFolder,target:archiveTarget()});acquired=true;
            if(driveEnabled())await assertDriveReady();else await assertLocalReady(STATE.baseFolder);
            if(location.href!==initialURL)throw new Error('Během přípravy se změnila stránka. Spusť archivaci znovu u požadovaného autora.');
            STATE.isRunning=true;STATE.isPaused=false;STATE.shouldStop=false;runAbort=new AbortController();externalApproved=null;nextNetworkAt=0;
            destinationLock=false;
            STATE.processedInCurrentSession.clear();Object.keys(STATE.stats).forEach(k=>STATE.stats[k]=0);
            Object.keys(run).forEach(k=>run[k]=k==='sizeUnknown'?false:k==='phase'?'audit':0);run.started=Date.now();
            lastGalleryAt=0;lastGalleryFinished=-1;lastCatalogAt=0;lastCatalogFinished=-1;galleryRequested=false;
            document.getElementById('pdl-btn-start').disabled=true;document.getElementById('pdl-btn-pause').disabled=false;document.getElementById('pdl-btn-stop').disabled=false;
            document.querySelectorAll('#patreon-dl-hud input,#patreon-dl-hud select,#patreon-dl-hud textarea,#pdl-pick-root,#pdl-clear-root,#pdl-drive-pair,#pdl-drive-unpair,#pdl-import,#pdl-backup,#pdl-btn-reset-hist').forEach(el=>el.disabled=true);
            syncTimer=setInterval(downloadMetrics,1000);
            activeScope=scopeFor(STATE.creatorName,STATE.baseFolder);
            if(!driveEnabled()&&GM_getValue(LEGACY_ROOT_KEY,'')===rootId)migrateCatalog(activeScope,GM_getValue('patreon_catalog_'+STATE.creatorName+'_'+STATE.baseFolder,[]));
            updateHUDStatus('Kontroluji archiv…',0);
            await readScopeCatalog(activeScope);await auditScope(activeScope);
            if(STATE.shouldStop)return;
            STATE.galleryCatalog=Object.values(activeScope.posts).map(p=>p.record).filter(Boolean);
            run.phase='discovery';const queue=await discoverQueue(activeScope);
            if(STATE.shouldStop)return;
            run.known=queue.length;
            if(!queue.length){addLog('Žádné odpovídající příspěvky ve frontě.','info');return;}
            await saveGalleryCheckpoint(false);
            run.phase='transfer';run.transferStarted=Date.now();run.transferBaseline=run.bytes;run.pausedMs=0;run.pausedAt=STATE.isPaused?Date.now():0;
            for(const post of queue){
                if(!await canContinue())break;
                if(STATE.processedInCurrentSession.has(post.id))continue;
                STATE.processedInCurrentSession.add(post.id);activePostId=post.id;activePost=null;activePriorRecord=null;
                const entry=activeScope.posts[post.id];
                let remove=false;
                if(post.skipSmall){STATE.stats.skippedSmallVariants++;run.skipped++;remove=true;}
                else if(settings.mode==='new'&&completeForSettings(entry)){STATE.stats.skippedDuplicates++;run.skipped++;remove=true;}
                else{
                    STATE.stats.newPosts++;
                    try{
                        let result=await processPost(post.url,post.id,post);
                        if(result===false&&!STATE.shouldStop&&(settings.retries>0||Object.values(activeScope.failures).some(f=>f.postId===String(post.id)&&[403,404,410].includes(f.httpStatus)))){addLog('Obnovuji detail a podepsané odkazy zbývajících souborů.','warn');await retryWait(null,0);result=await processPost(post.url,post.id,post,true);}
                        if(result===true){run.completed++;saveToDownloadedHistory(post.id);remove=true;}
                        else if(result==='filtered'){run.skipped++;remove=true;}
                        else if(!STATE.shouldStop){run.failed++;addLog('Nedokončený příspěvek zůstává ve frontě.','warn');}
                    }catch(e){
                        if(isAbort(e))break;
                        const status=classifyError(e);run.failed++;STATE.stats.errors++;
                        const current=activeScope.posts[post.id]||={files:{},complete:false};
                        current.record||={id:post.id,url:post.url,title:post.title||'Příspěvek '+post.id,publishedAt:post.publishedAt||'',dateIso:(post.publishedAt||'').slice(0,10),date:(post.publishedAt||'').slice(0,10),tags:[],images:[],attachments:[],htmlPostPath:'',commentsText:''};
                        current.status=status;current.complete=false;current.lastError=redactLog(e.message);current.updatedAt=new Date().toISOString();
                        safePostFailure(activeScope,post,'detail','post',e,status);
                        if(['locked','unavailable'].includes(status))remove=true;
                        addLog('Post '+post.id+' ['+status+']: '+e.message,'error');
                        if(status==='auth'||status==='rate_limited'){addLog('Synchronizace zastavena; nejprve obnov přihlášení nebo vyčkej na server.','warn');STATE.shouldStop=true;}
                    }
                }
                if(remove)activeScope.pending=activeScope.pending.filter(p=>p.id!==post.id);
                activeScope.catalogDirty=true;persistArchive();run.finished++;
                if(!STATE.shouldStop)await saveGalleryCheckpoint();
                updateHUDStats();updateHUDStatus('Zpracováno '+run.finished+' / '+run.known,run.known?100*run.finished/run.known:0);
                if(!STATE.shouldStop)await waitCancelable(Math.max(.5,settings.delayBetweenPosts)*1000);
            }
        }catch(e){
            if(!STATE.isRunning)throw e;
            if(!isAbort(e)){STATE.stats.errors++;addLog(e.message,'error');STATE.shouldStop=true;}
        }finally{
            destinationLock=false;clearInterval(syncTimer);
            try{if(STATE.isRunning)await finishScraping();}finally{stopDeadlineWorker();if(acquired)await releaseArchiveLock();}
        }
    }
    function pauseScraping(){
        STATE.isPaused=true;run.pausedAt=Date.now();
        document.getElementById('pdl-btn-start').disabled=false;document.getElementById('pdl-btn-pause').disabled=true;
        updateHUDStatus('Pozastaveno');addLog('Stahování pozastaveno.','warn');
    }
    function resumeScraping(){
        STATE.isPaused=false;wakePauseWaiters();if(run.pausedAt){run.pausedMs+=Date.now()-run.pausedAt;run.pausedAt=0;}
        document.getElementById('pdl-btn-start').disabled=true;document.getElementById('pdl-btn-pause').disabled=false;
        updateHUDStatus('Pokračuji…');addLog('Stahování obnoveno.','info');
    }
    function stopScraping(){
        STATE.shouldStop=true;STATE.isPaused=false;runAbort?.abort();wakePauseWaiters();
        for(const ctrl of pendingFetches)ctrl.abort();
        try{activeRequest?.abort?.();}catch{}
        updateHUDStatus('Zastavuji proces…');addLog('Zastavování, evidence souborů zůstane uložena.','warn');
    }
    async function finishScraping(){
        try{
            if(activeScope){
                persistArchive();
                if(!STATE.shouldStop)await saveGalleryCheckpoint(true);
                else if(!driveEnabled()&&rootHandle&&activeScope.catalogDirty)await saveCatalogCheckpoint(activeScope,true,true);
            }
        }catch(e){STATE.stats.errors++;addLog('Závěrečný katalog: '+e.message,'error');}
        finally{
            STATE.isRunning=false;STATE.isPaused=false;runAbort=null;activeRequest=null;
            document.querySelectorAll('#patreon-dl-hud input,#patreon-dl-hud select,#patreon-dl-hud textarea,#pdl-pick-root,#pdl-clear-root,#pdl-drive-pair,#pdl-drive-unpair,#pdl-import,#pdl-backup,#pdl-btn-reset-hist').forEach(el=>el.disabled=false);
            document.getElementById('pdl-btn-start').disabled=false;document.getElementById('pdl-btn-pause').disabled=true;document.getElementById('pdl-btn-stop').disabled=true;
            const pending=activeScope?.pending?.length||0,errors=Object.keys(activeScope?.failures||{}).length;
            updateHUDStatus(STATE.shouldStop?'Zastaveno – fronta uložena':!run.known?'Fronta je prázdná':(pending||errors||STATE.stats.errors)?'Dokončeno s výhradami – čeká '+pending+', chyby '+errors:'Hotovo!',STATE.shouldStop?null:run.known?100:0);
            addLog('Dokončeno '+run.completed+'; přeskočeno '+run.skipped+'; nedokončeno '+run.failed+'; čeká '+pending+'; evidované chyby '+errors,errors||STATE.stats.errors?'warn':'success');
            if(settings.notifyDone&&!STATE.shouldStop&&run.known&&typeof GM_notification==='function')try{GM_notification({title:'Patreon Downloader',text:STATE.creatorName+': '+run.completed+' hotovo, '+pending+' čeká, '+errors+' chyb.',timeout:8000});}catch{}
            run.phase='idle';downloadMetrics();
        }
    }

    // =========================================================================
    // 7. Načítání dalších stránek (DOM fallback)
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
            await waitCancelable(500);
            const current=collectVisiblePosts();
            const added=current.filter(p=>!startIds.has(p.id)).length;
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
    function fallbackPostComments(postId, htmlText, doc) {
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

                if(!body||seenBodies.has(cMatch[1]))continue;
                seenBodies.add(cMatch[1]);

                const uidMatch = rels.match(/\\"commenter\\":\{.*?\\"id\\":\\"(\d+)\\"/);
                const uid = uidMatch ? uidMatch[1] : null;

                const author = (uid && usersMap[uid]) ? usersMap[uid].name : 'Uživatel';
                const avatar = (uid && usersMap[uid]) ? usersMap[uid].avatar : '';

                comments.push({id:cMatch[1],author,body,avatar});
            }
        }

        if (doc) {
            const commentRows = doc.querySelectorAll('[data-tag="comment-row"]');
            commentRows.forEach(row => {
                const author = row.querySelector('[data-tag="commenter-name"] span, [data-tag="commenter-name"], button')?.textContent?.trim() || 'Uživatel';
                const bodyEl = row.querySelector('[data-tag="comment-body"] p, [data-tag="comment-body"]');
                const body = bodyEl ? bodyEl.textContent.trim() : '';
                const avatar = row.querySelector('[data-tag="comment-avatar-wrapper"] img, img')?.src || '';
                const key=row.getAttribute('data-comment-id')||author+'|'+body;
                if(body&&!seenBodies.has(key)){
                    seenBodies.add(key);
                    if(!comments.some(c=>c.author===author&&c.body===body))comments.push({author,body,avatar});
                }
            });
        }

        return comments;
    }
    function commentPageURL(raw,base,postId){
        try{const u=new URL(raw,base);return u.origin==='https://www.patreon.com'&&u.pathname==='/api/posts/'+postId+'/comments'?u.href:null;}catch{return null;}
    }
    function parseCommentPage(payload,base,postId){
        if(!Array.isArray(payload?.data))throw new Error('Neplatná odpověď komentářů.');
        const users=new Map((payload.included||[]).filter(x=>x.type==='user').map(x=>[String(x.id),x.attributes||{}]));
        const comments=new Map();
        for(const item of [...payload.data,...(payload.included||[])]){
            if(item?.type!=='comment'||!item.id||typeof item.attributes?.body!=='string')continue;
            const user=users.get(String(item.relationships?.commenter?.data?.id))||{};
            comments.set(String(item.id),{id:String(item.id),author:user.full_name||'Uživatel',body:item.attributes.body,date:normalizedDate(item.attributes.created_at),parentId:String(item.relationships?.parent?.data?.id||'')});
        }
        let next=payload.links?.next;if(next&&typeof next==='object')next=next.href;
        if(!next){const cursor=payload.meta?.pagination?.cursors?.next??payload.meta?.pagination?.next_cursor;if(cursor){const u=new URL(base);u.searchParams.set('page[cursor]',String(cursor));next=u.href;}}
        if(next&&!commentPageURL(next,base,postId))throw new Error('Neplatný kurzor komentářů.');
        return {items:[...comments.values()],next:next?commentPageURL(next,base,postId):null};
    }
    async function extractPostComments(postId,htmlText,doc){
        const map=new Map(),seen=new Set();let next='https://www.patreon.com/api/posts/'+postId+'/comments?include=commenter&page%5Bcount%5D=50',complete=false,reason='';
        try{
            for(let i=0;next&&i<500;i++){
                if(seen.has(next))throw new Error('Opakovaný kurzor komentářů.');seen.add(next);
                let result;
                for(let attempt=0;attempt<=settings.retries;attempt++){
                    try{result=await controlledFetch(next,{credentials:'include',headers:{Accept:'application/json'},pdlResponse:'json'},30000);break;}
                    catch(e){if(isAbort(e)||e.status===401||e.status===403||e.status===404||attempt===settings.retries)throw e;await retryWait(e,attempt);}
                }
                const page=parseCommentPage(result.body,next,postId);for(const item of page.items)map.set(item.id,item);next=page.next;
                if(next)await waitCancelable(250);
            }
            complete=!next;
            if(!complete)reason='Dosažen limit stránek komentářů.';
        }catch(e){if(isAbort(e))throw e;reason=redactLog(e.message);}
        if(!complete){
            for(const item of fallbackPostComments(postId,htmlText,doc)){
                const id=item.id||item.author+'|'+item.body;
                if(!map.has(id)&&!([...map.values()].some(c=>c.author===item.author&&c.body===item.body)))map.set(id,item);
            }
            addLog('Komentáře '+postId+': neúplné ('+(reason||'API nedostupné')+'); zachovávám dostupné.' ,'warn');
        }
        return {items:[...map.values()],complete,reason};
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
            if(!u||(!trustedPatreonURL(u.href)&&!publicHttpsURL(u.href)))return;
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
            if(!u||u.href===httpUrl(base,base)?.href||isContactLink(u,name)||(!trustedPatreonURL(u.href)&&!publicHttpsURL(u.href)))return;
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
        while(STATE.isPaused&&!STATE.shouldStop)await new Promise(resolve=>{const wake=()=>{pauseWaiters.delete(wake);runAbort?.signal.removeEventListener('abort',wake);resolve();};pauseWaiters.add(wake);runAbort?.signal.addEventListener('abort',wake,{once:true});if(!STATE.isPaused||STATE.shouldStop||runAbort?.signal.aborted)wake();});
        return !STATE.shouldStop;
    }

    async function requestLinked(url){
        if(!externalAllowed(url))throw statusError('EXTERNAL_BLOCKED','Externí odkaz není povolen.');
        await networkGate();
        if(!trustedPatreonURL(url)){
            // Browser CORS, HTTPS, no cookies, no redirect, no referrer. Never use privileged GM XHR for arbitrary links.
            const r=await controlledFetch(url,{credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',mode:'cors',pdlResponse:'blob'});
            if(!publicHttpsURL(r.response.url))throw statusError('EXTERNAL_BLOCKED','Nepovolený finální cíl externího odkazu.');
            return {response:r.body,responseHeaders:[...r.response.headers].map(([k,v])=>k+': '+v).join('\r\n'),finalUrl:r.response.url};
        }
        return new Promise((resolve,reject)=>{
            let settled=false,req;
            const finish=(ok,result)=>{if(settled)return;settled=true;run.inflight=0;if(activeRequest===req)activeRequest=null;runAbort?.signal.removeEventListener('abort',cancel);ok?resolve(result):reject(result);};
            const cancel=()=>{try{req?.abort?.();}catch{}finish(false,stopError());};
            if(runAbort?.signal.aborted){cancel();return;}
            try{
                req=GM_xmlhttpRequest({method:'GET',url,anonymous:new URL(url).origin!==location.origin,responseType:'blob',timeout:180000,
                    onprogress:e=>{run.inflight=e.loaded||0;downloadMetrics();},
                    onload:r=>{if(r.status<200||r.status>=300)finish(false,httpFailure(r.status,r.responseHeaders));else if(!trustedPatreonURL(r.finalUrl||url))finish(false,statusError('EXTERNAL_BLOCKED','Přesměrování mimo Patreon/CDN odmítnuto.'));else if(!r.response)finish(false,new Error('Prázdná odpověď'));else finish(true,r);},
                    onerror:e=>finish(false,new Error(transferError(e,'Síťová chyba'))),
                    ontimeout:()=>finish(false,new Error('Časový limit')),onabort:()=>finish(false,stopError())});
                if(!settled){activeRequest=req;runAbort?.signal.addEventListener('abort',cancel,{once:true});}
            }catch(e){finish(false,e);}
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

    async function saveAttachment(att, datePrefix, postId, usedNames, force=false) {
        const key='att:'+stableUrl(att.url,postId);
        const prior=priorFile(key,[stableUrl(att.url,postId)],'attachments');
        const reused=await reuseFile(key,prior,force);
        if(reused?.record){usedNames.add(reused.path.split('/').pop().toLowerCase());return {...reused.record,url:att.url,relativePath:reused.path,reused:true};}
        if(!externalAllowed(att.url,false))return {skipped:true};
        let name = att.name.slice(0, 130) || 'soubor';
        let blob = null, pageHtml = null;
        if (att.kind === 'page') {
            let res;
            for(let attempt=0;attempt<=settings.retries;attempt++){
                if(!await canContinue())return null;
                try{res=await requestLinked(att.url);break;}catch(e){if(attempt===settings.retries||isAbort(e)||e.code==='EXTERNAL_BLOCKED')throw e;await retryWait(e,attempt);}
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
        let relativePath = choosePath('attachments',fileName,postId,datePrefix,prior?.path);
        fileName=relativePath.split('/').pop();
        const path = STATE.baseFolder + '/' + relativePath;
        let result;
        if(pageHtml!==null)result=await saveArchiveText(pageHtml,path);
        else if(blob){await verifyAttachmentBlob(blob,name);result=await saveArchiveBlob(blob,path);}
        else result=await transferAttachment(att,path);
        if(!result.ok)throw new Error(result.error||'Uložení přílohy selhalo');
        if(result.actualPath?.startsWith(STATE.baseFolder+'/'))relativePath=result.actualPath.slice(STATE.baseFolder.length+1);
        fileName=relativePath.split('/').pop();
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


    async function processPost(postUrl,postId,queuePost={},refresh=false){
        const forceAll=settings.mode==='all'&&!refresh;
        addLog('Načítám detail postu: '+postUrl,'info');
        let response;
        for(let attempt=0;attempt<=settings.retries;attempt++){
            if(!await canContinue())throw stopError();
            try{response=await controlledFetch(postUrl,{credentials:'include'},60000);break;}
            catch(e){if(isAbort(e)||[401,403,404,410].includes(e.status)||attempt===settings.retries)throw e;await retryWait(e,attempt);}
        }
        const htmlText=response.body,doc=new DOMParser().parseFromString(htmlText,'text/html');
        const finalURL=response.response.url||postUrl;
        if(!postURL(finalURL)||postURL(finalURL).id!==String(postId))throw statusError('AUTH','Patreon přesměroval mimo požadovaný detail; ověř přihlášení.');
        const creator=creatorFromDoc(doc,postUrl);
        if(creator&&creator.toLowerCase()!==STATE.creatorName.toLowerCase())throw statusError('UNAVAILABLE','Příspěvek patří jinému autorovi ('+creator+'); do tohoto archivu jej nezařadím.');
        const title=doc.querySelector('[data-tag="post-title"],h1')?.textContent.trim()||doc.title?.replace(/\|.*$/,'').trim()||queuePost.title||'Post_'+postId;
        const publishedAt=publishedFromDoc(doc,htmlText)||normalizedDate(queuePost.publishedAt);
        const isoDate=publishedAt.slice(0,10);
        const humanDate=doc.querySelector('[data-tag="post-published-at"],time[datetime]')?.textContent.trim()||'';
        const displayDate=humanDate?(isoDate?humanDate+' ('+isoDate+')':humanDate):isoDate||'Neznámé datum';
        const datePrefix=isoDate||'bez-data';
        const tags=[...new Map([...doc.querySelectorAll('[data-tag="post-tag"] p,[data-tag="post-tag"],[data-tag="post-collection"]')].map(e=>e.textContent.trim().replace(/^#/,'')).filter(x=>x&&x!=='•').map(x=>[x.toLowerCase(),x])).values()];
        const contentEl=doc.querySelector('.patreon-post-content, [data-tag="post-content"], .Bg7dxW_postContent');
        if(doc.querySelector('[data-tag="post-unlock-button"], [data-tag="post-locked"], [data-tag="locked-post-content"]'))throw statusError('LOCKED','Příspěvek není zpřístupněn účtu.');
        if(!doc.querySelector('[data-tag="post-title"]')&&!contentEl)throw statusError('AUTH','Detail není dostupný nebo vyžaduje přihlášení.');
        if(!matchFilters(title,tags,isoDate)){addLog('Přeskočeno filtrem: '+title,'info');return 'filtered';}
        const {images:fullImages,attachments}=collectPostMedia(doc,htmlText,postUrl,postId,contentEl);
        activePost=activeScope.posts[postId]||={files:{},complete:false};
        activePost.files||={};activePostId=String(postId);
        const old=activePost.record;activePriorRecord=old;
        let commentResult={items:old?.comments||[],complete:!settings.dlComments,reason:''};
        if(settings.dlComments)commentResult=await extractPostComments(postId,htmlText,doc);
        const comments=commentResult.items;
        if(!commentResult.complete&&old?.comments?.length){
            const seen=new Set(comments.map(c=>c.id||c.author+'|'+c.body));
            for(const c of old.comments)if(!seen.has(c.id||c.author+'|'+c.body))comments.push(c);
        }
        const cleaned=contentEl?cleanMarkup(contentEl.cloneNode(true),postUrl,true):'';
        const fp=await fingerprint([title,publishedAt,tags,cleaned.replace(/https?:\/\/[^"' ]+/g,u=>stableUrl(u,postId)),fullImages.map(i=>i.key),attachments.map(a=>[stableUrl(a.url,postId),a.name]),settings.dlComments?comments.map(c=>[c.id,c.author,c.body]):old?.commentsText]);
        const changed=!!activePost.fingerprint&&activePost.fingerprint!==fp;
        if(settings.mode==='updated'&&completeForSettings(activePost)&&!changed&&activePost.fingerprint===fp){STATE.stats.skippedDuplicates++;return 'filtered';}
        if(changed)run.updated++;
        activePost.complete=false;activePost.status='in_progress';activePost.coverage||={};
        const requested=currentCoverage(),coverage={...activePost.coverage},required=new Set(),failedKeys=new Set();
        for(const [key,value] of Object.entries(requested))if(value)coverage[key]=true;
        const postHtmlFileName=datePrefix+'_'+postId+'.html';
        let htmlPath=choosePath('posts',postHtmlFileName,postId,datePrefix,old?.htmlPostPath);
        const postRecord={id:postId,url:postURL(postUrl).url,title,date:displayDate,dateIso:isoDate,publishedAt,tags,contentHtml:'',commentsCount:settings.dlComments?comments.length:old?.commentsCount||0,commentsText:settings.dlComments?comments.map(c=>c.author+': '+c.body).join('\n'):old?.commentsText||'',comments:settings.dlComments?comments:old?.comments||[],commentsComplete:settings.dlComments?commentResult.complete:old?.commentsComplete||false,images:[...(old?.images||[])],attachments:[...(old?.attachments||[])],htmlPostPath:settings.dlPostsHtml?htmlPath:old?.htmlPostPath||''};
        const upsert=(list,record)=>{const i=list.findIndex(x=>x.relativePath===record.relativePath);if(i<0)list.push(record);else list[i]=record;};
        // Save enough metadata before the first binary write; a reload can recover the exact pending files.
        activePost.record=postRecord;activePost.coverage=coverage;checkpoint();
        clearPostFailure(activeScope,postId,'detail');
        addLog('Post "'+sanitizeFileName(title)+'": '+fullImages.length+' obrázků, '+attachments.length+' příloh'+(changed?' – změněný':'')+'.','info');
        function fail(key,kind,name,error,path=''){
            if(isAbort(error))return;
            failedKeys.add(key);coverage[kind]=false;STATE.stats.errors++;
            safePostFailure(activeScope,{id:postId,url:postUrl,title},key,kind,error,classifyError(error),name,path);
            addLog('Nepodařilo se uložit '+name+': '+(error?.message||error),'error');
        }
        if(settings.dlComments&&!commentResult.complete)fail('comments','comments','komentáře',new Error(commentResult.reason||'Neúplný seznam'));
        else if(settings.dlComments)clearPostFailure(activeScope,postId,'comments');
        if(settings.dlImages){
            let index=0;
            for(const img of fullImages){
                if(!await canContinue())throw stopError();
                index++;const key='img:'+img.key;required.add(key);
                const name=datePrefix+'_'+postId+'_img'+String(index).padStart(2,'0')+'.'+img.ext;
                const prior=priorFile(key,img.urls.map(u=>stableUrl(u,postId)),'images');
                let path=choosePath('images',name,postId,datePrefix,prior?.path);
                try{
                    const cached=await reuseFile(key,prior,forceAll||(prior?.record?.origUrl&&httpUrl(prior.record.origUrl,postUrl)&&mediaInfo(httpUrl(prior.record.origUrl,postUrl),postId)?.full===false));
                    if(cached?.record){upsert(postRecord.images,{...cached.record,fileName:cached.path.split('/').pop(),relativePath:cached.path});activePost.files[key].archived=false;clearPostFailure(activeScope,postId,key);checkpoint();continue;}
                    if(!prior&&Object.values(activePost.files).some(f=>f.path===path))path=choosePath('images',name.replace(/\.[^.]+$/,m=>'_'+String(img.key).replace(/[^a-z0-9]/gi,'').slice(0,12)+m),postId,datePrefix);
                    updateHUDStatus('Obrázek '+index+'/'+fullImages.length+': '+title);
                    const result=await archiveTransfer(img.urls,STATE.baseFolder+'/'+path,'image');
                    if(!result.ok)throw Object.assign(new Error(result.error||'Přenos obrázku selhal'),{status:result.status});
                    if(result.actualPath?.startsWith(STATE.baseFolder+'/'))path=result.actualPath.slice(STATE.baseFolder.length+1);
                    const record={fileName:path.split('/').pop(),relativePath:path,origUrl:result.url};
                    upsert(postRecord.images,record);logFile(key,path,record,result);STATE.stats.imagesDownloaded++;updateHUDStats();
                }catch(e){if(isAbort(e))throw e;if(e.code==='EXTERNAL_BLOCKED'){required.delete(key);continue;}fail(key,'images',name,e,path);}
                await waitCancelable(100);
            }
        }
        const usedNames=new Set();
        for(const att of attachments){
            const av=/\.(mp[34]|mov|m4[av]|webm|wav|flac|ogg|ogv|aac|mkv)$/i.test(att.name)||/\.(mp[34]|mov|m4[av]|webm|wav|flac|ogg|ogv|aac|mkv)$/i.test(new URL(att.url).pathname);
            const kind=av?'av':att.kind==='page'?'linkedPages':'attachments';
            if(av?!settings.dlAV:att.kind==='page'?(!settings.dlLinkedPages&&!settings.dlAttachments&&!settings.dlAV):!settings.dlAttachments)continue;
            if(!await canContinue())throw stopError();
            const key='att:'+stableUrl(att.url,postId);required.add(key);
            updateHUDStatus('Příloha: '+att.name);
            try{
                const saved=await saveAttachment(att,datePrefix,postId,usedNames,forceAll);
                if(saved?.skipped){required.delete(key);clearPostFailure(activeScope,postId,key);continue;}
                if(!saved)throw new Error('Příloha nebyla uložena');
                upsert(postRecord.attachments,saved);
                if(settings.dlImages&&/\.(jpg|jpeg|png|webp|gif|avif|bmp|tiff?)$/i.test(saved.fileName))upsert(postRecord.images,{fileName:saved.fileName,relativePath:saved.relativePath,origUrl:saved.url});
                if(activePost.files[key])activePost.files[key].archived=false;
                clearPostFailure(activeScope,postId,key);checkpoint();if(!saved.reused)STATE.stats.attachmentsDownloaded++;updateHUDStats();
            }catch(e){
                if(isAbort(e))throw e;
                if(e.code==='EXTERNAL_BLOCKED'){required.delete(key);clearPostFailure(activeScope,postId,key);addLog('Externí / nepovolený soubor přeskočen: '+att.name,'warn');continue;}
                fail(key,requested[kind]?kind:(settings.dlAttachments?'attachments':'av'),att.name,e);
            }
            await waitCancelable(100);
        }
        // Keep old, successfully archived files, but mark removed sources as history rather than endlessly retrying them.
        for(const [key,f] of Object.entries(activePost.files)){
            if(key==='html')continue;
            const enabled=key.startsWith('img:')?settings.dlImages:key.startsWith('att:')?(settings.dlAttachments&&settings.dlLinkedPages&&settings.dlAV):false;
            if(required.has(key))f.archived=false;else if(enabled)f.archived=true;
        }
        for(const record of old?.attachments||[])if(validPath(record.relativePath)&&!postRecord.attachments.some(a=>a.relativePath===record.relativePath)&&Object.values(activePost.files).some(f=>f.path===record.relativePath&&f.done))postRecord.attachments.push({...record,archived:true});
        for(const record of old?.images||[])if(validPath(record.relativePath)&&!postRecord.images.some(a=>a.relativePath===record.relativePath)&&Object.values(activePost.files).some(f=>f.path===record.relativePath&&f.done))postRecord.images.push({...record,archived:true});
        const verifiedPaths=new Set(Object.values(activePost.files).filter(f=>f.done).map(f=>f.path));
        const currentPost={...postRecord,images:postRecord.images.filter(f=>verifiedPaths.has(f.relativePath)),attachments:postRecord.attachments.filter(f=>verifiedPaths.has(f.relativePath))};
        postRecord.contentHtml=localizeContent(contentEl,postUrl,currentPost);
        if(settings.dlPostsHtml){
            const key='html';required.add(key);
            const prior=activePost.files[key]||(old?.htmlPostPath?{path:old.htmlPostPath,legacy:true}:null);
            const htmlSig=await fingerprint(['html-2.7',driveEnabled()?'drive':'local',fp,postRecord.images.map(x=>x.relativePath),postRecord.attachments.map(x=>x.relativePath),commentResult.complete,driveEnabled()?Object.values(activePost.files).filter(f=>f.done&&f.path!==htmlPath).map(f=>[f.path,f.driveId]).sort():null]);
            try{
                const cached=await reuseFile(key,prior,forceAll||prior?.signature!==htmlSig||prior?.path!==htmlPath);
                if(!cached){
                    const result=await saveArchiveText(buildOfflinePostHtml({...currentPost,contentHtml:postRecord.contentHtml},comments),STATE.baseFolder+'/'+htmlPath);
                    if(!result.ok)throw new Error(result.error||'HTML nebylo uloženo');
                    if(result.actualPath?.startsWith(STATE.baseFolder+'/'))htmlPath=result.actualPath.slice(STATE.baseFolder.length+1);
                    postRecord.htmlPostPath=htmlPath;logFile(key,htmlPath,null,result);activePost.files[key].signature=htmlSig;
                    STATE.stats.postsDownloaded++;
                }
                clearPostFailure(activeScope,postId,key);
            }catch(e){if(isAbort(e))throw e;fail(key,'html',postHtmlFileName,e,htmlPath);postRecord.htmlPostPath=old?.htmlPostPath||'';}
        }
        activePost.complete=!STATE.shouldStop&&failedKeys.size===0&&[...required].every(k=>activePost.files[k]?.done)&&Object.entries(requested).every(([k,v])=>!v||coverage[k]);
        coverage.externalPolicy=settings.externalLinks==='off'||externalApproved===false?'off':'allow';
        activePost.coverage=coverage;activePost.status=activePost.complete?'complete':'partial';
        if(activePost.complete){
            activePost.fingerprint=fp;clearResolvedFailures(activeScope,postId,required);
            // Obsolete failure keys from a fully checked source no longer block a successful post.
            for(const [k,f] of Object.entries(activeScope.failures))if(f.postId===String(postId)&&!required.has(f.key)&&f.key!=='comments'&&((f.kind==='images'&&settings.dlImages)||(f.kind==='attachments'&&settings.dlAttachments)||(f.kind==='av'&&settings.dlAV)||(f.kind==='linkedPages'&&settings.dlLinkedPages)))delete activeScope.failures[k];
        }
        checkpoint();STATE.galleryCatalog=Object.values(activeScope.posts).map(p=>p.record).filter(Boolean);
        addLog('Post "'+sanitizeFileName(title)+'" '+(activePost.complete?'dokončen':'nedokončen')+' ('+postRecord.commentsCount+' komentářů).',activePost.complete?'success':'warn');
        return activePost.complete;
    }

    // =========================================================================
    // 10. GENERÁTOR SAMOSTATNÉHO OFFLINE POSTU (HTML S KOMENTÁŘI)
    // =========================================================================
    function standalonePostRuntime(){
        const $=id=>document.getElementById(id),items=[...document.querySelectorAll('.post-thumb')],modal=$('postViewer'),stage=$('postStage'),img=$('postImage'),strip=$('postStrip');
        let index=0,zoom=1,pan={x:0,y:0},drag=null,trigger=null,timer=null,ignore=0;
        function transform(){img.style.transform='translate('+pan.x+'px,'+pan.y+'px) scale('+zoom+')';}
        function show(n){
            if(!items.length)return;if(modal.hidden)trigger=document.activeElement;
            index=(n+items.length)%items.length;zoom=1;pan={x:0,y:0};img.classList.remove('native');
            const item=items[index],thumb=item.querySelector('img');img.src=thumb.getAttribute('src');img.alt=thumb.alt||'Obrázek';
            $('postOrigin').href=img.src;$('postCounter').textContent=(index+1)+' / '+items.length;$('postDims').textContent='';modal.hidden=false;document.body.style.overflow='hidden';transform();
            for(const [i,b] of [...strip.children].entries())b.classList.toggle('selected',i===index);
            strip.children[index]?.scrollIntoView?.({block:'nearest',inline:'nearest'});
        }
        function close(){clearInterval(timer);timer=null;$('postPlay').textContent='Prezentace';if(document.fullscreenElement===modal)document.exitFullscreen?.();modal.hidden=true;img.removeAttribute('src');document.body.style.overflow='';trigger?.focus?.({preventScroll:true});}
        img.addEventListener('load',()=>{$('postDims').textContent=img.naturalWidth+' × '+img.naturalHeight+' px';});
        img.addEventListener('error',()=>{$('postDims').textContent='Obrázek nelze načíst';});
        for(const [i,item] of items.entries()){item.onclick=()=>show(i);const b=document.createElement('button'),t=item.querySelector('img').cloneNode();t.removeAttribute('id');b.append(t);b.type='button';b.setAttribute('aria-label','Obrázek '+(i+1));b.onclick=()=>show(i);strip.append(b);}
        $('postClose').onclick=close;$('postPrev').onclick=()=>show(index-1);$('postNext').onclick=()=>show(index+1);
        $('postPlus').onclick=()=>{zoom=Math.min(8,zoom*1.25);transform();};$('postMinus').onclick=()=>{zoom=Math.max(.2,zoom/1.25);transform();};
        $('postFit').onclick=()=>{zoom=1;pan={x:0,y:0};img.classList.remove('native');transform();};$('postNative').onclick=()=>{img.classList.toggle('native');zoom=1;pan={x:0,y:0};transform();};
        $('postFull').onclick=()=>document.fullscreenElement?document.exitFullscreen?.():modal.requestFullscreen?.();
        $('postPlay').onclick=()=>{if(timer){clearInterval(timer);timer=null;$('postPlay').textContent='Prezentace';}else{timer=setInterval(()=>show(index+1),5000);$('postPlay').textContent='Zastavit';}};
        modal.onclick=e=>{if(Date.now()>ignore&&(e.target===stage||e.target===modal))close();};
        stage.addEventListener('wheel',e=>{e.preventDefault();zoom=Math.max(.2,Math.min(8,zoom*(e.deltaY<0?1.12:.9)));transform();},{passive:false});
        img.ondblclick=()=>{zoom=zoom===1?2:1;pan={x:0,y:0};transform();};
        img.onpointerdown=e=>{drag={x:e.clientX,y:e.clientY,px:pan.x,py:pan.y,touch:e.pointerType==='touch'};img.setPointerCapture?.(e.pointerId);};
        img.onpointermove=e=>{if(!drag)return;if(!drag.touch||zoom!==1){pan={x:drag.px+e.clientX-drag.x,y:drag.py+e.clientY-drag.y};transform();}};
        img.onpointerup=e=>{if(drag&&Math.abs(e.clientX-drag.x)+Math.abs(e.clientY-drag.y)>5){ignore=Date.now()+350;if(drag.touch&&zoom===1&&Math.abs(e.clientX-drag.x)>60)show(index+(e.clientX-drag.x>0?-1:1));}drag=null;};img.onpointercancel=()=>drag=null;
        document.addEventListener('keydown',e=>{if(modal.hidden)return;if(e.key==='Escape')close();if(e.key==='ArrowLeft')show(index-1);if(e.key==='ArrowRight')show(index+1);});
        const comments=$('postCommentSearch');if(comments)comments.addEventListener('input',()=>{const norm=x=>String(x).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase(),terms=norm(comments.value).trim().split(/\s+/).filter(Boolean);for(const node of document.querySelectorAll('.comment-item'))node.hidden=!terms.every(t=>norm(node.textContent).includes(t));});
    }
    function safePostMarkup(html){
        const raw=String(html||'');
        if(!document.createElement)return escapeHtml(raw.replace(/<[^>]*>/g,' '));
        const template=document.createElement('template');template.innerHTML=raw;
        const allowed=new Set(['P','DIV','SPAN','BR','B','STRONG','I','EM','U','S','DEL','H1','H2','H3','H4','H5','H6','BLOCKQUOTE','UL','OL','LI','PRE','CODE','HR','TABLE','THEAD','TBODY','TR','TH','TD','A','SUP','SUB']);
        for(const e of [...template.content.querySelectorAll('*')]){
            if(!allowed.has(e.tagName)){if(['SCRIPT','STYLE','IFRAME','OBJECT','EMBED','FORM','META','BASE','LINK','SVG','MATH','TEMPLATE','IMG','VIDEO','AUDIO'].includes(e.tagName))e.remove();else e.replaceWith(...e.childNodes);continue;}
            for(const a of [...e.attributes])if(!(e.tagName==='A'&&a.name==='href')&&!['colspan','rowspan','title'].includes(a.name))e.removeAttribute(a.name);
            if(e.tagName==='A'&&e.hasAttribute('href')){const href=e.getAttribute('href').trim();if(!href||/[\u0000-\u001f]/.test(href)||/^(?:\/\/|\\|[a-z][a-z0-9+.-]*:)/i.test(href)&&!/^https?:\/\//i.test(href))e.removeAttribute('href');else if(/^https?:\/\//i.test(href)){e.setAttribute('target','_blank');e.setAttribute('rel','noopener noreferrer');}}
        }
        return template.innerHTML;
    }
    function buildOfflinePostHtml(post, comments, knownFiles=activePost?.files||{}) {
        if(driveEnabled()){
            const files=Object.values(knownFiles);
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
        const postImages=[...new Map([...post.images,...post.attachments.filter(f=>/\.(jpe?g|png|gif|webp|avif|bmp|tiff?)$/i.test(f.relativePath||''))].filter(f=>validPath(f.relativePath)).map(f=>[f.relativePath,f])).values()];
        const nonce=(globalThis.crypto?.randomUUID?.()||String(Date.now())+Math.random()).replace(/[^a-zA-Z0-9]/g,'');
        return `<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src file: 'self'; media-src file: 'self'; form-action 'none'; base-uri 'none'">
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
            max-width: 1050px;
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
        .post-gallery {display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,140px),1fr));gap:7px;}
        .post-thumb {display:block;border:1px solid var(--surface-border);background:#08090d;padding:0;border-radius:8px;cursor:zoom-in;overflow:hidden;min-width:0;}
        .post-thumb img {height:140px;object-fit:contain;display:block;}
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
        [hidden]{display:none!important}.post-card{padding:16px;gap:12px}.post-card details{border:1px solid var(--surface-border);border-radius:8px;padding:10px}.post-card summary{cursor:pointer;font-weight:650;margin-bottom:8px}.post-content img{max-width:100%;height:auto}.post-gallery img{border:0;border-radius:0}.comment-avatar{display:none}.post-card input,.post-card button,#postViewer button{font:inherit;background:#14151a;color:#eee;border:1px solid #444;border-radius:6px;padding:5px 8px}#postCommentSearch{width:100%;margin-bottom:8px}#postViewer{position:fixed;inset:0;z-index:100;background:#08090dee;display:flex;flex-direction:column;color:#eee}#postViewer .tools{padding:6px;background:#1a202b;display:flex;gap:6px;align-items:center;flex-wrap:wrap}#postViewer a{color:#77b7ff}#postStage{flex:1;min-height:0;overflow:hidden;display:flex;align-items:center;justify-content:center;touch-action:none}#postImage{max-width:95%;max-height:96%;object-fit:contain;cursor:grab;user-select:none;-webkit-user-drag:none}#postImage.native{max-width:none;max-height:none}#postStrip{display:flex;gap:4px;overflow-x:auto;background:#151922;padding:4px}#postStrip button{width:66px;flex:0 0 66px;padding:1px}#postStrip button.selected{border-color:#77b7ff}#postStrip img{height:60px;width:60px;object-fit:contain} @media(max-width:600px){body{padding:8px}.post-card{padding:10px}.post-gallery{grid-template-columns:repeat(auto-fill,minmax(100px,1fr))}.post-thumb img{height:105px}}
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

            ${post.contentHtml ? `<details open><summary>Text příspěvku</summary><div class="post-content">${safePostMarkup(post.contentHtml)}</div></details>` : ''}

            ${postImages.length > 0 ? `
                <details open><summary>Obrázky (${postImages.length})</summary><div class="post-gallery">
                    ${postImages.map((img,i) => `<button type="button" class="post-thumb" aria-label="Zvětšit obrázek ${i+1}"><img src="${escapeHtml(relativeBetween(post.htmlPostPath,img.relativePath))}" alt="${escapeHtml(img.fileName||img.name||'Obrázek '+(i+1))}" loading="lazy" decoding="async"></button>`).join('')}
                </div></details>
            ` : ''}

            ${post.attachments.length > 0 ? `
                <details open><summary>Přílohy ke stažení (${post.attachments.length})</summary><div class="attachments-box">
                    ${post.attachments.map(att => `
                        ${/\.(mp4|webm|mov|ogv|m4v)$/i.test(att.fileName)?`<video controls preload="none" style="max-width:100%" src="${escapeHtml(relativeBetween(post.htmlPostPath,att.relativePath))}"></video>`:/\.(mp3|wav|flac|ogg|m4a|aac)$/i.test(att.fileName)?`<audio controls preload="none" src="${escapeHtml(relativeBetween(post.htmlPostPath,att.relativePath))}"></audio>`:''}
                        <a href="${escapeHtml(relativeBetween(post.htmlPostPath,att.relativePath))}" class="att-item" ${String(att.fileName||'').endsWith('.html') ? '' : 'download'}>
                            📎 ${escapeHtml(att.name)}
                        </a>
                    `).join('')}
                </div></details>
            ` : ''}

            <details><summary>Komentáře (${comments.length})</summary><div class="comments-section"><input id="postCommentSearch" type="search" placeholder="Hledat v komentářích…" aria-label="Hledat v komentářích">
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
            </div></details>
        </div>
    </div>
    <div id="postViewer" role="dialog" aria-modal="true" aria-label="Prohlížeč obrázků" hidden><div class="tools"><strong id="postCounter"></strong><button id="postPrev">◀</button><button id="postNext">▶</button><button id="postMinus">−</button><button id="postPlus">+</button><button id="postFit">Přizpůsobit</button><button id="postNative">100 %</button><button id="postFull">Celá obrazovka</button><button id="postPlay">Prezentace</button><span id="postDims"></span><a id="postOrigin" target="_blank" rel="noopener noreferrer">Originál</a><button id="postClose">Zavřít ×</button></div><div id="postStage"><img id="postImage" alt="Obrázek"></div><div id="postStrip"></div></div><script nonce="${nonce}">(${standalonePostRuntime.toString()})();</script>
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
        const id=p=>p.creator+'|'+p.id;const legacyId=p=>p.creator+'|'+p.id+'|'+(p.htmlPostPath||'');
        const make=(tag,text,cls)=>{const e=document.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e;};
        const read=(key,d)=>{try{return JSON.parse(localStorage.getItem('pdl2:'+data.name+':'+key))??d;}catch{return d;}};
        const put=(key,v)=>{try{localStorage.setItem('pdl2:'+data.name+':'+key,JSON.stringify(v));}catch{}};
        let preferences=read('prefs',{}),filtered=[],slides=[],position=0,zoom=1,timer=null,pan={x:0,y:0},detailPost=null,openTrigger=null,detailTrigger=null;
        if(!preferences||typeof preferences!=='object'||Array.isArray(preferences))preferences={};
        for(const p of all)if(!preferences[id(p)]&&preferences[legacyId(p)])preferences[id(p)]=preferences[legacyId(p)];
        let page=Math.max(0,Number(read('page',0))||0),pageSize=Number(read('pageSize',data.pageSize??100));
        if(!Number.isInteger(pageSize)||pageSize<0||pageSize>500)pageSize=100;
        const favorite=p=>!!preferences[id(p)]?.favorite;
        const hidden=p=>!!preferences[id(p)]?.hidden;
        const rating=p=>Number(preferences[id(p)]?.rating)||0;
        function pref(p,k,v){preferences[id(p)]={...preferences[id(p)],[k]:v};put('prefs',preferences);const y=window.scrollY;render();window.scrollTo(0,y);if(detailPost)showDetail(detailPost,false);}
        function mediaType(path) {
            if(/\.(mp4|webm|mov|ogv|m4v|mkv)$/i.test(path))return 'video';
            if(/\.(mp3|wav|flac|ogg|m4a|aac)$/i.test(path))return 'audio';
            return /\.(jpg|jpeg|png|webp|gif|avif|bmp|tiff?)$/i.test(path)?'image':'file';
        }
        const fileCache=new Map();
        function files(p){
            if(fileCache.has(p))return fileCache.get(p);
            const seen=new Set(),out=[];
            for(const f of [...(p.images||[]),...(p.attachments||[])]){
                if(!f.relativePath||seen.has(f.relativePath))continue;
                seen.add(f.relativePath);out.push({...f,type:mediaType(f.relativePath)});
            }
            fileCache.set(p,out);return out;
        }
        const available=f=>!['missing','mismatch'].includes(f.integrity);
        function cloudLink(file){return /^[\w-]{10,}$/.test(file?.driveId||'')?'https://drive.google.com/file/d/'+file.driveId+'/view':'';}
        function mediaSource(node,file,thumb=false){
            const isImage=node.tagName==='IMG';
            const valid=value=>/^data:image\/(jpeg|png|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(value||'');
            if(isImage)node.addEventListener('error',()=>{node.alt='Obrázek nelze načíst';node.classList.add('media-error');},{once:true});
            if(!data.online){if(!available(file)){if(isImage)node.alt='Soubor chybí nebo je poškozený';else node.title='Soubor chybí nebo je poškozený';return;}node.src=file.relativePath;return;}
            if(!isImage){node.replaceWith(make('p','Video/audio otevři odkazem Originál na Disku.'));return;}
            if(valid(file.embeddedThumb))node.src=file.embeddedThumb;
            if(!file.driveId){node.alt=file.integrity==='missing'?'Soubor chybí':'Soubor není ověřen';return;}
            if(!data.live){if(!node.src)node.alt='Náhled není vložen – otevři živou galerii v downloaderu.';return;}
            const load=async()=>{
                const result=await privateImage(file,thumb);
                if(!node.isConnected)return;
                if(valid(result.value)){node.src=result.value;node.title=thumb?'Náhled':'Originální obrázek';}
                else if(!thumb){const fallback=await privateImage(file,true);if(node.isConnected&&valid(fallback.value)){node.src=fallback.value;node.title='Pouze náhled; originál na Disku ('+result.reason+')';}else node.alt='Obrázek nelze načíst: '+result.reason;}
                else node.alt='Náhled není dostupný: '+result.reason;
            };
            if(thumb&&observer){node._pdlLoad=load;observer.observe(node);}else queueMicrotask(load);
        }
        function link(path,text){const a=make('a',text);a.href=path;a.target='_blank';a.rel='noopener noreferrer';return a;}
        function button(text,fn,cls){const b=make('button',text,cls);b.type='button';b.onclick=fn;return b;}
        function option(el,value,label){const o=make('option',label);o.value=value;el.append(o);}
        const cleanText=html=>{
            const t=document.createElement('template');t.innerHTML=String(html||'');
            for(const e of t.content.querySelectorAll('script,style,iframe,object,embed,img,video,audio'))e.remove();
            for(const e of t.content.querySelectorAll('p,div,li,br,h1,h2,h3,blockquote'))e.append(document.createTextNode('\n'));
            return t.content.textContent.trim();
        };
        const normalize=value=>String(value??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
        const words=value=>normalize(value).trim().split(/\s+/).filter(Boolean);
        const titleHighlight=(element,value)=>{
            const raw=String(value||''),terms=words($('search').value);if(!terms.length){element.textContent=raw;return;}
            // Map normalized characters back to original UTF-16 offsets; no HTML injection.
            let norm='',offset=0;const starts=[],ends=[];
            for(const c of raw){const part=normalize(c);for(let n=0;n<part.length;n++){starts.push(offset);ends.push(offset+c.length);}norm+=part;offset+=c.length;}
            const matches=[];for(const term of terms){let i=0;while(term&&(i=norm.indexOf(term,i))>=0){matches.push([starts[i],ends[i+term.length-1]]);i+=term.length;}}
            matches.sort((a,b)=>a[0]-b[0]);const merged=[];for(const m of matches){const last=merged.at(-1);if(last&&m[0]<=last[1])last[1]=Math.max(last[1],m[1]);else merged.push(m);}
            let pos=0;for(const [a,b] of merged){element.append(document.createTextNode(raw.slice(pos,a)),make('mark',raw.slice(a,b)));pos=b;}element.append(document.createTextNode(raw.slice(pos)));
        };
        [...new Set(all.map(p=>p.creator).filter(Boolean))].sort().forEach(x=>option($('creator'),x,x));
        [...new Set(all.flatMap(p=>p.tags||[]))].sort().forEach(x=>option($('tag'),x,x));
        const stamp=p=>{const t=Date.parse(p.publishedAt||p.dateIso||'');return Number.isFinite(t)?t:null;};
        function compareDate(a,b,ascending){const x=stamp(a),y=stamp(b);if(x===null||y===null){if(x!==y)return x===null?1:-1;}const aid=String(a.id),bid=String(b.id);return (ascending?1:-1)*((x??0)-(y??0)||aid.length-bid.length||aid.localeCompare(bid));}
        const dateKey=p=>String(p.dateIso||p.publishedAt||'').slice(0,10);
        [...new Set(all.map(p=>dateKey(p).slice(0,4)).filter(x=>/^\d{4}$/.test(x)))].sort().reverse().forEach(x=>option($('year'),x,x));
        for(let m=1;m<=12;m++)option($('month'),String(m).padStart(2,'0'),new Intl.DateTimeFormat('cs-CZ',{month:'long'}).format(new Date(2025,m-1,1)));
        const fromTag=new URLSearchParams(location.search).get('tag');
        const filterKeys=['search','creator','tag','mode','sort','layout','dateFrom','dateTo','year','month','typeFilter','statusFilter','ratingFilter'];
        const savedFilters=read('filters',{});for(const k of filterKeys){const el=$(k);if(el&&typeof savedFilters[k]==='string'&&(k!=='sort'||read('rememberSort',false)))el.value=savedFilters[k];if(el.tagName==='SELECT'&&el.selectedIndex<0)el.selectedIndex=0;}
        $('rememberSort').checked=!!read('rememberSort',false);if(!$('rememberSort').checked)$('sort').value='newest';$('rememberSort').onchange=()=>put('rememberSort',$('rememberSort').checked); // default newest; optional explicit persistence
        if(fromTag){const v=[...$('tag').options].find(o=>normalize(o.value)===normalize(fromTag));if(v){$('tag').value=v.value;page=0;}}
        if(!$('rememberSort').checked&&savedFilters.sort&&savedFilters.sort!=='newest')page=0;
        for(const n of [...new Set([10,25,50,100,200,500,pageSize].filter(n=>n>0))].sort((a,b)=>a-b))option($('pageSize'),String(n),String(n));
        option($('pageSize'),'0','Všechny');$('pageSize').value=String(pageSize);
        const toolbar=$('filtersPanel');toolbar.hidden=!read('filtersOpen',false);$('filtersToggle').setAttribute('aria-expanded',String(!toolbar.hidden));
        $('filtersToggle').onclick=()=>{toolbar.hidden=!toolbar.hidden;put('filtersOpen',!toolbar.hidden);$('filtersToggle').setAttribute('aria-expanded',String(!toolbar.hidden));};
        $('theme').onclick=()=>{const v=document.body.classList.toggle('light');put('light',v);};
        if(read('light',false))document.body.classList.add('light');
        const density=$('density'),compact=$('compact'),hideMeta=$('hideMeta');
        density.value=String(Math.max(140,Math.min(360,Number(read('density',220))||220)));compact.checked=!!read('compact',false);hideMeta.checked=!!read('hideMeta',false);
        function displayOptions(){document.documentElement.style.setProperty('--tile',density.value+'px');document.body.classList.toggle('compact',compact.checked);document.body.classList.toggle('hide-meta',hideMeta.checked);put('density',Number(density.value));put('compact',compact.checked);put('hideMeta',hideMeta.checked);}
        for(const el of [density,compact,hideMeta])el.addEventListener('input',displayOptions);displayOptions();
        const searchIndex=new Map(all.map(p=>[p,normalize([p.title,p.creator,p.id,dateKey(p),(p.tags||[]).join(' '),cleanText(p.contentHtml),files(p).map(a=>[a.name,a.fileName,a.relativePath].join(' ')).join(' '),p.commentsText||''].join(' '))]));
        const statusNames={complete:'Dokončeno',partial:'Nedokončeno',locked:'Uzamčeno',unavailable:'Nedostupné',retryable:'Chyba',auth:'Přihlášení nutné',in_progress:'Rozpracováno',rate_limited:'Omezení serveru'};
        const sizeLabel=n=>Number.isFinite(n)&&n>=0?(n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' kB':(n/1048576).toFixed(1)+' MB'):'';
        let lookup=new Map(),chunkObserver=null,renderEpoch=0,restoreAnchor=read('scrollAnchor',null);
        function mediaThumb(p,f,n,cls='thumb'){
            const b=button('',()=>open(n),'thumb-button'),img=make('img',null,cls);img.alt=f.fileName||f.name||p.title;img.loading='lazy';img.decoding='async';mediaSource(img,f,true);b.setAttribute('aria-label','Zvětšit '+img.alt);b.append(img);return b;
        }
        function fileLine(f){
            const line=make('div',null,'file'),name=f.fileName||f.name||'Soubor',href=data.online?cloudLink(f):available(f)?f.relativePath:'';
            line.append(make('span',f.type==='image'?'▧':f.type==='video'?'▶':f.type==='audio'?'♪':'▤','file-icon'));
            if(href){line.append(link(href,name));if(data.online)line.append(button('Kopírovat URL',()=>{try{navigator.clipboard.writeText(href).catch(()=>prompt('Zkopíruj adresu:',href));}catch{prompt('Zkopíruj adresu:',href);}}));}else line.append(make('span',name+' – '+(f.integrity==='missing'?'chybí':f.integrity==='mismatch'?'poškozený':'neověřeno')));
            const size=sizeLabel(f.size);if(size)line.append(make('span',size,'muted'));return line;
        }
        function makeCard(p){
            const {fs,media,first}=lookup.get(p),article=make('article',null,'post');article.dataset.postId=id(p);
            const images=media.filter(f=>f.type==='image'),thumbs=make('div',null,'card-thumbs');
            if(images.length){thumbs.append(mediaThumb(p,images[0],first+media.indexOf(images[0])));if(images.length>1){const side=make('div',null,'side-thumbs');for(const f of images.slice(1,3))side.append(mediaThumb(p,f,first+media.indexOf(f)));thumbs.append(side);}article.append(thumbs);}
            else if(media.length){const tile=button('▶ Přehrát média',()=>open(first),'placeholder');article.append(tile);}
            else article.append(make('div',fs.some(f=>!available(f))?'Soubory chybí / poškozené':'Bez obrázku','placeholder'));
            const body=make('div',null,'body'),heading=make('h2'),title=button('',()=>showDetail(p),'post-title');titleHighlight(title,p.title);heading.append(title);body.append(heading);
            body.append(make('div',p.creator+' · '+(p.date||dateKey(p)||'Neznámé datum'),'muted meta'),make('div',statusNames[p.archiveStatus]||'Neověřeno','status meta '+(p.archiveStatus==='complete'?'good':'warn')));
            body.append(make('div',fs.filter(f=>f.type==='image').length+' obr. · '+(p.attachments||[]).length+' příloh','muted'));
            const tags=make('div',null,'tags meta');for(const tag of (p.tags||[]))tags.append(button('#'+tag,()=>{$('tag').value=tag;page=0;render();},'tag'));if(tags.childElementCount)body.append(tags);
            const actions=make('div',null,'actions');actions.append(button('Detail',()=>showDetail(p)));if(media.length)actions.append(button('Média ('+media.length+')',()=>open(first)));
            const fav=button(favorite(p)?'★':'☆',()=>pref(p,'favorite',!favorite(p)),'favorite');fav.title=favorite(p)?'Odebrat z oblíbených':'Přidat do oblíbených';fav.setAttribute('aria-label',fav.title);actions.append(fav);
            const more=make('details',null,'more meta');more.append(make('summary','Další'));const opts=make('div',null,'actions');
            opts.append(button(hidden(p)?'Zobrazit':'Skrýt',()=>pref(p,'hidden',!hidden(p))));
            const rate=make('select');rate.setAttribute('aria-label','Hodnocení');option(rate,'0','Bez hodnocení');for(let n=1;n<=5;n++)option(rate,String(n),'★'.repeat(n));rate.value=String(rating(p));rate.onchange=()=>pref(p,'rating',Number(rate.value));opts.append(rate,button('Vlastní tagy',()=>{const v=prompt('Vlastní tagy',preferences[id(p)]?.tags||'');if(v!==null)pref(p,'tags',v);}));
            if(p.htmlPostPath&&available({integrity:p.htmlStatus})&&!data.online)opts.append(link(p.htmlPostPath,'Samostatné HTML'));if(cloudLink({driveId:p.htmlDriveId}))opts.append(link(cloudLink({driveId:p.htmlDriveId}),'HTML na Disku'));
            more.append(opts);actions.append(more);body.append(actions);const localTags=preferences[id(p)]?.tags;if(localTags)body.append(make('div',localTags,'muted meta'));article.append(body);return article;
        }
        function filterCount(){return ['search','creator','tag','mode','dateFrom','dateTo','year','month','typeFilter','statusFilter','ratingFilter'].filter(k=>!!$(k).value).length;}
        function render(){
            const epoch=++renderEpoch,q=words($('search').value),creator=$('creator').value,tag=$('tag').value,mode=$('mode').value,sort=$('sort').value,dateFrom=$('dateFrom').value,dateTo=$('dateTo').value,type=$('typeFilter').value,status=$('statusFilter').value,year=$('year').value,month=$('month').value,rate=$('ratingFilter').value;
            put('filters',Object.fromEntries(filterKeys.map(k=>[k,$(k).value])));
            filtered=all.filter(p=>{
                const text=(searchIndex.get(p)||'')+' '+normalize(preferences[id(p)]?.tags||''),date=dateKey(p),fs=files(p);
                return q.every(w=>text.includes(w))&&(!creator||creator===p.creator)&&(!tag||(p.tags||[]).includes(tag))
                    &&(mode==='hidden'?hidden(p):!hidden(p))&&(mode!=='favorites'||favorite(p))&&(!dateFrom||date&&date>=dateFrom)&&(!dateTo||date&&date<=dateTo)&&(!year||date.slice(0,4)===year)&&(!month||date.slice(5,7)===month)&&(!type||fs.some(f=>type==='web'?/\.html?(?:$|[?#])/i.test(f.relativePath):f.type===type))&&(!rate||rating(p)>=Number(rate))
                    &&(!status||(status==='complete'?p.archiveStatus==='complete':status==='incomplete'?p.archiveStatus!=='complete':status==='missing'?fs.some(f=>f.integrity==='missing')||p.htmlStatus==='missing':status==='mismatch'?fs.some(f=>f.integrity==='mismatch')||p.htmlStatus==='mismatch':p.archiveStatus===status));
            });
            filtered.sort((a,b)=>sort==='oldest'?compareDate(a,b,true):sort==='title'?String(a.title).localeCompare(String(b.title),'cs'):sort==='rating'?rating(b)-rating(a)||compareDate(a,b,false):compareDate(a,b,false));
            const grid=$('grid');observer?.disconnect();chunkObserver?.disconnect();grid.textContent='';grid.className=$('layout').value;slides=[];lookup=new Map();
            let images=0,attachments=0,videos=0;
            for(const p of filtered){const fs=files(p),media=fs.filter(f=>f.type!=='file'&&available(f)),first=slides.length;media.forEach(f=>slides.push({p,f}));lookup.set(p,{fs,media,first});images+=fs.filter(f=>f.type==='image').length;videos+=fs.filter(f=>f.type==='video'||f.type==='audio').length;attachments+=(p.attachments||[]).length;}
            const effective=pageSize||Math.max(1,filtered.length),pages=Math.max(1,Math.ceil(filtered.length/effective));page=Math.min(pages-1,Math.max(0,page));put('page',page);
            $('pageInfo').textContent='Strana '+(page+1)+' / '+pages;$('pagePrev').disabled=page===0;$('pageNext').disabled=page>=pages-1;$('pageJump').max=String(pages);$('pageJump').value=String(page+1);$('pageJump').disabled=pages<=1;$('pagination').hidden=pages===1;
            const segment=filtered.slice(page*effective,(page+1)*effective);let rendered=0;
            const sentinel=$('moreCards');sentinel.hidden=true;
            const appendChunk=()=>{
                if(epoch!==renderEpoch)return;
                const end=Math.min(segment.length,rendered+100),fragment=document.createDocumentFragment();
                for(;rendered<end;rendered++)fragment.append(makeCard(segment[rendered]));grid.append(fragment);
                sentinel.hidden=rendered>=segment.length;sentinel.textContent='Zobrazit další ('+rendered+' / '+segment.length+')';
                if(sentinel.hidden)chunkObserver?.disconnect();
            };
            sentinel.onclick=appendChunk;appendChunk();
            if(restoreAnchor){const anchor=restoreAnchor;restoreAnchor=null;const at=segment.findIndex(p=>id(p)===anchor.id);if(at>=0){while(rendered<=at&&!sentinel.hidden)appendChunk();queueMicrotask(()=>{const card=[...grid.children].find(el=>el.dataset.postId===anchor.id);if(card)window.scrollTo(0,Math.max(0,window.scrollY+card.getBoundingClientRect().top-(Number(anchor.top)||0)));});}}
            if(!sentinel.hidden&&typeof IntersectionObserver==='function'){chunkObserver=new IntersectionObserver(es=>{if(es.some(e=>e.isIntersecting))appendChunk();},{rootMargin:'500px'});chunkObserver.observe(sentinel);}
            $('stats').textContent=filtered.length+' / '+all.length+' příspěvků · '+images+' obrázků · '+attachments+' příloh · '+videos+' video/audio';
            $('filtersToggle').textContent='Filtry'+(filterCount()?' ('+filterCount()+')':'')+' ▾';$('empty').hidden=!!filtered.length;
        }
        function showDetail(p,remember=true){
            if(!lookup.has(p))return;
            if(remember&&!detailPost)detailTrigger=document.activeElement;
            detailPost=p;const box=$('detailBody');box.textContent='';
            const heading=make('h2');titleHighlight(heading,p.title);box.append(heading,make('p',p.creator+' · '+(p.date||dateKey(p)||'Neznámé datum'),'muted'));
            const {fs,media,first}=lookup.get(p),detailActions=make('div',null,'actions');
            if(p.htmlPostPath&&p.htmlStatus!=='missing'&&p.htmlStatus!=='mismatch'&&!data.online)detailActions.append(link(p.htmlPostPath,'Samostatný HTML příspěvek'));
            if(cloudLink({driveId:p.htmlDriveId}))detailActions.append(link(cloudLink({driveId:p.htmlDriveId}),'HTML na Google Disku'));
            if(media.length)detailActions.append(button('Prezentace příspěvku',()=>{open(first);startSlideshow(true);}));
            box.append(detailActions);
            function section(label,open=true){const d=make('details',null,'detail-section');d.open=open;d.append(make('summary',label));box.append(d);return d;}
            const content=cleanText(p.contentHtml);if(content)section('Text příspěvku').append(make('div',content,'post-detail'));
            const images=media.filter(f=>f.type==='image');
            if(images.length){const area=make('div',null,'detail-images');for(const f of images)area.append(mediaThumb(p,f,first+media.indexOf(f),'detail-thumb'));section('Obrázky ('+images.length+')').append(area);}
            const attachments=fs.filter(f=>f.type!=='image'||!available(f));if(attachments.length){const area=section('Přílohy a další média ('+attachments.length+')');for(const f of attachments)area.append(fileLine(f));}
            if(p.commentsText){const area=section('Komentáře ('+(p.commentsCount||0)+')',false),input=make('input'),out=make('div',p.commentsText,'post-detail');input.type='search';input.placeholder='Hledat v komentářích…';input.setAttribute('aria-label','Hledat v komentářích');input.oninput=()=>{const terms=words(input.value);out.textContent=String(p.commentsText).split('\n').filter(line=>terms.every(t=>normalize(line).includes(t))).join('\n')||'Nic nenalezeno.';};area.append(input,out);}
            const n=filtered.indexOf(p);$('detailPrev').disabled=n<=0;$('detailNext').disabled=n>=filtered.length-1;$('detailView').hidden=false;document.body.style.overflow='hidden';$('detailScroll').scrollTop=0;put('lastDetail',id(p));
        }
        function closeDetail(){detailPost=null;$('detailView').hidden=true;$('detailBody').textContent='';if($('modal').hidden)document.body.style.overflow='';detailTrigger?.focus?.({preventScroll:true});detailTrigger=null;}
        $('detailClose').onclick=closeDetail;$('detailPrev').onclick=()=>{const n=filtered.indexOf(detailPost);if(n>0)showDetail(filtered[n-1],false);};$('detailNext').onclick=()=>{const n=filtered.indexOf(detailPost);if(n>=0&&n<filtered.length-1)showDetail(filtered[n+1],false);};
        $('detailView').onclick=e=>{if(e.target===$('detailView'))closeDetail();};
        let slideScope=null;
        function open(n){
            if(!slides.length)return;
            if($('modal').hidden){openTrigger=document.activeElement;slideScope=null;}
            position=(n+slides.length)%slides.length;zoom=1;pan={x:0,y:0};$('modal').hidden=false;document.body.style.overflow='hidden';show();
        }
        function show(){
            const item=slides[position];if(!item)return;
            const stage=$('stage');stage.textContent='';$('dimensions').textContent=sizeLabel(item.f.size);
            const node=make(data.online&&item.f.type!=='image'?'p':item.f.type==='image'?'img':item.f.type);
            if(node.tagName==='P')node.textContent='Video/audio otevři odkazem Originál na Disku.';else{
                if(node.tagName==='IMG'){node.alt=item.f.fileName||item.p.title;node.addEventListener('load',()=>{if(node.isConnected)$('dimensions').textContent=node.naturalWidth+' × '+node.naturalHeight+' px'+(data.online?' (načtený obraz)':'')+(sizeLabel(item.f.size)?' · '+sizeLabel(item.f.size):'');});}
                if(item.f.type!=='image'){node.controls=true;node.preload='metadata';}mediaSource(node,item.f);
            }
            node.id='active-media';stage.append(node);$('slideTitle').textContent=item.p.title+' · '+(position+1)+' / '+slides.length;
            const href=cloudLink(item.f)||(!data.online?item.f.relativePath:'');if(href)$('origin').href=href;else $('origin').removeAttribute('href');$('origin').textContent=href?'Originální soubor':'Soubor není dostupný';
            put('last',{id:id(item.p),path:item.f.relativePath});transform();
            const strip=$('slideThumbs');strip.textContent='';const group=lookup.get(item.p);
            if(group){for(let i=0;i<group.media.length;i++){const f=group.media[i],n=group.first+i,b=f.type==='image'?mediaThumb(item.p,f,n,'strip-thumb'):button(f.type==='video'?'▶':'♪',()=>open(n),'strip-control');if(n===position)b.classList.add('selected');strip.append(b);}queueMicrotask(()=>strip.querySelector('.selected')?.scrollIntoView?.({block:'nearest',inline:'nearest'}));}
        }
        function transform(){const n=$('active-media');if(n?.tagName==='IMG')n.style.transform='translate('+pan.x+'px,'+pan.y+'px) scale('+zoom+')';}
        function step(by){if(slideScope){const group=lookup.get(slideScope);if(group?.media.length){const n=((position-group.first+by)%group.media.length+group.media.length)%group.media.length;open(group.first+n);return;}}open(position+by);}
        function stepPost(by){if(!slides.length)return;slideScope=null;const start=slides[position].p;for(let n=1;n<slides.length;n++){const i=(position+by*n+slides.length*2)%slides.length;if(slides[i].p!==start){open(lookup.get(slides[i].p).first);return;}}}
        function stopSlideshow(){clearInterval(timer);timer=null;slideScope=null;$('play').textContent='Prezentace';}
        function startSlideshow(onlyPost=false){stopSlideshow();slideScope=onlyPost?slides[position]?.p:null;timer=setInterval(()=>step(1),Math.max(1,Number($('interval').value)||5)*1000);$('play').textContent='Zastavit';}
        function close(){stopSlideshow();if(document.fullscreenElement===$('modal'))document.exitFullscreen?.();$('stage').textContent='';$('slideThumbs').textContent='';$('modal').hidden=true;if(!detailPost)document.body.style.overflow='';openTrigger?.focus?.({preventScroll:true});openTrigger=null;}
        $('prev').onclick=()=>step(-1);$('next').onclick=()=>step(1);$('prevPost').onclick=()=>stepPost(-1);$('nextPost').onclick=()=>stepPost(1);$('close').onclick=close;
        function gotoPage(n){page=Math.max(0,n);render();window.scrollTo(0,0);}
        $('pagePrev').onclick=()=>gotoPage(page-1);$('pageNext').onclick=()=>gotoPage(page+1);$('pageJump').onchange=()=>gotoPage((Number($('pageJump').value)||1)-1);
        $('pageSize').onchange=()=>{pageSize=Number($('pageSize').value);put('pageSize',pageSize);gotoPage(0);};
        $('plus').onclick=()=>{zoom=Math.min(8,zoom*1.25);transform();};$('minus').onclick=()=>{zoom=Math.max(.2,zoom/1.25);transform();};
        $('fit').onclick=()=>{zoom=1;pan={x:0,y:0};$('active-media')?.classList.remove('native');transform();};
        $('native').onclick=()=>{const n=$('active-media');if(n?.tagName==='IMG'){n.classList.toggle('native');zoom=1;pan={x:0,y:0};transform();}};
        $('full').onclick=()=>{if(document.fullscreenElement)document.exitFullscreen?.();else $('modal').requestFullscreen?.();};
        $('play').onclick=()=>timer?stopSlideshow():startSlideshow(false);$('playPost').onclick=()=>startSlideshow(true);
        $('resume').onclick=()=>{const last=read('last',null);let n=slides.findIndex(x=>last&&(id(x.p)===last.id||legacyId(x.p)===last.id)&&x.f.relativePath===last.path);if(n>=0)open(n);else if(last){const p=all.find(p=>id(p)===last.id||legacyId(p)===last.id);if(p){$('resetFilters').click();n=slides.findIndex(x=>x.p===p&&x.f.relativePath===last.path);if(n>=0)open(n);}}};
        $('stage').addEventListener('wheel',e=>{if($('active-media')?.tagName==='IMG'){e.preventDefault();zoom=Math.max(.2,Math.min(8,zoom*(e.deltaY<0?1.12:.9)));transform();}},{passive:false});
        let drag=null,ignoreBackdropUntil=0;
        $('stage').addEventListener('pointerdown',e=>{if(e.target!==$('active-media')||e.target.tagName!=='IMG')return;drag={x:e.clientX,y:e.clientY,px:pan.x,py:pan.y,touch:e.pointerType==='touch',moved:false};e.target.setPointerCapture?.(e.pointerId);});
        $('stage').addEventListener('pointermove',e=>{if(!drag)return;const dx=e.clientX-drag.x,dy=e.clientY-drag.y;if(Math.abs(dx)+Math.abs(dy)>5)drag.moved=true;if(!drag.touch||zoom!==1){pan={x:drag.px+dx,y:drag.py+dy};transform();}});
        $('stage').addEventListener('pointerup',e=>{if(drag?.moved){ignoreBackdropUntil=Date.now()+350;if(drag.touch&&zoom===1&&Math.abs(e.clientX-drag.x)>60)step(e.clientX-drag.x>0?-1:1);}drag=null;});
        $('stage').addEventListener('pointercancel',()=>drag=null);
        $('stage').addEventListener('dblclick',e=>{if(e.target===$('active-media')&&e.target.tagName==='IMG'){zoom=zoom===1?2:1;pan={x:0,y:0};transform();}});
        $('modal').addEventListener('click',e=>{if(Date.now()>ignoreBackdropUntil&&(e.target===$('stage')||e.target===$('modal')))close();});
        document.addEventListener('keydown',e=>{if(!$('modal').hidden){if(e.key==='Escape')close();if(e.key==='ArrowLeft')step(-1);if(e.key==='ArrowRight')step(1);return;}if(detailPost&&e.key==='Escape')closeDetail();if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();$('search').focus();}});
        let searchTimer;for(const k of filterKeys)$(k).addEventListener(k==='search'?'input':'change',()=>{page=0;clearTimeout(searchTimer);if(k==='search')searchTimer=setTimeout(render,180);else render();});
        $('clearSearch').onclick=()=>{$('search').value='';page=0;render();$('search').focus();};
        $('resetFilters').onclick=()=>{for(const k of filterKeys)if(k!=='sort'&&k!=='layout')$(k).value='';page=0;render();};
        $('toTop').onclick=()=>window.scrollTo({top:0,behavior:'smooth'});
        $('prefExport').onclick=()=>{
            const payload=JSON.stringify({format:'patreon-gallery-preferences',version:1,preferences,filters:read('filters',{}),last:read('last',null),view:{pageSize,density:Number(density.value),compact:compact.checked,hideMeta:hideMeta.checked,rememberSort:$('rememberSort').checked,filtersOpen:!toolbar.hidden}},null,2);
            const url=URL.createObjectURL(new Blob([payload],{type:'application/json'})),a=make('a');a.href=url;a.download='Patreon-gallery-preferences.json';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),2000);
        };
        $('prefImport').onclick=()=>$('prefFile').click();
        $('prefFile').onchange=async e=>{
            try{
                const f=e.target.files[0];if(!f)return;if(f.size>10000000)throw new Error('Záloha je příliš velká');
                const value=JSON.parse(await f.text());if(value?.format!=='patreon-gallery-preferences'||value.version!==1||!value.preferences||typeof value.preferences!=='object')throw new Error('Neplatná záloha');
                const allowed=new Map(all.flatMap(p=>[[id(p),p],[legacyId(p),p]]));let count=0;
                for(const [k,v] of Object.entries(value.preferences)){if(!allowed.has(k)||!v||typeof v!=='object')continue;const post=allowed.get(k);if(!post)continue;preferences[id(post)]={favorite:v.favorite===true,hidden:v.hidden===true,rating:Math.min(5,Math.max(0,Math.floor(Number(v.rating)||0))),tags:String(v.tags||'').slice(0,1000)};count++;}
                put('prefs',preferences);if(value.last&&typeof value.last.id==='string'&&typeof value.last.path==='string')put('last',value.last);
                for(const k of filterKeys)if(typeof value.filters?.[k]==='string'){const el=$(k),v=value.filters[k];if(el.tagName!=='SELECT'||[...el.options].some(o=>o.value===v))el.value=v;}
                const view=value.view;if(view&&typeof view==='object'){if([0,10,25,50,100,200,500].includes(view.pageSize)||Number.isInteger(view.pageSize)&&view.pageSize>=10&&view.pageSize<=500){if(![...$('pageSize').options].some(o=>o.value===String(view.pageSize)))option($('pageSize'),String(view.pageSize),String(view.pageSize));pageSize=view.pageSize;$('pageSize').value=String(pageSize);put('pageSize',pageSize);}if(Number.isFinite(view.density))density.value=String(Math.max(140,Math.min(360,view.density)));compact.checked=!!view.compact;hideMeta.checked=!!view.hideMeta;$('rememberSort').checked=!!view.rememberSort;put('rememberSort',$('rememberSort').checked);toolbar.hidden=!view.filtersOpen;put('filtersOpen',!toolbar.hidden);$('filtersToggle').setAttribute('aria-expanded',String(!toolbar.hidden));displayOptions();}
                page=0;render();alert('Obnoveno nastavení '+count+' příspěvků.');
            }catch(err){alert('Import: '+err.message);}finally{e.target.value='';}
        };
        render();
        // Keep the gallery scroll position on a normal reload/return from an original file.
        try{window.scrollTo(0,Math.max(0,Number(read('scroll',0))||0));}catch{}
        let scrollTimer;window.addEventListener('scroll',()=>{clearTimeout(scrollTimer);scrollTimer=setTimeout(()=>{if(detailPost||!$('modal').hidden)return;put('scroll',window.scrollY);const y=document.querySelector('header').getBoundingClientRect().bottom+12;const card=[...$('grid').children].find(el=>{const r=el.getBoundingClientRect();return r.bottom>y&&r.top<window.innerHeight;});if(card)put('scrollAnchor',{id:card.dataset.postId,top:card.getBoundingClientRect().top});},150);},{passive:true});
    }

    function buildGallery(name,posts,online=false,diagnostic='',live=false) {
        const payload=JSON.stringify({name,posts,online,diagnostic,live,pageSize:settings.galleryPageSize}).replace(/</g,'\\u003c');
        return `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' file: data:; media-src 'self' file:"><title>${escapeHtml(name)} | Patreon archiv</title>
<style>
*{box-sizing:border-box}[hidden]{display:none!important}:root{--tile:220px}body{--bg:#101217;--panel:#1b2029;--text:#edf1f7;--muted:#a4aebc;--border:#364050;--accent:#77b7ff;margin:0;background:var(--bg);color:var(--text);font:14px system-ui,sans-serif}body.light{--bg:#eef2f6;--panel:#fff;--text:#17212d;--muted:#576475;--border:#cbd5e1;--accent:#075ea9}header{position:sticky;top:0;z-index:2;background:var(--panel);padding:8px clamp(8px,2vw,28px);border-bottom:1px solid var(--border)}h1{font-size:17px;margin:0;font-weight:650;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}h2{font-size:15px;margin:0 0 5px;line-height:1.35}.topbar,.filters,.actions,.tools,.pager{display:flex;gap:6px;align-items:center;flex-wrap:wrap}.topbar{margin-bottom:5px}.topbar h1{flex:1 1 180px}.topbar #stats{margin:0}.searchbar{display:flex;align-items:center;gap:5px;flex:1 1 180px;min-width:120px}.searchbar input{flex:1;min-width:80px}input,select,button,a{font:inherit}input,select,button{padding:5px 8px;min-height:30px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:6px}button{cursor:pointer}button:hover,select:hover{border-color:var(--accent)}a{color:var(--accent);text-decoration:none;overflow-wrap:anywhere}a:hover{text-decoration:underline}button:focus-visible,input:focus-visible,select:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.filters{padding:8px 0 2px;margin-top:6px;border-top:1px solid var(--border)}.filters label{display:flex;align-items:center;gap:4px;font-size:12px}.filters input[type=checkbox]{min-height:0}.filters input[type=range]{width:90px;padding:0;min-height:22px}.muted,#stats{color:var(--muted);font-size:12px}.grid,.mosaic,.list,.timeline{padding:12px clamp(8px,2vw,28px);display:grid;gap:10px;grid-template-columns:repeat(auto-fill,minmax(min(100%,var(--tile)),1fr))}.mosaic{display:block;columns:var(--tile);column-gap:10px}.mosaic article{break-inside:avoid;margin-bottom:10px}.mosaic .thumb{height:auto;max-height:420px;object-fit:contain}.list,.timeline{grid-template-columns:1fr}.list article{display:flex;align-items:stretch}.list .card-thumbs,.list article>.placeholder{width:min(230px,38%);flex-shrink:0}.list .thumb{height:112px}.timeline article{border-left:4px solid var(--accent)}.post{min-width:0;background:var(--panel);border:1px solid var(--border);border-radius:9px;overflow:hidden;content-visibility:auto;contain-intrinsic-size:auto 270px}.mosaic .post{content-visibility:visible}.body{padding:9px;min-width:0;flex:1}.post-title{border:0;min-height:0;background:transparent;padding:0;text-align:left;color:var(--text);line-height:1.3;overflow-wrap:anywhere;font-weight:650}.card-thumbs{display:flex;gap:2px;background:#090b10;min-width:0}.thumb-button{padding:0;border:0;min-height:0;background:#090b10;display:block;width:100%;border-radius:0;overflow:hidden;flex:1;min-width:0}.thumb{width:100%;height:clamp(115px,var(--tile),220px);object-fit:contain;display:block;cursor:zoom-in}.side-thumbs{display:flex;flex-direction:column;gap:2px;width:30%;flex-shrink:0}.side-thumbs .thumb-button{flex:1}.side-thumbs .thumb{height:calc(clamp(115px,var(--tile),220px)/2 - 1px)}.placeholder{height:115px;width:100%;display:grid;place-items:center;color:var(--muted);background:var(--bg)}.tags{display:flex;gap:3px;flex-wrap:wrap;margin:3px 0}.tag{border:0;background:transparent;padding:1px 3px;min-height:0;font-size:11px;color:var(--accent)}.actions{margin-top:5px}.actions button,.actions select,.actions summary{padding:4px 6px;font-size:12px;min-height:26px}.favorite{color:#e9ba62}.file{margin:6px 0;display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}.file-icon{color:var(--muted)}.post-detail{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.55}.more summary{cursor:pointer}.more[open]{flex-basis:100%}.status{font-size:11px;margin:3px 0}.status.good{color:#69bd88}.status.warn{color:#e5a84c}.light .status.good{color:#17653a}.light .status.warn{color:#8e5300}.compact .body{padding:5px}.compact .side-thumbs{display:none}.compact .thumb{height:clamp(85px,calc(var(--tile)*.65),150px)}.compact .status,.compact .tags,.hide-meta .meta{display:none}.compact .post{contain-intrinsic-size:auto 190px}.compact .actions{gap:3px}.compact .actions button,.compact .actions summary{min-height:24px;padding:2px 4px}mark{background:#e8c665;color:#161616;border-radius:2px}button:disabled{opacity:.5;cursor:default}.media-error{outline:1px dashed #9f7272}#empty{text-align:center;padding:32px}.pager{justify-content:center;padding:9px}.pager input{width:70px}#moreCards{display:block;margin:10px auto}#toTop{position:fixed;bottom:12px;right:12px;z-index:1;box-shadow:0 3px 10px #0005}#detailView,#modal{position:fixed;inset:0;background:#08090dee;display:flex;flex-direction:column;color:var(--text)}#detailView{z-index:8;align-items:center;justify-content:center;padding:12px}#detailScroll{background:var(--panel);border:1px solid var(--border);border-radius:10px;max-width:1050px;width:100%;height:min(90vh,100%);overflow:auto}#detailScroll>.tools{position:sticky;top:0;background:var(--panel);padding:8px;z-index:1;border-bottom:1px solid var(--border)}#detailBody{padding:14px;overflow-wrap:anywhere}#detailBody h2{font-size:20px}.detail-section{margin:10px 0;border:1px solid var(--border);border-radius:8px;padding:9px}.detail-section summary{cursor:pointer;font-weight:600;margin-bottom:5px}.detail-images{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,125px),1fr));gap:7px}.detail-thumb{height:116px;width:100%;object-fit:contain;display:block}.detail-section input{width:100%;margin-bottom:6px}#modal{z-index:9;color:#edf1f7;background:#08090dee}#modal .tools{padding:6px;background:#1a202b}#modal button,#modal input{background:#101217;color:#edf1f7;border-color:#364050}#modal a{color:#77b7ff}#stage{flex:1;min-height:0;overflow:hidden;display:flex;align-items:center;justify-content:center;touch-action:none}#stage img{max-width:95%;max-height:96%;object-fit:contain;cursor:grab;user-select:none;-webkit-user-drag:none}#stage img.native{max-width:none;max-height:none}#stage video{max-width:95%;max-height:96%}#stage audio{width:min(90%,650px)}#slideTitle{flex:1;min-width:130px}#interval{width:58px}#dimensions{font-size:12px;color:#a4aebc}#slideThumbs{display:flex;gap:4px;overflow-x:auto;min-height:0;max-height:78px;background:#151922;padding:4px}#slideThumbs .thumb-button,#slideThumbs .strip-control{width:64px;flex:0 0 64px;border:2px solid transparent}#slideThumbs .selected{border-color:#77b7ff}.strip-thumb{width:60px;height:60px;object-fit:contain;display:block}
@media(max-width:600px){header{padding:6px}.topbar h1{font-size:15px;flex:1 1 100%}.topbar #stats{font-size:10px}.filters{max-height:48vh;overflow:auto}.grid,.timeline,.list{gap:6px;padding:6px;grid-template-columns:repeat(auto-fill,minmax(min(100%,145px),1fr))}.list,.timeline{grid-template-columns:1fr}.thumb{height:135px}.side-thumbs .thumb{height:66px}.list .card-thumbs{width:36%}.body{padding:6px}.detail-images{grid-template-columns:repeat(auto-fill,minmax(100px,1fr))}#detailView{padding:3px}#detailScroll{height:98vh}#modal .tools{gap:3px}#modal button{padding:4px;min-height:27px}}
</style></head><body><header>
<div class="topbar"><h1>${escapeHtml(name)}</h1><p id="stats"></p><button id="theme" title="Světlý / tmavý režim" aria-label="Přepnout světlý a tmavý režim">◐</button></div>
<div class="topbar"><div class="searchbar"><input id="search" type="search" placeholder="Hledat příspěvky…" aria-label="Vyhledávání"><button id="clearSearch" title="Vymazat hledání" aria-label="Vymazat hledání">×</button></div><select id="sort" aria-label="Řazení"><option value="newest">Nejnovější</option><option value="oldest">Nejstarší</option><option value="title">Název</option><option value="rating">Hodnocení</option></select><button id="filtersToggle" aria-controls="filtersPanel" aria-expanded="false">Filtry ▾</button><label>Na stránku <select id="pageSize" aria-label="Počet příspěvků na stránku"></select></label></div>
<div id="filtersPanel" class="filters" hidden><select id="creator" aria-label="Autor"><option value="">Všichni autoři</option></select><select id="tag" aria-label="Tag"><option value="">Všechny tagy</option></select><select id="mode" aria-label="Oblíbené a skryté"><option value="">Vše</option><option value="favorites">Oblíbené</option><option value="hidden">Skryté</option></select><select id="year" aria-label="Rok"><option value="">Všechny roky</option></select><select id="month" aria-label="Měsíc"><option value="">Všechny měsíce</option></select><label>Od <input id="dateFrom" type="date" aria-label="Od data"></label><label>Do <input id="dateTo" type="date" aria-label="Do data"></label><select id="typeFilter" aria-label="Typ souboru"><option value="">Všechny typy</option><option value="image">Obrázky</option><option value="audio">Audio</option><option value="video">Video</option><option value="file">Přílohy / dokumenty</option><option value="web">HTML / odkaz</option></select><select id="statusFilter" aria-label="Stav archivace"><option value="">Všechny stavy</option><option value="complete">Dokončené</option><option value="incomplete">Nedokončené / nedostupné</option><option value="locked">Uzamčené</option><option value="unavailable">Nedostupné</option><option value="missing">Chybějící soubory</option><option value="mismatch">Poškozené soubory</option></select><select id="ratingFilter" aria-label="Minimální hodnocení"><option value="">Všechna hodnocení</option><option value="1">★ a více</option><option value="2">★★ a více</option><option value="3">★★★ a více</option><option value="4">★★★★ a více</option><option value="5">★★★★★</option></select><select id="layout" aria-label="Zobrazení"><option value="grid">Mřížka</option><option value="list">Seznam</option><option value="mosaic">Mozaika</option><option value="timeline">Časová osa</option></select><label>Náhledy <input id="density" type="range" min="140" max="360" step="10"></label><label><input id="compact" type="checkbox"> Kompaktní</label><label><input id="hideMeta" type="checkbox"> Skrýt údaje</label><label><input id="rememberSort" type="checkbox"> Pamatovat řazení</label><button id="resetFilters">Vymazat filtry</button><button id="resume">Pokračovat v prohlížení</button><button id="prefExport">Export nastavení</button><button id="prefImport">Import nastavení</button><input id="prefFile" type="file" accept=".json,application/json" hidden></div></header>
<main id="grid" class="grid"></main><button id="moreCards" hidden>Zobrazit další</button><nav class="pager" id="pagination"><button id="pagePrev">◀ Předchozí</button><span id="pageInfo"></span><label>Strana <input id="pageJump" type="number" min="1"></label><button id="pageNext">Další ▶</button></nav><p id="empty" hidden>Žádné odpovídající příspěvky.</p><button id="toTop" title="Nahoru" aria-label="Nahoru">↑</button>
<div id="detailView" hidden role="dialog" aria-modal="true" aria-label="Detail příspěvku"><div id="detailScroll"><div class="tools"><button id="detailPrev">◀ Předchozí</button><button id="detailNext">Další ▶</button><button id="detailClose">Zpět do galerie ×</button></div><div id="detailBody"></div></div></div>
<div id="modal" hidden role="dialog" aria-modal="true" aria-label="Prohlížeč médií"><div class="tools"><strong id="slideTitle"></strong><button id="prevPost" title="Předchozí příspěvek">◀◀</button><button id="prev" title="Předchozí obrázek">◀</button><button id="next" title="Další obrázek">▶</button><button id="nextPost" title="Další příspěvek">▶▶</button><button id="minus">−</button><button id="plus">+</button><button id="fit">Přizpůsobit</button><button id="native">100 %</button><button id="full">Celá obrazovka</button><span id="dimensions"></span><label>Interval <input id="interval" type="number" min="1" value="5"></label><button id="play">Prezentace</button><button id="playPost">Jen příspěvek</button><a id="origin" target="_blank" rel="noopener noreferrer">Originál</a><button id="close">Zavřít ×</button></div><div id="stage"></div><div id="slideThumbs" aria-label="Snímky příspěvku"></div></div>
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
    async function openDriveCatalog(tab=null){
        if(!driveEnabled()||!validDrivePair(drivePair)||STATE.isRunning||galleryBusy||drivePairBusy||destinationLock){addLog('Online galerii otevři po ukončení stahování a kontroly.','warn');return;}
        tab||=window.open('about:blank','_blank');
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
        const sizeFor=p=>entries.find(f=>f.path===p&&f.done)?.size??null;
        const entry=scope.posts?.[record.id];return {...record,creator:scope.creator,archiveStatus:entry?.complete?'complete':entry?.status||'partial',comments:undefined,
            htmlDriveId:driveIdFor(record.htmlPostPath),htmlStatus:statusFor(record.htmlPostPath),
            htmlPostPath:mapPath(record.htmlPostPath),
            images:(record.images||[]).filter(f=>validPath(f.relativePath)).map(f=>({...f,relativePath:mapPath(f.relativePath),driveId:driveIdFor(f.relativePath),integrity:statusFor(f.relativePath),size:sizeFor(f.relativePath),archivePath:scope.folder+'/'+f.relativePath,origUrl:undefined})),
            attachments:(record.attachments||[]).filter(f=>validPath(f.relativePath)).map(f=>({...f,relativePath:mapPath(f.relativePath),driveId:driveIdFor(f.relativePath),integrity:statusFor(f.relativePath),size:sizeFor(f.relativePath),archivePath:scope.folder+'/'+f.relativePath,url:undefined})),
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
        // Catalog is committed independently by saveCatalogCheckpoint.
        let result;
        if(STATE.isRunning&&STATE.shouldStop)return false;
        const own=STATE.galleryCatalog.map(p=>galleryRecord(p,activeScope,false));
        // Live gallery uses lazy, private GAS requests. Manual exports embed bounded thumbnails.
        const diagnostic=cloud?(STATE.isRunning?'Pro živé náhledy otevři Online katalog v downloaderu.':await embedDriveThumbs(own)):'';
        if(STATE.isRunning&&STATE.shouldStop)return false;
        result=await saveArchiveText(buildGallery(STATE.creatorName,own,cloud,diagnostic),STATE.baseFolder+'/gallery.html');
        if(!result.ok)throw new Error('Zápis vlastní galerie selhal: '+(result.error||'neznámá chyba'));
        if(!settings.centralGallery)return true;
        // Serialize only the central output, never the downloads. Snapshot AFTER acquiring the lock.
        return navigator.locks.request('pdl-central-26:'+archiveTarget(),async()=>{
            if(STATE.isRunning&&STATE.shouldStop)return false;
            persistArchive();
            const combined=freshArchive();
            // Legacy catalog fallback is read-only while other scopes are in use.
            if(!cloud&&GM_getValue(LEGACY_ROOT_KEY,'')===rootId)for(const k of GM_listValues()){
                const m=k.match(/^patreon_catalog_(.+)_(Patreon\/[^/]+)$/);if(!m)continue;
                const catalog=GM_getValue(k,[]),key=archiveKey(m[1],m[2],archiveTarget());
                if(!combined.scopes[key]&&Array.isArray(catalog)){const scope={creator:m[1],folder:m[2],target:archiveTarget(),posts:{}};migrateCatalog(scope,catalog);combined.scopes[key]=scope;}
            }
            const all=Object.values(combined.scopes).filter(s=>validPath(s.folder)&&s.target===archiveTarget()).flatMap(scope=>Object.values(scope.posts).filter(p=>p.record).map(p=>galleryRecord(p.record,scope,true)));
            const embedded=new Map(own.flatMap(p=>[...p.images,...p.attachments]).filter(f=>f.embeddedThumb).map(f=>[f.archivePath,f.embeddedThumb]));
            for(const p of all)for(const f of [...p.images,...p.attachments])if(embedded.has(f.archivePath))f.embeddedThumb=embedded.get(f.archivePath);
            if(STATE.isRunning&&STATE.shouldStop)return false;
            const central=await saveArchiveText(buildGallery('Patreon – všichni autoři',all,cloud,diagnostic),'Patreon-gallery.html');
            if(!central.ok)throw new Error('Zápis centrální galerie selhal: '+(central.error||'neznámá chyba'));
            return true;
        });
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
