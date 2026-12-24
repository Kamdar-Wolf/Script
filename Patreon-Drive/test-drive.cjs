const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const path = require('node:path');
const base = __dirname;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const rootId = 'fakeRootId12345', token = 'a'.repeat(64);
const pair = {endpoint:'https://script.google.com/macros/s/fakeEndpoint/exec', token,rootId,rootName:'Test'};
const files = new Map(), sessions = new Map();
let localDownloads=0, calls=0, lost=false, rejectAuth=false, rejectLogin=false, redirectReply=false;
const selectors=new Map(), answers=[];
const storage=new Map([['patreon_dl_settings',{storageTarget:'drive',retries:1}],['patreon_drive_pair_v1',pair]]);
const ctx = {URL,Blob,TextEncoder,crypto:crypto.webcrypto,console,setTimeout,clearTimeout,location:new URL('https://www.patreon.com/Rukis/posts'),
 document:{readyState:'loading',getElementById(id){return selectors.get(id)||null}},window:{addEventListener(){}},prompt(){return answers.shift()??null},
 GM_getValue:(k,d)=>storage.get(k)??d, GM_setValue:(k,v)=>storage.set(k,v),
 GM_listValues:()=>[...storage.keys()],
 GM_download(o){localDownloads++;queueMicrotask(()=>o.onload({}));return {}},
 GM_xmlhttpRequest(o){
   calls++;
   (async()=>{
    if(o.method==='GET'){assert.equal(o.url,'https://script.googleusercontent.com/macros/echo?mock=1');assert.equal(o.data,undefined);return o.onload({status:200,responseText:JSON.stringify({ok:true,version:1,rootId,rootName:'Test'})});}
    if(o.method==='POST'){
      assert.equal(o.url,pair.endpoint);assert.equal(o.anonymous,true);
      assert.match(o.headers['Content-Type'],/^text\/plain/);
      const req=JSON.parse(o.data);
      const respond=x=>o.onload({status:200,responseText:JSON.stringify(x)});
      if(rejectLogin)return o.onload({status:200,finalUrl:'https://accounts.google.com/ServiceLogin',responseText:'<html>Sign in</html>'});
      if(redirectReply){redirectReply=false;return o.onload({status:302,responseHeaders:'Location: https://script.googleusercontent.com/macros/echo?mock=1\r\n'});}
      if(rejectAuth||req.token!==token)return respond({ok:false,code:'AUTH'});
      if(req.action==='ping')return respond({ok:true,version:1,rootId,rootName:'Test'});
      assert.equal(req.rootId,rootId);
      if(req.action==='stat'){const f=files.get(req.path);return respond({ok:true,file:f?{id:f.id,size:f.data.length,sha256:sha(f.data)}:null});}
      if(req.action==='begin'){
        const id=files.get(req.path)?.id||'fakeFileId'+String(files.size).padStart(4,'0');
        const session='https://www.googleapis.com/upload/drive/v3/files/'+id+'?upload_id='+sessions.size;
        sessions.set(session,{path:req.path,id,size:req.size,bytes:Buffer.alloc(0)});
        return respond({ok:true,session,fileId:id});
      }
      throw Error('unexpected action');
    }
    const s=sessions.get(o.url);assert(s);assert.equal(o.anonymous,true);
    const range=o.headers['Content-Range'];
    const status=()=>o.onload({status:308,responseHeaders:s.bytes.length?'Range: bytes=0-'+(s.bytes.length-1)+'\r\n':''});
    if(range.startsWith('bytes */'))return status();
    const m=range.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
    assert(m);assert.equal(Number(m[1]),s.bytes.length);
    const chunk=Buffer.from(await o.data.arrayBuffer());s.bytes=Buffer.concat([s.bytes,chunk]);
    assert.equal(Number(m[2])+1,s.bytes.length);
    if(s.bytes.length===s.size){files.set(s.path,{id:s.id,data:s.bytes});return o.onload({status:200,responseText:'{}'});}
    if(!lost){lost=true;return o.onerror({});}
    status();
   })().catch(e=>{console.error(e);o.onerror({})});
   return {abort(){o.onabort()}};
 }
};
vm.createContext(ctx);
const client=fs.readFileSync(path.join(base,'../Patreon_downloader.user.js'),'utf8').replace(/\}\)\(\);\s*$/,`globalThis.t={settings,STATE,scopeFor,archiveTarget,getHistoryStorageKey,saveBlobOrGM,downloadTextFileGM,downloadFileGM,checkDrive,assertDriveReady,backupData,buildDriveCatalog,validDriveEndpoint,parseDrivePairCode,driveResponseError,pairGoogleDrive,testGoogleDrive,driveSessionURL,setPair:p=>drivePair=p,setFast:()=>sleep=async()=>{}};})();`);
vm.runInContext(client,ctx);
async function testClient(){
 const t=ctx.t;t.setFast();t.STATE.creatorName='Creator';t.STATE.baseFolder='Patreon/Creator';
 await t.assertDriveReady();
 const code='PDL2|'+pair.endpoint+'|'+token;
 assert.equal(t.parseDrivePairCode('[12:34] '+code).endpoint,pair.endpoint);
 assert.equal(t.parseDrivePairCode('PDL2|https://evil.test/macros/s/a/exec|'+token),null);
 assert.equal(t.parseDrivePairCode(code+'a'),null);
 assert.equal(t.validDriveEndpoint(' https://script.google.com/macros/u/0/s/fake/exec '),'https://script.google.com/macros/u/0/s/fake/exec');
 redirectReply=true;await t.assertDriveReady(); // Redirect result is read without a secret.
 rejectLogin=true;await assert.rejects(t.assertDriveReady(),/Přístup: Kdokoli/);rejectLogin=false;
 t.setPair(null);
 selectors.set('pdl-storageTarget',{value:'local'});
 selectors.set('pdl-drive-status',{style:{},textContent:''});
 selectors.set('pdl-btn-start',{disabled:false});
 answers.push(code);
 await t.pairGoogleDrive();
 assert.equal(t.archiveTarget(),'drive:'+rootId);
 assert.match(selectors.get('pdl-drive-status').textContent,/spárován/);
 await t.testGoogleDrive();
 assert.match(selectors.get('pdl-drive-status').textContent,/v pořádku/);
 assert.equal(answers.length,0);
 assert.equal(t.archiveTarget(),'drive:'+rootId);
 const cloudScope=t.scopeFor('Creator','Patreon/Creator');cloudScope.posts['1']={record:{title:'<test>',date:'today',dateIso:'2026-01-01'},complete:true,files:{}};
 const cloudHistory=t.getHistoryStorageKey();
 const b=new Blob([Buffer.alloc(8*1024*1024+15,42)],{type:'application/octet-stream'});
 const result=await t.saveBlobOrGM(b,'Patreon/Creator/test.bin','https://example.test/x');
 assert.equal(result.ok,true);assert.equal(result.size,b.size);assert.equal(result.verified,'drive-sha256');assert(lost);assert.equal(localDownloads,0);
 cloudScope.posts['1'].files.a={done:true,path:'test.bin',driveId:result.driveId};
 assert(t.buildDriveCatalog().includes('https://drive.google.com/file/d/'+result.driveId+'/view'));
 assert(t.buildDriveCatalog().includes('&lt;test&gt;'));
 assert.equal((await t.checkDrive('Patreon/Creator/test.bin',result)).size,b.size);
 assert.equal(await t.checkDrive('Patreon/Creator/test.bin',{size:5}),null);
 assert.equal(await t.checkDrive('Patreon/Creator/test.bin',{size:b.size,sha256:'f'.repeat(64)}),null);
 assert.equal((await t.downloadTextFileGM('<p>test</p>','Patreon/Creator/gallery.html')).ok,true);
 assert.equal((await t.downloadFileGM('https://example.test/file','local.jpg')).ok,false);
 assert.equal(localDownloads,0);
 assert(!JSON.stringify(t.backupData()).includes(token));
 assert.equal(t.validDriveEndpoint('https://script.google.com.evil.test/macros/s/abc/exec'),null);
 assert.equal(t.driveSessionURL('https://evil.test/upload/drive/v3/files?upload_id=x'),null);
 rejectAuth=true;await assert.rejects(t.assertDriveReady(),/párovací/);rejectAuth=false;
 t.setPair(null);await assert.rejects(t.saveBlobOrGM(new Blob(['x']),'x.txt'),/neplatný cíl/);assert.equal(localDownloads,0);
 t.settings.storageTarget='local';assert.notEqual(t.scopeFor('Creator','Patreon/Creator'),cloudScope);assert.notEqual(t.getHistoryStorageKey(),cloudHistory);
 assert.equal((await t.downloadFileGM('https://example.test/file','local.jpg')).ok,true);assert.equal(localDownloads,1);
 console.log('PASS client: cloud upload, lost chunk response recovery, metadata verification, HTML, no local fallback, independent history, no credential backup, local mode.');
}
function testServer(){
 const props = new Map([['PDL_ROOT',rootId],['PDL_SECRET_HASH',sha(token)]]);
 const root={id:rootId,mimeType:'application/vnd.google-apps.folder',name:'Test',capabilities:{canAddChildren:true}};
 const tree=[root];let fetches=0,seq=0,folderCreates=0,deployed=true,publicDeployment=true;
 const setupLogs=[];
 const server={console:{log:s=>setupLogs.push(s)},Drive:{},ScriptApp:{getService:()=>({getUrl:()=>deployed?pair.endpoint:null})},UrlFetchApp:{fetch:()=>({getResponseCode:()=>200,getContentText:()=>publicDeployment?JSON.stringify({service:'Patreon Drive Bridge',version:2}):'<html>Sign in</html>'})},DriveApp:{getRootFolder:()=>({getFoldersByName:()=>({hasNext:()=>false}),createFolder:()=>{folderCreates++;return {getId:()=>rootId}}})},Utilities:{DigestAlgorithm:{SHA_256:'sha'},Charset:{UTF_8:'utf8'},computeDigest:(alg,s)=>[...crypto.createHash('sha256').update(s).digest()],getUuid:()=>crypto.randomUUID()},
 PropertiesService:{getScriptProperties:()=>({getProperty:k=>props.get(k),setProperties:obj=>Object.entries(obj).forEach(([k,v])=>props.set(k,v)),deleteProperty:k=>props.delete(k)})},
 ContentService:{MimeType:{JSON:'json'},createTextOutput(text){return {setMimeType(){return JSON.parse(text)}}}},
 LockService:{getScriptLock(){return {tryLock(){return true},hasLock(){return true},releaseLock(){}}}}};
 vm.createContext(server);
 const code=fs.readFileSync(path.join(base,'Code.gs'),'utf8')+`
 globalThis.test={setApi:fn=>pdlApi_=fn,setFetch:fn=>pdlFetch_=fn};
 `;
 vm.runInContext(code,server);
 server.test.setApi((url,method,data)=>{
   fetches++;
   const u=new URL(url);
   if(method==='post'){const f={...data,id:'mockedId'+(++seq)+'0000',capabilities:{canEdit:true},size:'0'};tree.push(f);return f;}
   if(u.searchParams.has('q')){
     const q=u.searchParams.get('q');const m=q.match(/^'([^']+)' in parents and name = '([^']+)'/);assert(m);return {files:tree.filter(f=>f.parents?.includes(m[1])&&f.name===m[2])};
   }
   return u.pathname.endsWith('/root')?root:tree.find(f=>f.id===u.pathname.split('/').pop());
 });
 server.test.setFetch((url,method,data,headers)=>{assert.equal(method,'patch');assert.equal(headers['X-Upload-Content-Length'],'10');return {getAllHeaders(){return {Location:'https://www.googleapis.com/upload/drive/v3/files?upload_id=mock'}}}});
 const call=(req)=>server.doPost({postData:{contents:JSON.stringify(req)}});
 assert.equal(call({action:'ping',token:'b'.repeat(64)}).code,'AUTH');assert.equal(fetches,0);
 assert.equal(call({action:'ping',token}).rootId,rootId);
 assert.equal(call({action:'stat',token,rootId:'other',path:'x'}).code,'FOLDER');
 assert.equal(call({action:'stat',token,rootId,path:'../x'}).code,'PATH');
 assert.equal(call({action:'stat',token,rootId,path:'a/b.txt'}).file,null);
 const req={action:'begin',token,rootId,path:'a/b.txt',size:10,mime:'text/plain'};
 const a=call(req),b=call(req);assert.equal(a.ok,true);assert.equal(a.fileId,b.fileId);assert.equal(tree.length,3);
 tree.push({id:'shortcut12345',name:'shortcut',parents:[rootId],mimeType:'application/vnd.google-apps.shortcut'});
 assert.equal(call({...req,path:'shortcut/x.txt'}).code,'TYPE');
 tree.push({...tree[2],id:'duplicate12345'});
 assert.equal(call(req).code,'DUPLICATE');
 props.delete('PDL_SECRET_HASH');assert.equal(call(req).code,'AUTH');
 // A bad deployment is caught before a code can be issued or the user's folder changes.
 deployed=false;assert.throws(()=>server.setupPatreonDrive(),/nasaď/);deployed=true;
 publicDeployment=false;assert.throws(()=>server.setupPatreonDrive(),/veřejné/);publicDeployment=true;
 assert.equal(folderCreates,0);assert.equal(props.has('PDL_SECRET_HASH'),false);
 server.setupPatreonDrive();assert.equal(folderCreates,0); // previous folder remains selected
 let line=setupLogs.find(x=>x.startsWith('PDL2|'));assert(line);
 let newToken=line.split('|')[2];assert.equal(props.get('PDL_SECRET_HASH'),sha(newToken));assert.equal(call({action:'ping',token:newToken}).rootId,rootId);
 assert.equal(call({action:'ping',token}).code,'AUTH');
 props.delete('PDL_ROOT');props.delete('PDL_SECRET_HASH');setupLogs.length=0;
 assert.equal(call({action:'ping',token}).code,'NOT_SETUP');
 server.setupPatreonDrive();assert.equal(folderCreates,1);assert.equal(props.get('PDL_ROOT'),rootId);
 assert(setupLogs.some(x=>x.startsWith('PDL2|')));
 assert.equal(server.doGet().version,2);
 console.log('PASS setup: missing deployment, inaccessible deployment, existing root retained, auto-created folder, one-line pairing, key rotation.');
 console.log('PASS server: invalid token, revoked token, root isolation, traversal, missing files, idempotent path, shortcuts and duplicate conflicts.');
}
testClient().then(testServer).catch(e=>{console.error(e);process.exitCode=1});
