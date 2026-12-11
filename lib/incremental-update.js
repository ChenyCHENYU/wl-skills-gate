import path from 'node:path';
import os from 'node:os';
import {existsSync,lstatSync,readFileSync,writeFileSync,mkdirSync,renameSync,rmSync,chmodSync,openSync,closeSync,fsyncSync,readdirSync,realpathSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {fixedRuntimeFingerprint} from './gate-runtime-fingerprint.js';
import {acquireExecutionLock,inspectExecutionLock} from './delivery-execution-lock.js';

// This module updates local, package-owned assets only. It never dispatches a
// build, writes a Jenkins job, sends a notice, or approves a quality policy.
const hash=x=>createHash('sha256').update(x).digest('hex');
const stable=x=>JSON.stringify(x,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);
const json=x=>JSON.stringify(x,null,2)+'\n';
const fail=(message,code='UPDATE-BLOCKED')=>Object.assign(new Error(message),{code});
const assert=(ok,message,code)=>{if(!ok)throw fail(message,code);};
const sha=/^[a-f0-9]{64}$/;
const protectedProject=relative=>/^(?:quality\/(?!workspace\.json$)|package\.json$|quality-tools\/(?:package(?:-lock)?\.json$)|pnpm-lock\.yaml$|pom\.xml$|\.npmrc$)/.test(relative);
const genericAllowed=(mode,relative)=>mode==='project'?/^scripts\/quality\/[\w./-]+$/.test(relative):/^(?:bin|jenkins)\/[\w./-]+$/.test(relative);

function safe(file,{directory=false}={}){
 assert(typeof file==='string'&&path.isAbsolute(file),'更新路径须为绝对路径');
 let p=path.parse(file).root;const parts=file.slice(p.length).split(path.sep).filter(Boolean);
 for(let i=0;i<parts.length;i++){
  assert(!['.','..'].includes(parts[i]),'更新路径不能含相对跳转');p=path.join(p,parts[i]);
  let s;try{s=lstatSync(p);}catch(e){if(e.code==='ENOENT')continue;throw e;}
  assert(!s.isSymbolicLink(),'更新路径不能含符号链接：'+p,'UPDATE-SYMLINK');
  assert(i===parts.length-1&&!directory?s.isFile():s.isDirectory(),'更新路径类型不符：'+p);
 }
 return file;
}
function within(root,relative){
 assert(typeof relative==='string'&&relative.length>0&&!path.isAbsolute(relative)&&!relative.includes('\\')&&!/[\x00-\x1f]/.test(relative),'更新资产须为普通相对路径');
 assert(!relative.split('/').some(p=>['','..','.','.git','node_modules'].includes(p)),'更新资产路径越界');
 const file=path.resolve(root,relative);assert(file.startsWith(root+path.sep),'更新资产越界');return safe(file);
}
function bytes(file){safe(file);return existsSync(file)?readFileSync(file):null;}
function fingerprint(file){const b=bytes(file);return b===null?{sha256:null,mode:null}:{sha256:hash(b),mode:lstatSync(file).mode&0o777};}
function readJson(file){return JSON.parse(readFileSync(safe(file),'utf8'));}
function same(a,b){return a.sha256===b.sha256&&a.mode===b.mode;}
function atomic(file,content,mode){
 safe(file);mkdirSync(path.dirname(file),{recursive:true,mode:0o700});safe(path.dirname(file),{directory:true});
 const tmp=file+'.wl-update-'+randomUUID()+'.tmp';let fd;
 try{fd=openSync(tmp,'wx',mode);writeFileSync(fd,content);fsyncSync(fd);closeSync(fd);fd=undefined;renameSync(tmp,file);chmodSync(file,mode);}
 finally{if(fd!==undefined)closeSync(fd);rmSync(tmp,{force:true});}
}
function committed(root,relative){const r=spawnSync('git',['-C',root,'show','HEAD:'+relative],{encoding:null,shell:false});return r.status===0?r.stdout:null;}
function captureProjectCheckout(root){
 const git=(...args)=>spawnSync('git',['-C',root,...args],{encoding:'utf8',shell:false,env:{...process.env,GIT_OPTIONAL_LOCKS:'0'}});
 const refs=git('rev-parse','--show-toplevel','--absolute-git-dir','--verify','HEAD');
 const branch=git('symbolic-ref','--quiet','HEAD');
 assert(refs.status===0&&[0,1].includes(branch.status),'项目事务需要可核对的 Git 工作区与 HEAD。','UPDATE-PROJECT-CHECKOUT');
 const [top,gitDir,head]=refs.stdout.trimEnd().split('\n');
 assert(top&&gitDir&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)&&realpathSync(top)===realpathSync(root),
  '项目事务需要 Git 工作区根目录和已存在提交。','UPDATE-PROJECT-CHECKOUT');
 return {gitDir:realpathSync(gitDir),ref:branch.status===0?branch.stdout.trimEnd():null,head};
}
function projectCheckoutStatus(plan,{exactHead=false}={}){
 if(plan.mode!=='project')return null;
 if(!plan.projectCheckout)return {state:'legacy-file-digest-only'};
 let current;
 const expected=plan.projectCheckout;
 try{current=captureProjectCheckout(plan.destination);}catch{return {state:'unreadable',expected};}
 if(current.gitDir!==expected.gitDir||current.ref!==expected.ref)return {state:'ref-changed',expected,current};
 if(current.head!==expected.head){
  const descendant=!exactHead&&expected.ref&&spawnSync('git',['-C',plan.destination,'merge-base','--is-ancestor',expected.head,current.head],{shell:false,env:{...process.env,GIT_OPTIONAL_LOCKS:'0'}}).status===0;
  if(!descendant)return {state:'head-changed',expected,current};
 }
 return {state:'verified',expected,current};
}
export function assertProjectCheckout(plan,options){
 const checkout=projectCheckoutStatus(plan,options);
 assert(!checkout||['verified','legacy-file-digest-only'].includes(checkout.state),
  '项目工作区、分支或提交与原事务不一致。先回到原事务的检出。','UPDATE-PROJECT-REF-DRIFT');
 return checkout;
}
function addBlock(plan,id,message,extra={}){plan.blockers.push({id,message,...extra});}
function targetPrefix(input){return path.resolve(input.installPrefix||input.settings?.installPrefix||process.env.WL_GATE_PREFIX||(process.platform==='darwin'?path.join(os.homedir(),'.local/share/wl-quality/gate-validation'):'/opt/wl-quality/gate-validation'));}
function resolveMode(input){
 if(input.mode){assert(['project','jenkins'].includes(input.mode),'更新mode仅支持project/jenkins');return input.mode;}
 const project=input.projectRoot||input.settings?.projectRoot;
 if(project&&existsSync(path.join(project,'quality/workspace.json')))return 'project';
 if(existsSync(path.join(targetPrefix(input),'gate-installation.json')))return 'jenkins';
 throw fail('没有找到已接入项目或Jenkins节点；先完成一次接入，增量入口不代替首次安装。','UPDATE-NOT-ADOPTED');
}
async function runtime(gateHome,map){
 const pkg=readJson(path.join(gateHome,'package.json'));
 assert(pkg.name==='@agile-team/wl-skills-gate'&&pkg.version===map.gateVersion&&fixedRuntimeFingerprint(gateHome)===map.runtimeFingerprint,'目标Gate版本或运行时摘要与交付快照不同；不加载或执行该运行时。','UPDATE-RUNTIME-DRIFT');
 const api=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-integration.js')));
 const actual=api.gateRuntimeHash();
 assert(actual===map.runtimeFingerprint,'目标Gate运行时自身报告的摘要与交付快照不同。','UPDATE-RUNTIME-DRIFT');
 return {version:pkg.version,runtimeFingerprint:actual,home:gateHome};
}
function addFile(plan,{target,afterContent,afterMode,beforeHash,baselineHash,source,category='managed-asset'}){
 const before=fingerprint(target),buffer=Buffer.isBuffer(afterContent)?afterContent:Buffer.from(afterContent),after={sha256:hash(buffer),mode:afterMode??before.mode??0o644};
 const action=before.sha256===null?'create':same(before,after)?'unchanged':'update';
 if(beforeHash!==undefined&&beforeHash!==before.sha256)addBlock(plan,'UPDATE-PLAN-DRIFT','资产在生成计划时已改变：'+target);
 if(action==='update'&&(!baselineHash||baselineHash!==before.sha256))addBlock(plan,'UPDATE-MANAGED-DRIFT','受管文件不等于原接入摘要，保留现场修改：'+target);
 assert(!plan.files.some(f=>f.target===target),'重复更新目标：'+target);
 plan.files.push({target,category,source:source||'fixed-package-plan',action,before,after,afterBase64:buffer.toString('base64')});
}
function protection(plan,file,label){const state=fingerprint(file);if(state.sha256!==null)plan.protectedFiles.push({file,...state,label});}
function planIdentity(plan){const {planHash,status,...bound}=plan;return hash(stable(bound));}

/** A local check shared by update and direct reconnect, before staging or activation. */
export function checkJenkinsEntryTarget({settings,installPrefix,runtimeFingerprint,proposedNativeEntry}){
 const configDir=path.resolve(settings.centralConfigDir),clusterFile=path.join(configDir,'jenkins-cluster.json');
 const clusterBytes=bytes(clusterFile),origin=new URL(settings.jenkinsOrigin).href;
 if(clusterBytes===null){
  const registryFiles=[path.resolve(settings.jenkinsRegistryFile||path.join(configDir,'jenkins-bindings.json'))];
  // A new cluster must not reuse an existing approved registry on another prefix.
  const exists=registryFiles.some(file=>bytes(file)!==null);
  return {cluster:null,registryFiles,protectedFiles:[],blocker:exists?{
   id:'UPDATE-JENKINS-CLUSTER-REQUIRED',message:'此登记已有文件但未找到所属Jenkins集群配置。核对原配置目录，或为试点使用独立入口与未占用的登记位置。'}:null};
 }
 const cluster=JSON.parse(clusterBytes),entry=cluster.nativeEntry;
 assert(cluster.kind==='wl-quality-jenkins-cluster'&&cluster.schemaVersion===1,'原集群配置身份无效');
 assert(cluster.jenkinsOrigin===origin,'Jenkins地址变更须另行审批，增量或重连不更换集群身份。','UPDATE-TRUST-DRIFT');
 assert(entry?.loaderFile===path.join(path.resolve(installPrefix),'jenkins/entry.groovy')&&sha.test(entry.loaderHash||'')&&sha.test(entry.runtimeHash||''),'原公共入口路径或摘要身份无效');
 assert(Array.isArray(cluster.registryFiles)&&cluster.registryFiles.length>0&&cluster.registryFiles.length<=1000&&cluster.registryFiles.every(file=>typeof file==='string'&&file.length>0),'集群必须保留明确的批准登记列表。');
 const registryFiles=cluster.registryFiles.map(file=>path.resolve(configDir,file));
 assert(new Set(registryFiles).size===registryFiles.length,'集群登记路径存在重复。');
 const switching=entry.runtimeHash!==runtimeFingerprint||Boolean(proposedNativeEntry&&(entry.loaderHash!==proposedNativeEntry.loaderHash||entry.loaderFile!==proposedNativeEntry.loaderFile));
 const protectedFiles=[];
 let existingBindings=0;
 for(const file of registryFiles){
  const content=bytes(file);
  protectedFiles.push({file,sha256:content===null?null:hash(content),mode:content===null?null:lstatSync(file).mode&0o777,label:'批准Jenkins登记（包括尚未创建的登记路径）'});
  if(!switching||content===null)continue;
  const registry=JSON.parse(content);
  assert(registry.kind==='wl-gate-jenkins-bindings'&&registry.schemaVersion===1&&registry.jenkinsOrigin===origin&&Array.isArray(registry.bindings),'无法确认登记范围，停止切换公共入口：'+file,'UPDATE-JENKINS-REGISTRY-UNKNOWN');
  existingBindings+=registry.bindings.length;
 }
 const blocker=existingBindings?{id:'UPDATE-JENKINS-BINDINGS-PINNED',existingBindings,message:'公共入口变更会影响 '+existingBindings+' 条现有批准登记。当前公共入口保留。请使用独立前缀和配置目录验证单条试点，批准后再协调切换入口和登记。'}:null;
 return {cluster,registryFiles,protectedFiles,blocker};
}

export function assertJenkinsEntryTargetCompatible(input){
 const check=checkJenkinsEntryTarget(input);
 if(check.blocker)throw fail(check.blocker.message,check.blocker.id);
 return check;
}

/** A read-only, hash-bound delta plan. No npm, hook, build or network execution. */
export async function planIncrementalUpdate(input){
 const {manifest,map,settings={}}=input;assert(manifest&&map,'增量更新需要随包清单及步骤映射');
 const mode=resolveMode(input),prefix=targetPrefix(input),projectRoot=input.projectRoot||settings.projectRoot;
 const destination=mode==='project'?path.resolve(projectRoot):prefix;safe(destination,{directory:true});
 const plan={schemaVersion:1,kind:'wl-quality-incremental-update-plan',mode,destination,prefix,
  target:{version:map.gateVersion,runtimeFingerprint:map.runtimeFingerprint,snapshot:manifest.snapshot},
  files:[],protectedFiles:[],blockers:[],requiresRemoteReconcile:false,businessBuildAuthorized:false,
  excludedActions:['business-code-repair','quality-policy-approval','jenkins-job-write','jenkins-build-dispatch','feishu-send','credential-write'],needsRuntimeInstallation:false};
 let entryCheck;
 if(mode==='jenkins'){
  entryCheck=checkJenkinsEntryTarget({settings,installPrefix:prefix,runtimeFingerprint:map.runtimeFingerprint});
  if(entryCheck.blocker){
   plan.status='blocked';plan.blockers.push(entryCheck.blocker);plan.changes=[];plan.planHash=planIdentity(plan);
   return plan;
  }
  assert(entryCheck.cluster,'未找到原集群配置；增量入口不会伪造首次接入。','UPDATE-NOT-ADOPTED');
  plan.protectedFiles.push(...entryCheck.protectedFiles);
 }
 const pointer=path.join(prefix,'gate-installation.json');
 let installed=existsSync(pointer)?readJson(pointer):null;
 const suppliedHome=input.gateHome||(installed?.runtimeFingerprint===map.runtimeFingerprint?installed.gateHome:null);
 if(!suppliedHome||!existsSync(path.join(suppliedHome,'lib/jenkins-integration.js'))){
  plan.needsRuntimeInstallation=true;plan.runtimePreparation={kind:'immutable-snapshot',archive:manifest.packages.find(p=>p.role==='gate')?.path,oldSnapshotRetained:true};
  plan.status='runtime-preparation-required';plan.planHash=planIdentity(plan);return plan;
 }
 plan.runtime=await runtime(path.resolve(suppliedHome),map);
 const sourceRoot=path.resolve(input.root);safe(sourceRoot,{directory:true});
 if(mode==='jenkins'){
  const configDir=path.resolve(settings.centralConfigDir),clusterFile=path.join(configDir,'jenkins-cluster.json');
  const {cluster,registryFiles}=entryCheck;
  const loader=cluster.nativeEntry?.loaderFile;
  const api=await import(pathToFileURL(path.join(plan.runtime.home,'lib/jenkins-installation.js')));
  const generated=api.planJenkinsInstallation({prefix,configDir,jenkinsOrigin:cluster.jenkinsOrigin,registryFiles,centralAgentLabel:cluster.agents.central,reviewSignerAgentLabel:cluster.agents.review});
  const nextEntry=checkJenkinsEntryTarget({settings,installPrefix:prefix,runtimeFingerprint:map.runtimeFingerprint,proposedNativeEntry:generated.nativeEntry});
 assert(stable(nextEntry.cluster)===stable(cluster)&&stable(nextEntry.protectedFiles)===stable(entryCheck.protectedFiles),'计划期间集群或批准登记已变化，请重新预览。','UPDATE-CONCURRENT-CHANGE');
  if(nextEntry.blocker)plan.blockers.push(nextEntry.blocker);
  // Preserve every existing user extension and operational setting. Only the
  // generated native entry and Node directory are replaced after one approval.
  const mergedCluster={...cluster,nativeEntry:generated.nativeEntry,nodeBinDir:generated.files.find(f=>f.file===clusterFile)?JSON.parse(generated.files.find(f=>f.file===clusterFile).text).nodeBinDir:cluster.nodeBinDir};
  for(const f of generated.files){
   if(f.file===path.join(configDir,'jenkins-ops.json')){protection(plan,f.file,'巡检设置与凭据引用');continue;}
   if(f.file===path.join(configDir,'notification-presentation.json')&&existsSync(f.file)){protection(plan,f.file,'中央显示配置');continue;}
   const before=fingerprint(f.file);let baselineHash;
   if(f.file===loader)baselineHash=cluster.nativeEntry.loaderHash;
   else if(f.file===clusterFile)baselineHash=before.sha256;
   else if(f.file===path.join(prefix,'bin/wl-quality')){
    // Old alias must still target the recorded, immutable old runtime.
    const oldHome=input.previousInstallation?.gateHome||installed?.gateHome;
    const quote=v=>"'"+v.replaceAll("'","'\\''")+"'";
    const expectedAlias=oldHome&&'#!/bin/sh\nset -eu\nPATH='+quote(cluster.nodeBinDir)+':"$PATH"\nexport PATH\nexec '+quote(process.execPath)+' '+quote(path.join(oldHome,'bin/wl-quality.js'))+' "$@"\n';
    if(expectedAlias&&before.sha256===hash(expectedAlias))baselineHash=before.sha256;
   }
   addFile(plan,{target:f.file,afterContent:f.file===clusterFile?json(mergedCluster):f.text,afterMode:f.mode,baselineHash,category:f.file===clusterFile?'native-entry-reference':'managed-asset'});
  }
  if(plan.files.some(f=>f.action!=='unchanged'))plan.requiresRemoteReconcile=true;
  for(const relative of ['jenkins-bindings.json','jenkins-fleet.json','automation-config.json','governance-config.json','control-config.json','review-publish-config.json']){
   const file=path.join(configDir,relative);
   if(!registryFiles.includes(file))protection(plan,file,'正式登记／策略／Review信任原件');
  }
  if(installed){
   const desired={...installed,gateHome:plan.runtime.home,runtimeFingerprint:plan.runtime.runtimeFingerprint,...(input.javaPreparation?.baseHome?{javaScanRoot:input.javaPreparation.baseHome}:{})};
   if(stable({...installed,gateHome:path.resolve(installed.gateHome)})!==stable(desired))addFile(plan,{target:pointer,afterContent:json(desired),afterMode:0o600,baselineHash:fingerprint(pointer).sha256,category:'runtime-pointer'});
   else protection(plan,pointer,'已有Gate快照位置');
  }
 }else{
  plan.projectCheckout=captureProjectCheckout(destination);
  const workspaceFile=within(destination,'quality/workspace.json');assert(existsSync(workspaceFile),'项目未接入；请先使用项目接入入口。','UPDATE-NOT-ADOPTED');
  const workspace=readJson(workspaceFile);assert(workspace.kind==='wl-quality-workspace'&&['frontend','backend'].includes(workspace.projectKind),'项目接入清单身份无效');
  const original=committed(destination,'quality/workspace.json');assert(original&&hash(original)===hash(readFileSync(workspaceFile)),'接入清单须与已提交HEAD一致；升级不批准临时策略或受管摘要。','UPDATE-UNCOMMITTED-BASELINE');
  plan.projectKind=workspace.projectKind;plan.fromVersion=workspace.gateVersion;
  const api=await import(pathToFileURL(path.join(plan.runtime.home,'lib/onboard.js')));
  const generated=api.planOnboarding({root:destination,kind:workspace.projectKind,registry:workspace.registry,allowDependencyUpdates:true});
  for(const conflict of generated.hardConflicts||[])addBlock(plan,'UPDATE-PROJECT-CONFLICT',conflict.target+'：'+conflict.reason);
  const known=new Map([...(workspace.managedFiles||[]),...(workspace.hookFiles||[])].map(f=>[f.path,f.sha256]));
  for(const f of generated.files){
   const target=within(destination,f.path);
   if(f.path==='quality/workspace.json'){
    const after=JSON.parse(f.afterContent),beforeWithout={...workspace},afterWithout={...after};
    for(const k of ['managedFiles','hookFiles']){delete beforeWithout[k];delete afterWithout[k];}
    if(stable(beforeWithout)!==stable(afterWithout)){
     plan.needsProjectDependencyMigration=true;
     addBlock(plan,'UPDATE-PROJECT-DEPENDENCY-MIGRATION','项目Gate/依赖或接入身份变化须联动更新锁文件和实际依赖；由目标Gate原生升级事务执行。',{migrationCapable:true});
     protection(plan,target,'接入身份与版本锁');continue;
    }
    addFile(plan,{target,afterContent:f.afterContent,afterMode:f.afterMode,beforeHash:f.beforeHash,baselineHash:hash(original),category:'managed-asset-index'});continue;
   }
   if(protectedProject(f.path)){
    protection(plan,target,'项目策略／版本／构建配置');
    if(f.action!=='unchanged')addBlock(plan,'UPDATE-APPROVAL-REQUIRED','需要审阅的策略或依赖差异：'+f.path,{file:f.path,migrationCapable:/^(?:package\.json|quality-tools\/package(?:-lock)?\.json|pnpm-lock\.yaml)$/.test(f.path)});
    continue;
   }
   if(f.action==='unchanged')continue;
   // The verified Gate plan can introduce a new asset, but never use a missing
   // legacy index as permission to overwrite an existing unowned file.
   if(f.action!=='create'&&!known.has(f.path)&&!genericAllowed('project',f.path)){
    addBlock(plan,'UPDATE-NATIVE-ADAPTER-REQUIRED','资产未登记为Gate受管文件，需对应原生包差异适配：'+f.path);continue;
   }
   const head=committed(destination,f.path),current=bytes(target);
   if(current&&(!head||hash(head)!==hash(current)))addBlock(plan,'UPDATE-UNCOMMITTED-ASSET','受管资产有未提交修改：'+f.path);
   addFile(plan,{target,afterContent:f.afterContent,afterMode:f.afterMode,beforeHash:f.beforeHash,baselineHash:known.get(f.path)});
  }
  if(plan.needsProjectDependencyMigration){
   const manifests=workspace.projectKind==='backend'?['quality-tools/package.json','quality-tools/package-lock.json']:['package.json','pnpm-lock.yaml'];
   const candidates=['quality/workspace.json','quality/rules.lock.json',...manifests].map(file=>within(destination,file));
   plan.nativeMigrationPaths=[...new Set([...candidates,...plan.files.filter(file=>file.action!=='unchanged').map(file=>file.target)])].sort();
  }
  plan.requiresRemoteReconcile=workspace.gateVersion!==map.gateVersion;
 }
 // Feature-only overlays are part of the signed/hashed delivery manifest. They
 // cannot replace policy files or smuggle arbitrary paths into the updater.
 for(const asset of manifest.incrementalAssets||[]){
  if(asset.mode!==mode)continue;
  assert(genericAllowed(mode,asset.target),'特性增量仅允许包内托管脚本路径');
  const src=within(sourceRoot,asset.source),expected=manifest.files?.find(f=>f.path===asset.source)?.sha256;
  assert(sha.test(expected||'')&&hash(readFileSync(src))===expected,'特性资产不等于随包受控摘要','UPDATE-SOURCE-DRIFT');
  const target=within(destination,asset.target);
  addFile(plan,{target,afterContent:readFileSync(src),afterMode:asset.fileMode??0o644,baselineHash:asset.previousSha256,source:asset.source});
 }
 plan.files.sort((a,b)=>a.target.localeCompare(b.target));plan.protectedFiles.sort((a,b)=>a.file.localeCompare(b.file));
 plan.changes=plan.files.filter(f=>f.action!=='unchanged').map(({target,action,category,before,after})=>({target,action,category,before,after}));
 plan.status=plan.blockers.length?'blocked':plan.changes.length?'delta-ready':'unchanged';plan.planHash=planIdentity(plan);return plan;
}

function transactionPaths(plan,options={}){
 const dir=path.resolve(options.stateDir||(plan.mode==='project'?path.join(plan.destination,'quality-reports/upgrades'):path.join(plan.prefix,'upgrade-history')));safe(dir,{directory:true});
 return {dir,lock:path.join(dir,'.update.lock'),journal:path.join(dir,'active.json'),history:path.join(dir,plan.planHash+'.json')};
}
function transactionTarget(input){
 const mode=resolveMode(input),prefix=targetPrefix(input);
 return {mode,prefix,destination:mode==='project'?path.resolve(input.projectRoot||input.settings?.projectRoot):prefix};
}
function verifyPlan(plan){
 const expected=plan.needsRuntimeInstallation?'runtime-preparation-required':plan.blockers?.length?'blocked':plan.changes?.length?'delta-ready':'unchanged';
 assert(plan.kind==='wl-quality-incremental-update-plan'&&plan.planHash===planIdentity(plan)&&plan.status===expected,'增量计划已被修改，重新生成。','UPDATE-PLAN-TAMPERED');
}
function guardProtected(plan){for(const f of plan.protectedFiles)assert(same(fingerprint(f.file),f),'受保护配置在更新前后发生变化：'+f.file,'UPDATE-PROTECTED-DRIFT');}
function verifyFiles(plan){for(const f of plan.files)assert(same(fingerprint(f.target),f.after),'升级后资产核验失败：'+f.target,'UPDATE-POSTCHECK-FAILED');guardProtected(plan);return true;}
function acquire(lock){
 mkdirSync(path.dirname(lock),{recursive:true,mode:0o700});
 const lease=acquireExecutionLock(lock,{kind:'wl-incremental-update-lock',root:path.dirname(lock)},{legacyWorkerless:true});
 if(lease.busy)throw fail(lease.reason,'UPDATE-LOCKED');
 return lease;
}
function persist(file,value){atomic(file,Buffer.from(json(value)),0o600);}
const nativeGuard=(plan,files)=>guardProtected({...plan,protectedFiles:plan.protectedFiles.filter(f=>!files.some(file=>file.target===f.file))});
function validateNativeJournal(journal){
 const expected=journal.plan.nativeMigrationPaths;
 assert(journal.schemaVersion===1&&journal.plan.mode==='project'&&Array.isArray(expected)&&Array.isArray(journal.files)&&
  journal.files.length===expected.length&&journal.files.every((f,index)=>f.target===expected[index]&&within(journal.plan.destination,path.relative(journal.plan.destination,f.target))===f.target&&
    (f.beforeBase64===null?f.before.sha256===null:hash(Buffer.from(f.beforeBase64,'base64'))===f.before.sha256)&&
    (!f.after||f.after.sha256===null||sha.test(f.after.sha256))),'原生迁移事务或回退原件不一致','UPDATE-JOURNAL-TAMPERED');
 if(journal.verifiedAfter)assert(journal.files.every(f=>f.after)&&journal.verifiedAfter===hash(stable(journal.files.map(f=>[f.target,f.before,f.after]))),'原生迁移结果摘要不一致','UPDATE-JOURNAL-TAMPERED');
 return journal;
}
function validateJournal(j){
 verifyPlan(j.plan);assert(j.planHash===j.plan.planHash,'事务与原计划不一致','UPDATE-JOURNAL-TAMPERED');
 if(j.kind==='wl-quality-native-project-migration')return validateNativeJournal(j);
 const intended=j.plan.files.filter(f=>f.action!=='unchanged');assert(j.files.length===intended.length,'事务文件数量被改变','UPDATE-JOURNAL-TAMPERED');
 for(const f of j.files){const original=intended.find(p=>p.target===f.target);assert(original&&same(f.before,original.before)&&same(f.after,original.after)&&f.afterBase64===original.afterBase64,'事务目标被改变','UPDATE-JOURNAL-TAMPERED');
  assert(f.beforeBase64===null?f.before.sha256===null:hash(Buffer.from(f.beforeBase64,'base64'))===f.before.sha256,'回退原件摘要不符','UPDATE-JOURNAL-TAMPERED');}
 return j;
}
function currentJournal(paths,plan){
 if(!existsSync(paths.journal))return null;
 const j=validateJournal(readJson(paths.journal));assert(j.planHash===plan.planHash,'存在另一未完成升级；先恢复或回退该事务。','UPDATE-OTHER-TRANSACTION');
 assert(!['rolling-back','rolled-back'].includes(j.status),'此事务正在回退或等待归档。请使用 --rollback '+j.planHash+' 完成回退。','UPDATE-ROLLBACK-PENDING');
 return j;
}

/** Apply only the approved delta, with durable backups, compare-and-swap and rollback. */
export async function applyIncrementalUpdate(plan,{confirm=false,planHash,stateDir,verify,onEvent=()=>{},simulateCrashAfter}={}){
 verifyPlan(plan);assert(confirm&&planHash===plan.planHash,'应用须确认当前增量planHash。','UPDATE-CONFIRMATION-REQUIRED');
 assert(!plan.blockers.length&&!plan.needsRuntimeInstallation,'当前增量计划存在阻断，未写入。');
 if(plan.status==='unchanged')return {status:'unchanged',planHash:plan.planHash,changedFiles:[],networkExecuted:false,notificationSent:false,remoteModified:false,businessBuildAuthorized:false};
 const paths=transactionPaths(plan,{stateDir}),lease=acquire(paths.lock);let journal;
 try{
  assertProjectCheckout(plan,{exactHead:true});guardProtected(plan);journal=currentJournal(paths,plan);
  if(!journal){
   for(const f of plan.files)assert(same(fingerprint(f.target),f.before),'计划后资产被修改：'+f.target,'UPDATE-CONCURRENT-CHANGE');
   journal={schemaVersion:1,kind:'wl-quality-incremental-transaction',planHash:plan.planHash,status:'prepared',startedAt:new Date().toISOString(),plan,files:[]};
   for(const f of plan.files.filter(f=>f.action!=='unchanged'))journal.files.push({target:f.target,before:f.before,after:f.after,beforeBase64:bytes(f.target)?.toString('base64')??null,afterBase64:f.afterBase64,status:'pending'});
   persist(paths.journal,journal);
  }
  journal.status='applying';persist(paths.journal,journal);let changed=0;
  for(const f of journal.files){
   assertProjectCheckout(plan,{exactHead:true});
   const current=fingerprint(f.target);
   if(f.status==='applied'){assert(same(current,f.after),'中断后已更新文件又被修改：'+f.target,'UPDATE-RESUME-DRIFT');continue;}
   // A process may die after rename but before journalling the completed write.
   if(same(current,f.after)){f.status='applied';persist(paths.journal,journal);continue;}
   assert(same(current,f.before),'中断恢复时资产不等于升级前或升级后摘要：'+f.target,'UPDATE-RESUME-DRIFT');
   atomic(f.target,Buffer.from(f.afterBase64,'base64'),f.after.mode);f.status='applied';persist(paths.journal,journal);changed++;onEvent({phase:'apply',target:f.target,completed:journal.files.filter(x=>x.status==='applied').length,total:journal.files.length});
   if(simulateCrashAfter===changed)throw Object.assign(fail('测试中断','UPDATE-SIMULATED-CRASH'),{leavePending:true});
  }
  assertProjectCheckout(plan,{exactHead:true});verifyFiles(plan);if(verify)assert(await verify(plan)!==false,'升级后独立核验未通过','UPDATE-POSTCHECK-FAILED');
  assertProjectCheckout(plan,{exactHead:true});
  journal.status='completed';journal.completedAt=new Date().toISOString();persist(paths.history,journal);rmSync(paths.journal,{force:true});
  return {status:'updated',planHash:plan.planHash,changedFiles:journal.files.map(f=>f.target),receipt:paths.history,requiresRemoteReconcile:plan.requiresRemoteReconcile,networkExecuted:false,notificationSent:false,remoteModified:false,businessBuildAuthorized:false};
 }catch(e){
  if(journal){journal.status=e.leavePending?'interrupted':'failed';journal.failure={code:e.code||'UPDATE-FAILED',message:e.message};persist(paths.journal,journal);
   if(!e.leavePending){try{restore(journal);journal.status='rolled-back';persist(paths.history,journal);rmSync(paths.journal,{force:true});}catch(rollbackError){journal.rollbackFailure=rollbackError.message;persist(paths.journal,journal);}}
  }
  throw e;
 }finally{lease.release();}
}
function guardRollbackProtected(journal){
 if(journal.kind==='wl-quality-native-project-migration'){
  assert(journal.verifiedAfter,'原生迁移未取得完整的更新后摘要，仅可恢复同一事务。','UPDATE-NATIVE-RESUME-REQUIRED');
  nativeGuard(journal.plan,journal.files);
 }else guardProtected(journal.plan);
}
function verifyRestorable(journal){
 validateJournal(journal);assertProjectCheckout(journal.plan,{exactHead:!journal.completedAt});guardRollbackProtected(journal);
 // Check every target before restoring any file. A late manual edit must not
 // leave an earlier target already rolled back and the rest at the new version.
 for(const f of journal.files){
  const current=fingerprint(f.target);
  assert(same(current,f.before)||same(current,f.after),'回退保留现场后续修改，未覆盖：'+f.target,'UPDATE-ROLLBACK-DRIFT');
 }
}
function restore(journal){
 verifyRestorable(journal);
 for(const f of [...journal.files].reverse()){
  assertProjectCheckout(journal.plan,{exactHead:!journal.completedAt});
  const current=fingerprint(f.target);if(same(current,f.before)){f.status='restored';continue;}
  assert(same(current,f.after),'回退保留现场后续修改，未覆盖：'+f.target,'UPDATE-ROLLBACK-DRIFT');
  if(f.beforeBase64===null)rmSync(safe(f.target));else atomic(f.target,Buffer.from(f.beforeBase64,'base64'),f.before.mode);
  f.status='restored';
 }
 guardRollbackProtected(journal);for(const f of journal.files)assert(same(fingerprint(f.target),f.before),'回退后摘要不符：'+f.target);
}
export async function rollbackIncrementalUpdate(receiptFile,{confirm=false,planHash,stateDir}={}){
 assert(confirm,'回退需要确认');const initial=validateJournal(readJson(receiptFile));assert(initial.planHash===planHash,'回退须绑定原事务planHash');
 const paths=transactionPaths(initial.plan,{stateDir});
 assert([paths.journal,paths.history].includes(path.resolve(receiptFile)),'回退只能使用所选目标的原始事务记录。','UPDATE-WRONG-TARGET');
 const lease=acquire(paths.lock);
 try{
  const source=existsSync(paths.journal)?paths.journal:receiptFile,journal=validateJournal(readJson(source));
  assert(journal.planHash===planHash,'存在另一未完成升级；先处理该事务。','UPDATE-OTHER-TRANSACTION');
  if(source!==paths.journal&&journal.status==='rolled-back')return {status:'already-rolled-back',planHash,receipt:paths.history,executed:false};
  verifyRestorable(journal);
  if(journal.status!=='rolled-back'){
   journal.status='rolling-back';persist(paths.journal,journal);
   restore(journal);journal.status='rolled-back';journal.rolledBackAt=new Date().toISOString();persist(paths.journal,journal);
  }
  persist(paths.history,journal);rmSync(paths.journal,{force:true});
  const native=journal.kind==='wl-quality-native-project-migration';
  return {status:'rolled-back',planHash,receipt:paths.history,executed:true,
   ...(native?{restoredScope:'recorded-project-files',environmentRecoveryRequired:true,nextAction:'按恢复后的项目清单运行 node scripts/quality/workspace-setup.mjs init，或用升级前对应版本恢复本机依赖与 Hook，再运行真实复检。'}:{})};
 }
 finally{lease.release();}
}

function describeTransaction(journal,target,receipt){
 const {plan}=journal;
 assert(plan.mode===target.mode&&plan.destination===target.destination&&(plan.mode==='project'||plan.prefix===target.prefix),'事务不属于所选目标。','UPDATE-WRONG-TARGET');
 const native=journal.kind==='wl-quality-native-project-migration';
 const checkout=projectCheckoutStatus(plan,{exactHead:!journal.completedAt});
 const fileStates=journal.files.map(f=>{
  const current=fingerprint(f.target);
  return {file:f.target,status:same(current,f.before)?'before':f.after?same(current,f.after)?'after':'changed':'unverified'};
 });
 const protectedChanged=plan.protectedFiles.filter(f=>(!native||!journal.files.some(file=>file.target===f.file))&&!same(fingerprint(f.file),f)).map(f=>f.file);
 return {planHash:journal.planHash,status:journal.status,receipt,fromVersion:plan.fromVersion||null,targetVersion:plan.target.version,targetFingerprint:plan.target.runtimeFingerprint,
  startedAt:journal.startedAt,completedAt:journal.completedAt||null,rolledBackAt:journal.rolledBackAt||null,files:fileStates,protectedChanged,
  rollbackAvailable:journal.status!=='rolled-back'&&(!checkout||['verified','legacy-file-digest-only'].includes(checkout.state))&&(!native||!!journal.verifiedAfter)&&!protectedChanged.length&&fileStates.every(f=>f.status!=='changed'),
  ...(checkout?{checkout}:{}),
  ...(native?{rollbackScope:'recorded-project-files',environmentRecoveryRequired:true,resumeOnly:!journal.verifiedAfter}:{})};
}

/** Read without taking a lock, staging a runtime, or displaying backup contents. */
export function inspectIncrementalUpdate(input,{planHash}={}){
 assert(!planHash||sha.test(planHash),'请输入事务回执里的完整 planHash。');
 const target=transactionTarget(input),paths=transactionPaths({...target,planHash},{stateDir:input.stateDir}),activeFile=paths.journal;
 const active=existsSync(activeFile)?describeTransaction(validateJournal(readJson(activeFile)),target,activeFile):null;
 if(planHash){
  const selection=active?.planHash===planHash?active:existsSync(paths.history)?describeTransaction(validateJournal(readJson(paths.history)),target,paths.history):null;
  assert(selection?.planHash===planHash,'所选目标找不到该事务，先用 --status 核对完整编号。','UPDATE-TRANSACTION-NOT-FOUND');
  return {target,active,selection,lock:inspectExecutionLock(paths.lock)};
 }
 const history=existsSync(paths.dir)?readdirSync(paths.dir).filter(name=>/^[a-f0-9]{64}\.json$/.test(name)).map(name=>{
  const receipt=path.join(paths.dir,name);return {receipt,modified:lstatSync(safe(receipt)).mtimeMs};
 }).sort((a,b)=>b.modified-a.modified).slice(0,5).map(item=>{
  const journal=validateJournal(readJson(item.receipt));assert(path.basename(item.receipt)===journal.planHash+'.json','历史事务编号与文件不一致。','UPDATE-JOURNAL-TAMPERED');
  const {files,protectedChanged,...summary}=describeTransaction(journal,target,item.receipt);return summary;
 }):[];
 return {target,active,history,lock:inspectExecutionLock(paths.lock)};
}

/** User-facing orchestration; same inputs for project and operations packages. */
export async function incrementalUpdate(input){
 const {mode,prefix,destination}=transactionTarget(input),pending=transactionPaths({mode,prefix,destination},{stateDir:input.stateDir});
 let plan;
 if(existsSync(pending.journal)){
  const journal=validateJournal(readJson(pending.journal));plan=journal.plan;
  assert(!['rolling-back','rolled-back'].includes(journal.status),'此事务正在回退或等待归档。请使用 --rollback '+journal.planHash+' 完成回退。','UPDATE-ROLLBACK-PENDING');
  assert(plan.mode===mode&&plan.destination===destination&&plan.target.version===input.map.gateVersion&&plan.target.runtimeFingerprint===input.map.runtimeFingerprint,'未完成事务不属于本次交付目标，保留现场；使用原包恢复或回退。');
  assertProjectCheckout(plan,{exactHead:journal.status!=='completed'});
  await runtime(plan.runtime.home,input.map);
 }else plan=await planIncrementalUpdate(input);
 const emit=input.onEvent||(()=>{}),save=input.save||(()=>{});
 emit({phase:'plan',status:plan.status,changes:plan.changes||[],blockers:plan.blockers,needsRuntimeInstallation:plan.needsRuntimeInstallation});
 const migration=plan.mode==='project'&&plan.needsProjectDependencyMigration&&plan.blockers.every(b=>b.migrationCapable===true)&&typeof input.prepareProjectDependencies==='function';
 if(plan.needsRuntimeInstallation||plan.status==='blocked'&&!migration||input.previewOnly)return {...plan,executed:false};
 if(migration){
  const answer=await input.ask?.('按目标Gate原生升级计划更新项目包、受管资产和版本锁；正式质量策略保留。输入1执行，其他取消');
  if(String(answer).trim()!=='1')return {status:'canceled',executed:false,planHash:plan.planHash};
  const paths=transactionPaths(plan,{stateDir:input.stateDir}),lease=acquire(paths.lock);
  let journal;
  try{
   const existing=currentJournal(paths,plan);
   assertProjectCheckout(plan,{exactHead:existing?.status!=='completed'});
   if(existing){
    assert(existing.kind==='wl-quality-native-project-migration','原事务类型冲突','UPDATE-OTHER-TRANSACTION');journal=existing;
    if(journal.status==='completed'&&journal.verifiedAfter&&journal.result){
     persist(paths.history,journal);rmSync(paths.journal,{force:true});
     save(journal.result);return journal.result;
    }
   }
   else{
    assert(Array.isArray(plan.nativeMigrationPaths),'请用当前接入包重新生成原生迁移计划');
    guardProtected(plan);
    for(const f of plan.files)assert(same(fingerprint(f.target),f.before),'计划后资产被修改：'+f.target,'UPDATE-CONCURRENT-CHANGE');
    const files=plan.nativeMigrationPaths.map(target=>({target,before:fingerprint(target),beforeBase64:bytes(target)?.toString('base64')??null}));
    journal={schemaVersion:1,kind:'wl-quality-native-project-migration',planHash:plan.planHash,status:'prepared-native',startedAt:new Date().toISOString(),plan,files};
    persist(paths.journal,journal);
   }
   nativeGuard(plan,journal.files);
   const lockFile=path.join(plan.destination,'quality/rules.lock.json');
   const priorLock=journal.files.find(f=>f.target===lockFile)?.beforeBase64;
   const oldLock=priorLock?JSON.parse(Buffer.from(priorLock,'base64').toString('utf8')):null;
   journal.status='applying-native';persist(paths.journal,journal);
   const migrated=await input.prepareProjectDependencies({plan,projectRoot:plan.destination,gateHome:plan.runtime.home,approvedPlanHash:plan.planHash});
   assert(migrated?.localValidated===true||migrated?.installationValidated===true,'项目原生升级未取得本次本机验证通过回执，保留原生事务供重跑恢复。','UPDATE-PROJECT-VALIDATION-FAILED');
   assertProjectCheckout(plan,{exactHead:true});nativeGuard(plan,journal.files);
   const current=readJson(path.join(plan.destination,'quality/workspace.json'));assert(current.gateVersion===input.map.gateVersion,'项目版本身份未迁移到批准目标');
   const dependency=current.projectKind==='backend'?'quality-tools/node_modules':'node_modules';
   await runtime(path.join(plan.destination,dependency,'@agile-team/wl-skills-gate'),input.map);
   const newLock=readJson(lockFile);assert(newLock['wl-skills-gate']===input.map.gateVersion,'项目工具锁未更新到目标Gate');
   if(input.verify)assert(await input.verify(plan,migrated)!==false,'项目升级独立验证未通过');
   assertProjectCheckout(plan,{exactHead:true});nativeGuard(plan,journal.files);
   for(const f of journal.files)f.after=fingerprint(f.target);
   journal.verifiedAfter=hash(stable(journal.files.map(f=>[f.target,f.before,f.after])));
   journal.status='completed';journal.completedAt=new Date().toISOString();delete journal.failure;
   const result={status:migrated.qualityPassed===false?'project-updated-quality-blocked':'project-updated',qualityPassed:migrated.qualityPassed,
    installationValidated:migrated.installationValidated===true||migrated.localValidated===true,planHash:plan.planHash,receipt:paths.history,
    dependencyMigration:migrated,rollbackScope:'recorded-project-files',environmentRecoveryRequired:true,
    trustMigrationRequired:!!oldLock&&stable(oldLock.tools)!==stable(newLock.tools),requiresRemoteReconcile:true,notificationSent:false,remoteModified:false,businessBuildAuthorized:false};
   journal.result=result;persist(paths.journal,journal);
   persist(paths.history,journal);rmSync(paths.journal,{force:true});
   save(result);return result;
  }catch(error){
   if(journal&&journal.status!=='completed'&&existsSync(paths.journal)){
    journal.status='native-resume-required';journal.failure={code:error.code||'UPDATE-NATIVE-FAILED',message:error.message};
    persist(paths.journal,journal);
   }
   throw error;
  }finally{lease.release();}
 }
 if(plan.status==='unchanged')return applyIncrementalUpdate(plan,{confirm:true,planHash:plan.planHash});
 // A crash recovery uses the persisted original plan, not a partially updated
 // new plan, so all original before/after evidence remains available.
 const paths=transactionPaths(plan,{stateDir:input.stateDir});
 if(existsSync(paths.journal)){const journal=readJson(paths.journal);verifyPlan(journal.plan);plan=journal.plan;emit({phase:'resume',status:journal.status,planHash:plan.planHash});}
 const answer=await input.ask?.('仅更新以上 '+plan.changes.length+' 项受管资产；现场配置和凭据保留。输入1执行，其他取消');
 if(String(answer).trim()!=='1')return {status:'canceled',executed:false,planHash:plan.planHash};
 const result=await applyIncrementalUpdate(plan,{confirm:true,planHash:plan.planHash,stateDir:input.stateDir,verify:input.verify,onEvent:emit});
 save(result);return result;
}
