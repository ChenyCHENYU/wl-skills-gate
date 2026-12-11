import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {linkSync,lstatSync,mkdirSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';

const text = value => JSON.stringify(value) + '\n';
const validPid = pid => Number.isSafeInteger(pid) && pid > 0;
const isAlive = pid => {try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}};
function stat(file){
 try{return lstatSync(file);}catch(error){if(error.code==='ENOENT')return null;throw error;}
}
function read(file){
 const entry=stat(file);
 if(!entry)return null;
 if(!entry.isFile())throw Error('执行状态不是普通文件：'+file);
 return JSON.parse(readFileSync(file,'utf8'));
}
function publish(file,value,exclusive=false){
 const draft=path.join(path.dirname(file),'.pending-'+randomUUID());
 try{
  writeFileSync(draft,text(value),{flag:'wx',mode:0o600});
  if(exclusive)linkSync(draft,file);
  else renameSync(draft,file);
 }finally{rmSync(draft,{force:true});}
}
function directory(file){
 try{mkdirSync(file,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
 if(!lstatSync(file).isDirectory())throw Error('执行状态目录不是普通目录：'+file);
 return file;
}
function linuxProcess(pid){
 const value=readFileSync('/proc/'+pid+'/stat','utf8');
 const columns=value.slice(value.lastIndexOf(')')+2).split(/\s+/);
 return {state:columns[0],group:Number(columns[2]),identity:columns[19]||null};
}
function processInfo(pid){
 if(process.platform==='linux'){
  try{return linuxProcess(pid);}catch{return null;}
 }
 if(process.platform==='darwin'){
  const value=spawnSync('/bin/ps',['-p',String(pid),'-o','stat=','-o','lstart='],{encoding:'utf8',timeout:2000,maxBuffer:4096,env:{...process.env,LC_ALL:'C'}});
  const fields=value.status===0&&value.stdout.trim().match(/^(\S+)\s+(.+)$/);
  if(fields)return {state:fields[1],identity:fields[2]};
 }
 return null;
}
function processAlive(pid,identity,alive){
 if(!alive(pid))return false;
 const current=processInfo(pid);
 return !current||!current.state.startsWith('Z')&&(!current.identity||!identity||current.identity===identity);
}
function groupAlive(id){
 if(process.platform==='linux'){
  try{
   for(const name of readdirSync('/proc')){
    if(!/^\d+$/.test(name))continue;
    let candidate;
    try{candidate=linuxProcess(name);}catch(error){if(error.code==='ENOENT'||error.code==='ESRCH')continue;throw error;}
    if(candidate.group===id&&!candidate.state.startsWith('Z'))return true;
   }
   return false;
  }catch{return true;}
 }
 const groups=spawnSync('/bin/ps',['-ax','-o','pgid=','-o','stat='],{encoding:'utf8',timeout:2000,maxBuffer:4*1024*1024});
 if(groups.status!==0)return true;
 return groups.stdout.split('\n').some(line=>{
  const [group,state]=line.trim().split(/\s+/);
  return Number(group)===id&&state&&!state.startsWith('Z');
 });
}
function workerAlive(worker,alive){
 if(!worker)return false;
 if(!validPid(worker.pid)||typeof worker.group!=='boolean')return true;
 const leaderAlive=processAlive(worker.pid,worker.identity,alive);
 if(leaderAlive||!worker.group||!alive(-worker.pid))return leaderAlive;
 // A reused PID owning a new group cannot still belong to the old group.
 const current=worker.identity&&processInfo(worker.pid)?.identity;
 if(current&&current!==worker.identity)return false;
 // A completed orphan may remain a zombie until PID 1 reaps it. Only live
 // group members can still change the checked-out project.
 return groupAlive(worker.pid);
}

// A completed-but-abandoned recovery claim must be recoverable as well. Successors
// are immutable, generation-specific files: competing recoverers cannot unlink
// a newer claim at a reused path. Only the owner of the verified leaf edits the lock.
function recoveryClaim(file,record,alive){
 const ancestors=[];
 let name=file+'.recover';
 const cleanup=()=>{for(const entry of ancestors.slice().reverse())if(text(read(entry.name))===text(entry.record))rmSync(entry.name,{force:true});};
 for(let generation=0;generation<256;generation++){
  try{
   publish(name,record,true);
   if(ancestors.some(entry=>text(read(entry.name))!==text(entry.record))){
    if(text(read(name))===text(record))rmSync(name,{force:true});
    return null;
   }
   ancestors.push({name,record});
   return cleanup;
  }catch(error){
   if(error.code!=='EEXIST')throw error;
   const prior=read(name);
   if(!prior||prior.kind!==record.kind||prior.root!==record.root||prior.origin!==record.origin||prior.host!==record.host||
     !validPid(prior.pid)||!Object.hasOwn(prior,'ownerIdentity')||!/^[-0-9a-f]{36}$/.test(prior.id||'')||
     processAlive(prior.pid,prior.ownerIdentity,alive))return null;
   ancestors.push({name,record:prior});
   name=file+'.recover-'+prior.id;
  }
 }
 return null;
}

export function inspectExecutionLock(file){
 const guard=stat(file+'.recover');
 try{
  const current=read(file),claim=guard?read(file+'.recover'):null;
  if(!current&&!claim)return null;
  const describe=entry=>entry?{
   pid:entry.pid,host:entry.host,startedAt:entry.startedAt,
   state:entry.host!==os.hostname()||!validPid(entry.pid)?'unverified':
    processAlive(entry.pid,entry.ownerIdentity,isAlive)?'running':workerAlive(entry.worker,isAlive)?'worker-running':'stopped',
   workerPid:entry.worker?.pid
  }:null;
  return {owner:describe(current),recovery:describe(claim)};
 }catch{return {owner:{state:'unreadable'},recovery:null};}
}

export function acquireExecutionLock(file,{kind,root,origin},{pid=process.pid,host=os.hostname(),isAlive:alive=isAlive,legacyWorkerless=false}={}){
 const guardFile=file+'.recover',id=randomUUID();
 const record={kind,root,...(origin?{origin}:{}),pid,host,id,ownerIdentity:processInfo(pid)?.identity||null,startedAt:new Date().toISOString()};
 const busy=reason=>({busy:true,reason});
 let acquired=false;
 if(!stat(guardFile)){
  try{publish(file,record,true);acquired=true;}catch(error){if(error.code!=='EEXIST')throw error;}
 }
 if(!acquired){
  let old;
  try{old=read(file);}catch{return busy('存有无法核对的执行锁，请保留现场并检查。');}
  if(old){
   const known=old.kind===kind&&old.root===root&&old.origin===origin;
   const migrated=legacyWorkerless&&old.kind===undefined&&Object.keys(old).every(key=>['pid','host'].includes(key));
   if((!known&&!migrated)||old.host!==host||!validPid(old.pid))return busy('已有其他主机或身份未确认的执行锁，请核对原操作。');
   if(processAlive(old.pid,old.ownerIdentity,alive))return busy('同一目标已有任务正在执行，请先查看原任务。');
   if(!migrated&&!Object.hasOwn(old,'ownerIdentity'))return busy('上一轮旧版锁缺少工作进程记录；先确认相关安装或扫描已结束，再由本机管理员核对旧锁。');
   if(workerAlive(old.worker,alive))return busy('上一轮执行器已退出，但工作进程仍在运行（PID '+old.worker.pid+'）；等待结束后再重跑。');
  }
  let releaseGuard;
  try{releaseGuard=recoveryClaim(file,record,alive);}catch{return busy('无法核对中断恢复锁，请保留现场并检查。');}
  if(!releaseGuard)return busy('另一进程正在核对中断锁，或原恢复记录仍未核对。');
  try{
   if(text(read(file))!==text(old))return busy('执行状态已变化，请稍后重试。');
   if(old)rmSync(file);
   try{publish(file,record,true);}catch(error){if(error.code==='EEXIST')return busy('已有任务取得执行权，请先查看原任务。');throw error;}
  }finally{releaseGuard();}
 }
 const owned=()=>{const current=read(file);if(current?.id!==id)throw Error('本轮执行锁已发生变化，停止执行。');return current;};
 return {busy:false,file,
  registerWorker(pid,{group=process.platform!=='win32'}={}){
   if(!validPid(pid))throw Error('无法确认工作进程编号，尚未启动实际命令。');
   const current=owned();
   if(workerAlive(current.worker,alive))throw Error('本轮前一工作进程仍然存活，暂停下一阶段。');
   current.worker={pid,group,identity:processInfo(pid)?.identity||null};
   publish(file,current);
  },
  release(){
   try{const current=read(file);if(current?.id===id&&!workerAlive(current.worker,alive))rmSync(file,{force:true});}catch{}
  },
  assertOwned:owned,
 };
}

const pendingStates=new Set(['dispatching','queued','running','finished']);
export const hasPendingJenkinsDispatch=value=>Object.values(value?.runs||{}).some(run=>pendingStates.has(run?.status));

export function acquireJenkinsOperation(scope,options){
 if(scope?.kind!=='jenkins'||!path.isAbsolute(scope.configDir||''))throw Error('需要受管 Jenkins 配置目录。');
 mkdirSync(scope.configDir,{recursive:true,mode:0o700});
 const root=realpathSync(scope.configDir),stateDir=directory(path.join(root,'.wl-delivery'));
 const lease=acquireExecutionLock(path.join(stateDir,'operation.lock'),{kind:'wl-jenkins-operation-lock',root,origin:scope.origin},options);
 if(lease.busy)return lease;
 const recoveryFile=path.join(stateDir,'接线恢复.json');
 return {...lease,
  readRecovery(){
   lease.assertOwned();
   const record=read(recoveryFile);
   if(!record)return undefined;
   if(record.kind!=='wl-jenkins-connection-recovery'||record.schemaVersion!==1||record.jenkinsOrigin!==scope.origin)throw Error('共享接线回执的 Jenkins 身份不符；请先核对上一轮接线。');
   return record;
  },
  saveRecovery(value){
   lease.assertOwned();
   if(value.jenkinsOrigin!==scope.origin)throw Error('共享接线回执目标不符。');
   if(stat(recoveryFile))this.readRecovery();
   const {jenkinsOrigin,runtimeHash,clusterHash,status,runs,failure,existingPipelines}=value;
   publish(recoveryFile,{kind:'wl-jenkins-connection-recovery',schemaVersion:1,jenkinsOrigin,runtimeHash,clusterHash,status,runs,
    failure:failure?{code:failure.code}:undefined,existingPipelines:existingPipelines?{checkedAt:existingPipelines.checkedAt}:undefined});
  },
 };
}
