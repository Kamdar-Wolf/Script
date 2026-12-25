// Kamdar-Wolf / Patreon Downloader – private Drive bridge v2.4 (protocol PDL2 unchanged).
// For a new installation no code edit is necessary. A folder in My Drive is created automatically.
// Optional: enter an existing folder ID or its Google Drive URL, or change the default name.
const PDL_FOLDER_ID = '';
// Optional: paste the deployed web app /exec URL if automatic detection fails.
const PDL_WEB_APP_URL = '';
const PDL_DEFAULT_FOLDER = 'Patreon-archiv';
const PDL_FOLDER_MIME = 'application/vnd.google-apps.folder';
const PDL_FIELDS = 'id,name,mimeType,size,sha256Checksum,trashed,capabilities(canAddChildren,canEdit)';
const PDL_BASE = 'https://www.googleapis.com/drive/v3/files';

function pdlFolderId_(value) {
  const raw = String(value || '').trim();
  if (!raw || raw === 'VLOZTE_ID_SLOZKY') return '';
  const link = raw.match(/^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([\w-]{10,})(?:[/?#].*)?$/);
  const id = link ? link[1] : raw;
  if (!/^[\w-]{10,}$/.test(id)) throw new Error('Neplatné ID nebo odkaz na složku Google Disku.');
  return id;
}
function pdlSetupEndpoint_() {
  const manual = String(PDL_WEB_APP_URL || '').trim();
  const detected = String(ScriptApp.getService().getUrl() || '').trim();
  const url = manual || detected;
  if (!url || !/^https:\/\/script\.google\.com\/(?:macros(?:\/u\/\d+)?|a\/macros\/[^/]+)\/s\/[\w-]+\/exec$/.test(url)) {
    throw new Error(manual ? 'PDL_WEB_APP_URL není platná adresa webové aplikace /exec.' : 'Automatická detekce URL selhala (' + (detected ? 'neočekávaný formát URL' : 'prázdná URL') + '). Projekt nasaď jako webovou aplikaci nebo vlož její adresu /exec do PDL_WEB_APP_URL v Code.gs a spusť setupPatreonDrive znovu.');
  }
  // The actual public endpoint must respond without any Google login or secret.
  // This detects the most common bad deployment before handing out a pairing code.
  let response, info;
  try {
    response = UrlFetchApp.fetch(url, {method:'get',muteHttpExceptions:true,followRedirects:true});
    info = JSON.parse(response.getContentText());
  } catch (_) {
    throw new Error('Nasazená aplikace nevrací veřejné rozhraní. V nasazení zvol Spustit jako: Já, Přístup: Kdokoli, a vytvoř novou verzi.');
  }
  if (response.getResponseCode() !== 200 || info.service !== 'Patreon Drive Bridge' || info.version !== 2) {
    throw new Error('Nasazená je stará verze nebo nemá veřejný přístup. Nasadit → Spravovat nasazení → Upravit → Nová verze; přístup Kdokoli.');
  }
  return url;
}
function pdlSetupFolder_(properties) {
  const explicit = pdlFolderId_(PDL_FOLDER_ID);
  if (explicit) return explicit;
  // Respect an existing installation; do not silently change its archive root.
  const existing = properties.getProperty('PDL_ROOT');
  if (existing) return existing;
  const root = DriveApp.getRootFolder();
  const matches = root.getFoldersByName(PDL_DEFAULT_FOLDER);
  if (matches.hasNext()) {
    const folder = matches.next();
    if (matches.hasNext()) throw new Error('V kořeni Disku je více složek Patreon-archiv. Vyber jednu pomocí PDL_FOLDER_ID.');
    return folder.getId();
  }
  return root.createFolder(PDL_DEFAULT_FOLDER).getId();
}
function setupPatreonDrive() {
  // Check deployment and service before creating folders or rotating a key.
  const endpoint = pdlSetupEndpoint_();
  if (typeof Drive === 'undefined') throw new Error('V editoru u Služby klikni +, vyber Drive API (v3) a přidej ji. Manifest se nemusí upravovat.');
  const props = PropertiesService.getScriptProperties();
  try { pdlGet_('root'); } catch (e) { throw new Error('Drive API není dostupné. ' + (e.pdlCode ? e.message : 'Zkontroluj službu Drive API a autorizaci.')); }
  const id = pdlSetupFolder_(props);
  let folder;
  try { folder = pdlGet_(id); }
  catch (e) { throw new Error('Google Drive API není dostupné nebo složka není přístupná. ' + (e.pdlCode ? e.message : 'Zkontroluj službu Drive API a autorizaci.')); }
  if (folder.mimeType !== PDL_FOLDER_MIME || folder.trashed || !folder.capabilities?.canAddChildren) {
    throw new Error('Vyber zapisovatelnou složku na Disku.');
  }
  const code = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  props.setProperties({PDL_ROOT: id, PDL_SECRET_HASH: pdlHash_(code)});
  console.log('Autorizovaná složka: ' + folder.name);
  console.log('Zkopíruj celý následující řádek od PDL2| až do konce. Je soukromý:');
  console.log('PDL2|' + endpoint + '|' + code);
}

function revokePatreonDrive() {
  PropertiesService.getScriptProperties().deleteProperty('PDL_SECRET_HASH');
  console.log('Párování zrušeno. Pro nový kód spusťte setupPatreonDrive.');
}

function pdlHash_(text) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)
      .map(x => ('0' + ((x + 256) % 256).toString(16)).slice(-2)).join('');
}
function pdlEqual_(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function pdlJson_(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}
function pdlErr_(code, message) {
  const error = new Error(message); error.pdlCode = code; return error;
}
function doGet() {
  return pdlJson_({service:'Patreon Drive Bridge',version:2,revision:'2.4.0',configured:!!PropertiesService.getScriptProperties().getProperty('PDL_SECRET_HASH'),message:'Služba je dostupná. Párování proveď v Patreon Downloaderu.'});
}
function doPost(e) {
  let lock;
  try {
    const body = e?.postData?.contents;
    if (!body || body.length > 20000) throw pdlErr_('BAD_REQUEST','Neplatný požadavek.');
    let req;
    try { req = JSON.parse(body); } catch (_) { throw pdlErr_('BAD_REQUEST','Neplatný JSON.'); }
    const props = PropertiesService.getScriptProperties();
    const id = props.getProperty('PDL_ROOT'), secret = props.getProperty('PDL_SECRET_HASH');
    if (!id) throw pdlErr_('NOT_SETUP','Spusť setupPatreonDrive v editoru Apps Script.');
    if (!secret || !req || typeof req.token !== 'string' || !/^[a-f0-9]{64}$/i.test(req.token) || !pdlEqual_(pdlHash_(req.token),secret)) {
      throw pdlErr_('AUTH','Párovací kód je neplatný nebo byl zrušen.');
    }
    if (req.action === 'ping') {
      const root = pdlGet_(id);
      if (root.trashed || root.mimeType !== PDL_FOLDER_MIME || !root.capabilities?.canAddChildren) throw pdlErr_('FOLDER','Složka není zapisovatelná.');
      return pdlJson_({ok:true,version:1,bridgeVersion:2,revision:'2.4.0',rootId:id,rootName:root.name});
    }
    if (req.rootId !== id) throw pdlErr_('FOLDER','Cílová složka se změnila. Proveďte nové párování.');
    // Validate the root on every authenticated file operation, including reads.
    const root=pdlGet_(id);
    if(root.trashed || root.mimeType!==PDL_FOLDER_MIME) throw pdlErr_('FOLDER','Kořen archivu není dostupný.');
    if(req.action==='audit'){
      if(!Array.isArray(req.paths)||req.paths.length>40)throw pdlErr_('BAD_REQUEST','Neplatná dávka cest.');
      const directories=new Map();
      const results=req.paths.map(path=>{
        try { const file=pdlAuditResolve_(id,pdlPath_(path),directories);return {path,file:pdlMetadata_(file)}; }
        catch(e){return {path,error:e.pdlCode||'SERVER'};}
      });
      return pdlJson_({ok:true,results});
    }
    if (!['stat','begin','thumbnail','catalog','image'].includes(req.action)) throw pdlErr_('BAD_REQUEST','Nepodporovaná akce.');
    const parts = pdlPath_(req.path);
    if(req.action==='catalog'||req.action==='image'){
      const file=pdlResolve_(id,parts,false);
      if(!file||file.trashed||!Number(file.size))return pdlJson_({ok:true,reason:'NOT_FOUND'});
      if(req.action==='catalog'){
        if(parts[parts.length-1]!=='catalog.json')throw pdlErr_('PATH','Povolen je pouze catalog.json.');
        if(Number(file.size)>8000000)return pdlJson_({ok:true,reason:'TOO_LARGE'});
        const raw=DriveApp.getFileById(file.id).getBlob().getDataAsString('UTF-8');
        try{return pdlJson_({ok:true,catalog:JSON.parse(raw)});}catch(_){return pdlJson_({ok:true,reason:'INVALID_CATALOG'});}
      }
      if(Number(file.size)>12000000)return pdlJson_({ok:true,reason:'ORIGINAL_TOO_LARGE'});
      const bytes=DriveApp.getFileById(file.id).getBlob().getBytes(),mime=pdlImageMime_(bytes);
      if(!mime||bytes.length>12000000)return pdlJson_({ok:true,reason:'UNSUPPORTED_IMAGE'});
      return pdlJson_({ok:true,image:'data:'+mime+';base64,'+Utilities.base64Encode(bytes),fileId:file.id});
    }
    if (req.action === 'thumbnail') {
      const file = pdlResolve_(id,parts,false);
      if (!file || file.trashed) return pdlJson_({ok:true,thumbnail:null,reason:'NOT_FOUND'});
      let blob;
      try { blob = DriveApp.getFileById(file.id).getThumbnail(); } catch (_) {}
      if (blob) {
        const bytes=blob.getBytes(), mime=pdlImageMime_(bytes);
        if (mime && bytes.length<=2000000) return pdlJson_({ok:true,thumbnail:'data:'+mime+';base64,'+Utilities.base64Encode(bytes),fileId:file.id,source:'thumbnail'});
      }
      if (Number(file.size||0)>4000000) return pdlJson_({ok:true,thumbnail:null,reason:'ORIGINAL_TOO_LARGE',mime:file.mimeType,size:file.size});
      const original=DriveApp.getFileById(file.id).getBlob().getBytes(), mime=pdlImageMime_(original);
      if (!mime || original.length>4000000) return pdlJson_({ok:true,thumbnail:null,reason:'UNSUPPORTED_IMAGE',mime:file.mimeType,size:file.size});
      return pdlJson_({ok:true,thumbnail:'data:'+mime+';base64,'+Utilities.base64Encode(original),fileId:file.id,source:'original'});
    }
    if (req.action === 'stat') {
      const file = pdlResolve_(id,parts,false);
      return pdlJson_({ok:true,file:pdlMetadata_(file)});
    }
    if (!Number.isSafeInteger(req.size) || req.size <= 0) throw pdlErr_('SIZE','Neplatná velikost souboru.');
    const mime = typeof req.mime === 'string' && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(req.mime) && !req.mime.startsWith('application/vnd.google-apps.') ? req.mime : 'application/octet-stream';
    // Reserve exactly one file ID for a path. A retry updates the same file.
    lock = LockService.getScriptLock();
    if (!lock.tryLock(15000)) throw pdlErr_('BUSY','Disk je právě zaneprázdněný. Zkuste znovu.');
    const file = pdlResolve_(id,parts,true);
    if (file.capabilities && !file.capabilities.canEdit) throw pdlErr_('FOLDER','Soubor nelze zapsat.');
    const url = 'https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(file.id)
      + '?uploadType=resumable&supportsAllDrives=true&fields=' + encodeURIComponent(PDL_FIELDS);
    const response = pdlFetch_(url,'patch',{mimeType:mime},{'X-Upload-Content-Type':mime,'X-Upload-Content-Length':String(req.size)});
    const headers = response.getAllHeaders();
    const key = Object.keys(headers).find(k => k.toLowerCase() === 'location');
    const session = key && String(headers[key]);
    if (!session || !/^https:\/\/(?:www|upload)\.googleapis\.com\/upload\/drive\/v3\/files(?:\/[^?]+)?\?/.test(session)) throw pdlErr_('API','Google nevrátil platnou adresu přenosu.');
    // Only this bounded upload session is returned, never the Google OAuth token.
    return pdlJson_({ok:true,session,fileId:file.id});
  } catch (error) {
    return pdlJson_({ok:false,code:error.pdlCode || 'SERVER',error:error.pdlCode ? error.message : 'Chyba Apps Scriptu. Ověřte nasazení, oprávnění a kvóty.'});
  } finally { if (lock && lock.hasLock()) lock.releaseLock(); }
}
function pdlPath_(path) {
  if (typeof path !== 'string' || path.length > 2000 || /[\\:\x00-\x1f]/.test(path)) throw pdlErr_('PATH','Neplatná cesta.');
  const parts = path.split('/');
  if (parts.length > 20 || parts.some(p => !p || p === '.' || p === '..' || p.length > 240)) throw pdlErr_('PATH','Neplatná cesta.');
  return parts;
}
function pdlFetch_(url, method, data, extra) {
  const options = {method,headers:Object.assign({Authorization:'Bearer '+ScriptApp.getOAuthToken()},extra || {}),muteHttpExceptions:true,followRedirects:false};
  if (data !== undefined) { options.contentType='application/json; charset=utf-8'; options.payload=JSON.stringify(data); }
  const res = UrlFetchApp.fetch(url,options), status = res.getResponseCode();
  if (status < 200 || status >= 300) {
    let reason = '';
    try {
      const error = JSON.parse(res.getContentText()).error;
      reason = error?.errors?.[0]?.reason || error?.details?.find(d => d.reason)?.reason || '';
    } catch (_) {}
    if (['accessNotConfigured','SERVICE_DISABLED'].includes(reason)) throw pdlErr_('API_DISABLED','Drive API není povoleno. V Apps Script přidej službu Drive API v3.');
    if (status === 401 || ['insufficientPermissions','ACCESS_TOKEN_SCOPE_INSUFFICIENT'].includes(reason)) throw pdlErr_('API_AUTH','Projekt nemá oprávnění Google Disku. Spusť setupPatreonDrive a autorizuj projekt.');
    if (status === 404) throw pdlErr_('API_NOTFOUND','Složka nebo soubor není dostupný.');
    if (status === 429 || ['rateLimitExceeded','userRateLimitExceeded','dailyLimitExceeded','storageQuotaExceeded'].includes(reason)) throw pdlErr_('API_QUOTA','Limit nebo kvóta Google Disku.');
    throw pdlErr_('API','Google Drive API: HTTP '+status+'. Ověř oprávnění, kvóty a dostupnost služby.');
  }
  return res;
}
function pdlApi_(url, method, data) {
  return JSON.parse(pdlFetch_(url,method,data).getContentText());
}
function pdlGet_(id) {
  return pdlApi_(PDL_BASE+'/'+encodeURIComponent(id)+'?supportsAllDrives=true&fields='+encodeURIComponent(PDL_FIELDS),'get');
}
function pdlEscapeQuery_(value) { return value.replace(/\\/g,'\\\\').replace(/'/g,"\\'"); }
function pdlChild_(parent, name) {
  const q = "'" + pdlEscapeQuery_(parent) + "' in parents and name = '" + pdlEscapeQuery_(name) + "' and trashed = false";
  const url = PDL_BASE+'?q='+encodeURIComponent(q)+'&fields='+encodeURIComponent('nextPageToken,files('+PDL_FIELDS+')')+'&pageSize=2&supportsAllDrives=true&includeItemsFromAllDrives=true';
  const data = pdlApi_(url,'get');
  if ((data.files||[]).length > 1 || data.nextPageToken) throw pdlErr_('DUPLICATE','Na Disku existuje více položek se stejným názvem.');
  return data.files?.[0] || null;
}
function pdlResolve_(root,parts,create) {
  let parent = root, item;
  for (let i=0;i<parts.length;i++) {
    const folder = i < parts.length-1, name = parts[i];
    item = pdlChild_(parent,name);
    if (!item) {
      if (!create) return null;
      item = pdlApi_(PDL_BASE+'?supportsAllDrives=true&fields='+encodeURIComponent(PDL_FIELDS),'post',{name,parents:[parent],mimeType:folder?PDL_FOLDER_MIME:'application/octet-stream'});
    }
    // Never descend through shortcuts or overwrite Google-native documents.
    if (folder ? item.mimeType !== PDL_FOLDER_MIME : item.mimeType.startsWith('application/vnd.google-apps.')) throw pdlErr_('TYPE','Konflikt názvu se složkou, zástupcem nebo dokumentem Google.');
    parent=item.id;
  }
  return item;
}
function pdlMetadata_(file) {
  return file && {id:file.id,mime:file.mimeType,size:Number(file.size || 0),sha256:file.sha256Checksum||null};
}

function pdlImageMime_(bytes) {
  const b=bytes.slice(0,12).map(x=>x&255);
  if(b[0]===255&&b[1]===216&&b[2]===255)return 'image/jpeg';
  if(b.slice(0,8).join(',')==='137,80,78,71,13,10,26,10')return 'image/png';
  if(b.slice(0,6).join(',')==='71,73,70,56,55,97'||b.slice(0,6).join(',')==='71,73,70,56,57,97')return 'image/gif';
  if(b.slice(0,4).join(',')==='82,73,70,70'&&b.slice(8,12).join(',')==='87,69,66,80')return 'image/webp';
  return null;
}

// Read only, scoped to the paired root. One directory listing per parent per batch.
function pdlAuditResolve_(root,parts,cache){
  let parent=root,item=null;
  for(let i=0;i<parts.length;i++){
    if(!cache.has(parent)){
      const names=new Map(),q="'"+pdlEscapeQuery_(parent)+"' in parents and trashed = false";
      let page='';
      do{
        const url=PDL_BASE+'?q='+encodeURIComponent(q)+'&fields='+encodeURIComponent('nextPageToken,files('+PDL_FIELDS+')')+'&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true'+(page?'&pageToken='+encodeURIComponent(page):'');
        const result=pdlApi_(url,'get');
        for(const f of result.files||[]){if(f.trashed)continue;names.set(f.name,names.has(f.name)?false:f);}
        page=result.nextPageToken||'';
      }while(page);
      cache.set(parent,names);
    }
    item=cache.get(parent).get(parts[i]);
    if(item===false)throw pdlErr_('DUPLICATE','Duplicitní název.');
    if(!item)return null;
    if(i<parts.length-1?item.mimeType!==PDL_FOLDER_MIME:item.mimeType.startsWith('application/vnd.google-apps.'))throw pdlErr_('TYPE','Konflikt typu souboru.');
    parent=item.id;
  }
  return item;
}
