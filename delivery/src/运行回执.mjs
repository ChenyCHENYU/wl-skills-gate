import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const digest = value => createHash('sha256').update(value).digest('hex');
const json = value => JSON.stringify(value,null,2)+'\n';
const metadataName = '本轮.json';
const statuses = new Set(['completed','attention','canceled','failed']);
const validName = name => typeof name === 'string' && /^[\p{L}\p{N}_.-]+$/u.test(name) && !['.','..'].includes(name);

function stat(file){
 try{return lstatSync(file);}catch(error){if(error.code==='ENOENT')return null;throw error;}
}
function directory(root,parts,create=false){
 let current=realpathSync(root);
 for(const part of parts){
  if(!validName(part))throw Error('执行回执路径无效。');
  current=path.join(current,part);
  let entry=stat(current);
  if(!entry&&create){
   try{mkdirSync(current,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
   entry=lstatSync(current);
  }
  if(!entry)return null;
  if(!entry.isDirectory())throw Error('执行回执路径应为普通目录：'+current);
 }
 return current;
}
function readJson(file){
 const entry=stat(file);if(!entry)return null;
 if(!entry.isFile())throw Error('执行回执应为普通文件：'+file);
 return JSON.parse(readFileSync(file,'utf8'));
}
function replace(file,body){
 const destination=stat(file);
 if(destination&&!destination.isFile())throw Error('执行回执应为普通文件：'+file);
 const temp=path.join(path.dirname(file),'.write-'+randomUUID());
 try{writeFileSync(temp,body,{mode:0o600,flag:'wx'});renameSync(temp,file);}
 finally{rmSync(temp,{force:true});}
}
function resolved(value){
 if(typeof value!=='string'||!path.isAbsolute(value)||/[\u0000-\u001f\u007f]/.test(value))throw Error('执行回执需要本机绝对路径。');
 const normalized=path.resolve(value);
 try{return realpathSync(normalized);}catch(error){if(error.code==='ENOENT')return normalized;throw error;}
}
export const projectTarget = projectRoot => ({kind:'project',projectRoot:resolved(projectRoot)});
export const installTarget = installPrefix => ({kind:'gate-installation',installPrefix:resolved(installPrefix)});
export function jenkinsTarget(settings){
 let url;try{url=new URL(settings.jenkinsOrigin);}catch{throw Error('现场参数缺少有效的 jenkinsOrigin。');}
 if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw Error('jenkinsOrigin 必须为批准的 Jenkins HTTPS 根地址。');
 return {kind:'jenkins',origin:url.href,configDir:resolved(settings.centralConfigDir)};
}
const key = target => digest(json(target));
const relativeRun = runId => `运行/${runId}`;
const rootParts = ['执行回执'];

export function readScopedReceipt(root,target,name,{legacy}={}){
 if(!validName(name))throw Error('执行回执名称无效。');
 const scope=key(target),base=directory(root,rootParts);
 if(!base)return undefined;
 const state=directory(root,[...rootParts,'恢复',scope]);
 const pointer=state&&readJson(path.join(state,name));
 if(pointer){
  if(pointer.kind!=='wl-run-recovery-pointer'||pointer.scope!==scope||!uuid.test(pointer.runId||'')||pointer.file!==`${relativeRun(pointer.runId)}/${name}`)throw Error('恢复指针已损坏，保留现场并核对：'+name);
  const run=directory(root,[...rootParts,'运行',pointer.runId]);
  const value=run&&readJson(path.join(run,name));
  if(value===null)throw Error('恢复指针对应的回执缺失，保留现场并核对：'+name);
  return value;
 }
 if(typeof legacy!=='function')return undefined;
 const value=readJson(path.join(base,name));
 return value&&legacy(value)?value:undefined;
}

export function openReceiptRun({root,target,operation,gateVersion,deliveryRevision,snapshot,now=()=>new Date()}){
 if(!validName(operation))throw Error('执行操作名称无效。');
 const runId=randomUUID(),targetKey=key(target),startedAt=now().toISOString();
 const run=directory(root,[...rootParts,'运行',runId],true);
 const metadata={schemaVersion:1,kind:'wl-delivery-run',runId,operation,target,targetKey,gateVersion,deliveryRevision,snapshot,
  startedAt,updatedAt:startedAt,status:'running',phase:'准备',files:[]};
 const persist=()=>replace(path.join(run,metadataName),json(metadata));
 const update=()=>{metadata.updatedAt=now().toISOString();persist();};
 persist();
 const latest=directory(root,[...rootParts,'最近',targetKey],true);
 const pointer={schemaVersion:1,kind:'wl-delivery-latest-pointer',target,targetKey,operation,runId,startedAt,receipt:`${relativeRun(runId)}/${metadataName}`};
 // Publish when the operation starts, never again on completion. A longer old
 // run finishing after the newer one cannot send the latest link backwards.
 replace(path.join(latest,operation+'.json'),json(pointer));
 const file=name=>{if(!validName(name)||name===metadataName)throw Error('本轮回执名称无效。');return path.join(run,name);};
 const track=name=>{file(name);if(!metadata.files.includes(name)){metadata.files.push(name);update();}};
 const write=(name,body)=>{replace(file(name),body);track(name);};
 return {
  runId,directory:run,file,track,
  save:(name,value)=>write(name,json(value)),
  write,
  phase(value){if(metadata.status==='running'&&value&&value!==metadata.phase){metadata.phase=value;update();}},
  remember(targetScope,name){
   if(!stat(file(name))?.isFile())throw Error('缺少需复用的本轮回执：'+name);
   const scope=key(targetScope),state=directory(root,[...rootParts,'恢复',scope],true);
   replace(path.join(state,name),json({schemaVersion:1,kind:'wl-run-recovery-pointer',scope,runId,file:`${relativeRun(runId)}/${name}`}));
  },
  finish(status,exitCode){
   if(metadata.status!=='running')return;
   if(!statuses.has(status))throw Error('执行终态无效。');
   metadata.status=status;metadata.exitCode=exitCode;metadata.finishedAt=now().toISOString();update();
  },
 };
}
