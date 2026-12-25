const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.resolve(__dirname,'../..');
const src = fs.readFileSync(path.join(root,'Patreon_downloader.user.js'),'utf8');
const gs = fs.readFileSync(path.join(root,'Patreon-Drive/Code.gs'),'utf8');
const database = new Map(), logs=[];
const context = vm.createContext({GM_getValue:(k,d)=>database.get(k)??d, GM_setValue:(k,v)=>database.set(k,v), console, URL, Blob, setTimeout, clearTimeout, location:{origin:'https://www.patreon.com'}, window:{}, document:{}});
const injected=src.slice(0,src.indexOf("    window.addEventListener('load', () => {")) + `
    globalThis.api={scopeFor,scopeReferences,auditScope,readScopeCatalog,galleryRecord,buildGallery,validImageData,
      configure:()=>{settings.storageTarget='drive';drivePair={rootId:'root123456789'};},
      mock:(fn)=>{driveCall=fn;addLog=(m)=>globalThis.logs.push(m);}};
})();`;
context.logs=logs;
vm.runInContext(injected,context);
const api=context.api;
api.configure();
const scope=api.scopeFor('Test','Test');
const mk=(id,filename)=>({complete:true,record:{id,title:'Test '+id,date:'2026-01-01',url:'https://www.patreon.com/posts/'+id,images:[{relativePath:'images/'+filename}],attachments:[],htmlPostPath:''},files:{img:{path:'images/'+filename,done:true,size:12,sha256:'a'.repeat(64),driveId:'old123456789'}}});
scope.posts['101']=mk('101','ok.jpg');
scope.posts['102']=mk('102','gone.jpg');
scope.posts['103']=mk('103','changed.jpg');
const remote={ok:{id:'new123456789',size:12,sha256:'a'.repeat(64)}, changed:{id:'new123456780',size:13,sha256:'b'.repeat(64)}};
api.mock(async(action,d)=>{assert.equal(action,'audit');return {results:d.paths.map(path=>({path,file:path.includes('/ok.')?remote.ok:path.includes('/changed.')?remote.changed:null}))};});
(async()=>{
 const r=await api.auditScope(scope);
 assert.equal(r.ok,1);assert.equal(r.missing,1);assert.equal(r.damaged,1);assert.equal(r.affected,2);
 assert.equal(scope.posts['101'].files.img.driveId,remote.ok.id);
 assert.equal(scope.posts['102'].files.img.done,false);
 assert.equal(scope.posts['102'].files.img.driveId,undefined);
 assert.equal(scope.posts['103'].complete,false);assert.equal(scope.pending.length,2);
 const record=api.galleryRecord(scope.posts['102'].record,scope,true);
 assert.equal(record.images[0].driveId,undefined);assert.equal(record.images[0].integrity,'missing');
 const html=api.buildGallery('Test',[record],true,'Checked',true);
 assert.match(html,/pdl-gallery-ready/);
 assert.doesNotMatch(html,/drive\.google\.com\/thumbnail/);
 const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
 for(const script of scripts)new vm.Script(script[1]);
 const fresh=api.scopeFor('Other','Other');
 const recovered=mk('104','restored.jpg');
 api.mock(async(action,d)=>{assert.equal(action,'catalog');return {catalog:{schema:2,scope:{creator:'Other',folder:'Other',target:fresh.target,posts:{104:recovered}}}};});
 await api.readScopeCatalog(fresh);assert.equal(fresh.posts['104'].complete,false);
 api.mock(async()=>({results:[{path:'Test/images/ok.jpg',error:'DUPLICATE'}]}));
 await assert.rejects(api.auditScope(scope));assert.equal(scope.posts['101'].files.img.done,true);
 // GAS resolver confines each lookup to direct descendants and refuses shortcuts and duplicates.
 const g=vm.createContext({console,Map});
 vm.runInContext(gs+`\nglobalThis.test={pdlPath_,pdlAuditResolve_,pdlImageMime_,mock:(fn)=>pdlApi_=fn};`,g);
 const ga=g.test;let calls=0;
 ga.mock(url=>{calls++;const q=decodeURIComponent(url);return {files:q.includes("'root' in parents")?[{id:'folder',name:'images',mimeType:'application/vnd.google-apps.folder'}]:[{id:'img',name:'ok.jpg',mimeType:'image/jpeg',size:'12'},{id:'trash',name:'deleted.jpg',mimeType:'image/jpeg',trashed:true},{id:'shortcut',name:'shortcut',mimeType:'application/vnd.google-apps.shortcut'},{id:'dup1',name:'dup',mimeType:'image/jpeg'},{id:'dup2',name:'dup',mimeType:'image/jpeg'}]};});
 const cache=new Map();
 assert.equal(ga.pdlAuditResolve_('root',['images','ok.jpg'],cache).id,'img');
 assert.equal(ga.pdlAuditResolve_('root',['images','deleted.jpg'],cache),null);
 assert.throws(()=>ga.pdlAuditResolve_('root',['images','dup'],cache),/Duplicit/);
 assert.throws(()=>ga.pdlAuditResolve_('root',['images','shortcut'],cache),/Konflikt/);
 assert.throws(()=>ga.pdlPath_('../outside.jpg'),/Neplatná/);
 assert.equal(calls,2);assert.equal(ga.pdlImageMime_([-1,-40,-1]),'image/jpeg');
 console.log('PASS: audit, missing and changed files, catalog recovery, fail-closed audit, gallery script syntax, GAS path confinement, duplicate/trashed/shortcut rejection.');
})().catch(e=>{console.error(e);process.exitCode=1;});
