// Kamdar-Wolf / Patreon Downloader – private Drive bridge v1.
// Edit only this value, run setupPatreonDrive in the Apps Script editor.
// Use a dedicated archive folder, not the root of your entire Drive.
const PDL_FOLDER_ID = 'VLOZTE_ID_SLOZKY';
const PDL_FOLDER_MIME = 'application/vnd.google-apps.folder';
const PDL_FIELDS = 'id,name,mimeType,size,sha256Checksum,trashed,capabilities(canAddChildren,canEdit)';
const PDL_BASE = 'https://www.googleapis.com/drive/v3/files';

function setupPatreonDrive() {
  const id = PDL_FOLDER_ID.trim();
  if (!/^[\w-]{10,}$/.test(id) || id === 'VLOZTE_ID_SLOZKY') throw new Error('Doplňte ID cílové složky.');
  const folder = pdlGet_(id);
  if (folder.mimeType !== PDL_FOLDER_MIME || folder.trashed || !folder.capabilities?.canAddChildren) {
    throw new Error('Vyberte zapisovatelnou složku na Disku.');
  }
  const code = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  PropertiesService.getScriptProperties().setProperties({PDL_ROOT: id, PDL_SECRET_HASH: pdlHash_(code)});
  console.log('Autorizovaná složka: ' + folder.name);
  console.log('Párovací kód (nesdílejte): ' + code);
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
  return pdlJson_({ok:false, error:'Použijte párování v Patreon Downloaderu.'});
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
    if (!id || !secret || !req || typeof req.token !== 'string' || !/^[a-f0-9]{64}$/i.test(req.token) || !pdlEqual_(pdlHash_(req.token),secret)) {
      throw pdlErr_('AUTH','Párovací kód je neplatný nebo byl zrušen.');
    }
    if (req.action === 'ping') {
      const root = pdlGet_(id);
      if (root.trashed || root.mimeType !== PDL_FOLDER_MIME || !root.capabilities?.canAddChildren) throw pdlErr_('FOLDER','Složka není zapisovatelná.');
      return pdlJson_({ok:true,version:1,rootId:id,rootName:root.name});
    }
    if (req.rootId !== id) throw pdlErr_('FOLDER','Cílová složka se změnila. Proveďte nové párování.');
    if (!['stat','begin'].includes(req.action)) throw pdlErr_('BAD_REQUEST','Nepodporovaná akce.');
    const parts = pdlPath_(req.path);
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
  if (status < 200 || status >= 300) throw pdlErr_('API','Google Drive API: HTTP '+status+'. Ověřte oprávnění, kvóty a dostupnost služby.');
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
  return file && {id:file.id,size:Number(file.size || 0),sha256:file.sha256Checksum||null};
}
