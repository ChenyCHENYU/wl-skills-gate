import path from 'node:path';
import os from 'node:os';
import {existsSync,readFileSync,realpathSync,lstatSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {planIncrementalUpdate,incrementalUpdate,inspectIncrementalUpdate,rollbackIncrementalUpdate} from './增量升级.mjs';
import {acquireJenkinsOperation,hasPendingJenkinsDispatch} from './执行锁.mjs';
import {chooseRegistry} from './安装源.mjs';
import {runProgress as executeProgress} from './进度.mjs';
import {prepareJavaForUpdate} from './更新Java.mjs';
import {writeProjectFeedback} from './项目向导.mjs';
import {jenkinsTarget,projectTarget,readScopedReceipt} from './运行回执.mjs';
import { fixedRuntimeFingerprint } from './Gate快照.mjs';
export { fixedRuntimeFingerprint } from './Gate快照.mjs';
const read=f=>JSON.parse(readFileSync(f,'utf8').replace(/^\uFEFF/,''));
function installPrefix(settings,mode){
 return path.resolve(process.env.WL_GATE_PREFIX||settings.installPrefix||(process.platform==='darwin'||mode==='project'?path.join(os.homedir(),'.local/share/wl-quality/gate-validation'):'/opt/wl-quality/gate-validation'));
}
function assertIdleConnection(lease){
 const prior=lease.readRecovery?.();
 if(prior?.status!=='connected'&&hasPendingJenkinsDispatch(prior))throw Error('现有Jenkins接线队列或通知待核对。请使用当前运行版本的接线入口确认原结果，再继续升级或回退。');
}

export function parseUpdateOptions(args=[]){
 const options={};
 for(let i=0;i<args.length;i++){
  const key=args[i];
  if(!['--status','--rollback','--target','--root','--json','--text','--preview'].includes(key)||Object.hasOwn(options,key))throw Error('未知或重复的增量参数，请查看 --help。');
  if(['--rollback','--target','--root'].includes(key)){
   const value=args[++i];if(!value||value.startsWith('--'))throw Error(key+' 缺少参数。');options[key]=value;
  }else options[key]=true;
 }
 const status=!!options['--status'],planHash=options['--rollback'],preview=!!options['--preview'];
 if(status&&(planHash||preview)||options['--text']&&(!preview||options['--json'])||options['--json']&&!status&&!preview)throw Error('请选择更新、--preview、--status 或 --rollback；--json 用于只读输出。');
 const mode=options['--target'];
 if(mode&&!['project','jenkins'].includes(mode))throw Error('--target 只接受 project 或 jenkins。');
 if(mode==='jenkins'&&options['--root'])throw Error('--root 仅用于项目事务。');
 return {status,planHash,preview,mode,projectRoot:options['--root'],json:!!options['--json'],text:!!options['--text']};
}
function resolveDeliveryUpdateTarget(map,settings,{mode,projectRoot}={}, {prompt=false}={}){
 const supportsProject=!!map.actions.project,supportsJenkins=!!map.actions.connect&&!map.projectOnly;
 let root=projectRoot||settings.projectRoot||(existsSync(path.join(process.cwd(),'quality/workspace.json'))?process.cwd():null);
 mode=mode||((supportsProject&&projectRoot)||map.projectOnly||supportsProject&&root?'project':supportsJenkins&&(!prompt||!supportsProject)?'jenkins':null);
 if(projectRoot&&!supportsProject||mode==='project'&&!supportsProject||mode==='jenkins'&&!supportsJenkins)throw Error('当前交付包没有所选目标的事务入口。');
 if(mode==='project'&&root){
  root=projectTarget(path.resolve(root)).projectRoot;
  if(!existsSync(path.join(root,'quality/workspace.json')))throw Error('所选项目没有接入清单 quality/workspace.json。');
 }
 return {mode,projectRoot:mode==='jenkins'?null:root};
}

export async function manageDeliveryUpdate({args,options=parseUpdateOptions(args),map,settings,ask,startReceipt}){
 const {status,planHash,preview}=options,readOnly=status||preview;
 if(!status&&!planHash)throw Error('请指定 --status 或 --rollback <完整planHash>。');
 const {mode,projectRoot}=resolveDeliveryUpdateTarget(map,settings,options);
 if(mode==='project'&&!projectRoot)throw Error('请使用 --root <已接入项目Git根>，或从项目根运行。');
 const scope=mode==='project'?projectTarget(projectRoot):jenkinsTarget(settings);
 const input={mode,projectRoot,settings,installPrefix:installPrefix(settings,mode)};
 const inspected=inspectIncrementalUpdate(input,{planHash});
 if(options.json){console.log(JSON.stringify(inspected,null,2));return;}
 const display=transaction=>{
  const state=transaction.checkout?.state;
  const checkout=state&&state!=='verified'?(state==='legacy-file-digest-only'?' · 旧事务按文件摘要核对':' · 当前 Git 检出不匹配'):'';
  console.log('  '+transaction.status+' · '+transaction.planHash+' · 目标 Gate '+transaction.targetVersion+checkout);
 };
 if(readOnly){
  console.log('增量事务 · '+inspected.target.destination);
  if(inspected.active){console.log('当前事务');display(inspected.active);}
  if(inspected.lock){
   for(const [name,entry] of [['升级锁',inspected.lock.owner],['中断恢复锁',inspected.lock.recovery]])if(entry)console.log('  '+name+' · '+({running:'运行中','worker-running':'上轮工作进程仍在运行',stopped:'原进程已退出',unverified:'来源未核对',unreadable:'原件无法读取'})[entry.state]+' · '+(entry.pid?'PID '+entry.pid:'无可核对 PID'));
  }
  for(const transaction of inspected.history||[])display(transaction);
  if(inspected.selection){console.log('选中事务');display(inspected.selection);
   for(const file of inspected.selection.files)console.log('  '+({before:'原版本',after:'更新后',changed:'有后续修改',unverified:'更新后摘要待核验'}[file.status])+' · '+file.file);
   if(inspected.selection.resumeOnly)console.log('  原生迁移尚未完成验证。可续做同一事务，待取得完整摘要后才能回退。');
   else if(inspected.selection.environmentRecoveryRequired)console.log('  回退范围为本轮已记录项目文件。回退后需恢复本机依赖和 Hook。');
   for(const file of inspected.selection.protectedChanged)console.log('  受保护文件已变更 · '+file);
   if(inspected.selection.checkout){
    const checkout=inspected.selection.checkout;
    if(checkout.state==='legacy-file-digest-only')console.log('  旧事务仅核对项目路径和文件摘要，原分支缺少记录。');
    else console.log('  Git 检出 '+(checkout.state==='verified'?'核验通过':'不匹配')+' · 原分支 '+(checkout.expected.ref||'分离 HEAD')+' · 原提交 '+checkout.expected.head);
   }
  }
  if(!inspected.selection&&!inspected.active&&!inspected.history?.length)console.log('尚无本入口的增量事务。');
  return;
 }
 const selection=inspected.selection;
 if(selection.status==='rolled-back'&&selection.receipt!==inspected.active?.receipt){console.log('该事务已回退 · '+selection.receipt);return;}
 if(inspected.active&&inspected.active.planHash!==planHash)throw Error('另一事务尚未关闭，先用 --status 查看当前事务。');
 if(selection.checkout&&!['verified','legacy-file-digest-only'].includes(selection.checkout.state))throw Error('当前 Git 检出不属于选中事务，请回到原分支和提交。');
 if(selection.resumeOnly)throw Error('本轮原生迁移尚未完成验证，请用原增量入口续做同一事务。');
 if(!selection.rollbackAvailable&&selection.status!=='rolled-back')throw Error('存在更新后的现场修改或受保护文件变化。请先用 --rollback '+planHash+' --preview 核对，现场保持原样。');
 console.log('准备回退 · '+inspected.target.destination);display(selection);
 for(const file of selection.files)if(file.status==='after')console.log('  恢复 '+file.file);
 const suffix=planHash.slice(-8);
 if(await ask('输入事务编号末8位 '+suffix+' 确认回退，回车取消',null,true)!==suffix){console.log('已取消回退。');return;}
 const lease=mode==='project'?(await import('./项目重复执行.mjs')).acquireProjectEntry(projectRoot):acquireJenkinsOperation(scope);
 if(lease.busy)throw Error(lease.reason);
 try{
  if(mode==='jenkins')assertIdleConnection(lease);
  const receipt=startReceipt?.('增量事务回退',scope);
  receipt?.phase('恢复原事务已核验的受管资产');
  const result=await rollbackIncrementalUpdate(selection.receipt,{confirm:true,planHash});
  if(result.nextAction)console.log('  '+result.nextAction);
  receipt?.save('增量回退.json',result);
  console.log('回退已核验 · '+result.receipt);
  return result;
 }finally{lease.release();}
}

export async function runDeliveryUpdate({root,manifest,map,settings,ask,save,options={},previewOnly=false,entryLease,startReceipt}){
 if(previewOnly)return previewDeliveryUpdate({root,manifest,map,settings,options});
 let {mode,projectRoot}=resolveDeliveryUpdateTarget(map,settings,options,{prompt:true});
 if(!mode){const choice=await ask('更新对象：1 已接入项目；2 Jenkins节点');if(!['1','2'].includes(choice))throw Error('请选择1或2；本次未执行更新。');mode=choice==='1'?'project':'jenkins';}
 if(mode==='project'&&!projectRoot)projectRoot=await ask('已接入项目的Git根目录');
 ({mode,projectRoot}=resolveDeliveryUpdateTarget(map,settings,{mode,projectRoot}));
 let ownLease;
 const scope=mode==='project'?projectTarget(projectRoot):jenkinsTarget(settings);
 if(!entryLease){
  ownLease=mode==='project'?(await import('./项目重复执行.mjs')).acquireProjectEntry(projectRoot):acquireJenkinsOperation(scope);
  if(ownLease.busy){console.log('[已有任务] '+ownLease.reason+'；本次没有启动更新。');return {status:'already-running',executed:false,exitCode:2};}
 }
 try{
 if(mode==='jenkins')assertIdleConnection(entryLease||ownLease);
 if(mode==='project')projectRoot=scope.projectRoot;
 const receipt=startReceipt?.(mode==='project'?'项目增量更新':'Jenkins节点增量更新',scope);
 const runProgress=(command,args,options)=>executeProgress(command,args,{...options,lease:entryLease||ownLease,saveProgress:receipt?value=>{
  receipt.phase(value.stage);receipt.save('安装进度.json',value);
 }:undefined});
 receipt?.phase('核对当前版本与受管资产');
 const prefix=installPrefix(settings,mode);
 const transactionInput={mode,projectRoot,settings,installPrefix:prefix};
 const {active}=inspectIncrementalUpdate(transactionInput);
 if(active&&(['rolling-back','rolled-back'].includes(active.status)||active.targetFingerprint!==map.runtimeFingerprint)){
  throw Error('存在需要处理的原增量事务 '+active.planHash+'。原包可续做；也可使用 --rollback <完整planHash> 回退。');
 }
 const pointer=path.join(prefix,'gate-installation.json'),previousInstallation=existsSync(pointer)?read(pointer):null;
 const priorConnection=mode==='jenkins'?readScopedReceipt(root,scope,'Jenkins自动接线.json',{legacy:value=>value.kind==='wl-jenkins-auto-connection'&&value.jenkinsOrigin===scope.origin}):null;
 const archive=manifest.packages.find(p=>p.role==='gate'),targetHome=path.join(prefix,'releases',archive.sha256,'node_modules/@agile-team/wl-skills-gate');
 let availableHome=existsSync(targetHome)?targetHome:undefined;
 if(mode==='project'){
  const w=read(path.join(projectRoot,'quality/workspace.json')),native=path.join(projectRoot,w.projectKind==='backend'?'quality-tools/node_modules':'node_modules','@agile-team/wl-skills-gate');
  if(existsSync(native)){
   const home=realpathSync(native),pkg=read(path.join(home,'package.json'));
   if(pkg.name==='@agile-team/wl-skills-gate'&&pkg.version===map.gateVersion){
    if(fixedRuntimeFingerprint(home)===map.runtimeFingerprint)availableHome=home;
   }
  }
 }
 if(availableHome&&fixedRuntimeFingerprint(realpathSync(availableHome))!==map.runtimeFingerprint)throw Error('已有Gate运行时字节与交付快照不同；未导入或执行该运行时。');
 const input={...transactionInput,root,manifest,map,previousInstallation,gateHome:availableHome,previewOnly,ask,save:r=>save('增量更新.json',r)};
 console.log('[1/3] 检查当前版本、目标快照与受管资产；不运行首次安装流程。');
 let initial=active?read(active.receipt).plan:await planIncrementalUpdate(input);
 if(active)input.gateHome=initial.runtime.home;
 save('增量更新计划.json',initial);
 if(initial.needsRuntimeInstallation&&!previewOnly){
  console.log('  准备目标Gate '+map.gateVersion+'新快照；保留当前快照和启用位置。');
  const registry=await chooseRegistry({root,settings,settingsFile:path.join(root,'现场参数.json'),ask,runProgress,preferred:settings.approvedNpmRegistry});
  const r=await runProgress('/bin/sh',[path.join(root,'_执行器/install-gate.sh'),path.join(root,archive.path),prefix,map.runtimeFingerprint,archive.sha256],{cwd:root,env:{...process.env,WL_GATE_NPM_REGISTRY:registry,WL_GATE_NPM_SCOPES:map.npmScopes.join(' '),WL_GATE_PREPARE_ONLY:'1'},label:'仅准备新Gate固定快照',timeoutMs:900000});
  if(r.status!==0)throw Error('新快照准备未通过，原版本继续保留；按错误重跑同一更新入口。');
  input.gateHome=targetHome;initial=await planIncrementalUpdate(input);save('增量更新计划.json',initial);
 }
 if(!previewOnly&&input.gateHome&&(initial.status!=='blocked'||initial.blockers.every(blocker=>blocker.migrationCapable===true))){
  const java=await prepareJavaForUpdate({root,manifest,settings,gateHome:input.gateHome,previousInstallation,mode,projectRoot,runProgress});
  if(java.home){input.javaPreparation=java;process.env.WL_JAVA_SCAN_HOME=java.home;save('分析器增量准备.json',java);}
 }
 let migrationResult,migrationStartedAt;
 input.prepareProjectDependencies=async({plan,projectRoot,gateHome})=>{
  const protectedPaths=new Set(plan.protectedFiles.map(f=>path.relative(projectRoot,f.file).split(path.sep).join('/')).filter(f=>f.startsWith('quality/')&&!['quality/workspace.json','quality/rules.lock.json'].includes(f)));
  console.log('  开始原生依赖迁移与完整standard复验；每15秒显示等待进度。安装完成不等于质量通过。');
  migrationStartedAt=Date.now();
  const executed=await runProgress(process.execPath,[path.join(root,'_执行器/项目升级执行.mjs'),JSON.stringify({projectRoot,gateHome,runtimeFingerprint:map.runtimeFingerprint,projectCheckout:plan.projectCheckout,protectedPaths:[...protectedPaths]})],{cwd:projectRoot,env:process.env,captureStdout:true,label:'项目增量迁移与首扫（结果另判）',timeoutMs:1800000});
  if(executed.status!==0){const e=Error('项目升级执行器未正常返回；已完成阶段保留，按本轮日志恢复。');e.exitCode=executed.status;throw e;}
  const result=JSON.parse(executed.stdout);if(result.kind!=='project-setup-session'||result.root!==projectRoot)throw Error('项目原生升级回执身份不一致');
  migrationResult=result;save('项目版本迁移.json',result);return result;
 };
 console.log('[2/3] 对比变化；无变化零写入，有变化只确认一次。');
 receipt?.phase('对比变更与确认更新');
 input.onEvent=e=>{
  if(e.phase==='plan'){
   for(const f of e.changes||[])console.log('  '+f.action+' '+f.target);
   for(const b of e.blockers||[])console.log('  待处理 '+b.id+'：'+b.message);
  }else if(e.phase==='apply'){receipt?.phase('应用已确认的受管资产');console.log('  更新 '+e.completed+'/'+e.total+' '+e.target);}
  else if(e.phase==='resume'){receipt?.phase('继续原升级事务');console.log('  从原升级事务继续，保留原始备份。');}
 };

 let result;
 try{result=await incrementalUpdate(input);}
 catch(error){
  if(error.code!=='UPDATE-PROJECT-VALIDATION-FAILED'||!migrationResult)throw error;
  const reason=await describeMigrationFailure({projectRoot,gateHome:input.gateHome,result:migrationResult,startedAt:migrationStartedAt});
  result={status:'project-update-incomplete',planHash:(inspectIncrementalUpdate(transactionInput).active||{}).planHash,installationValidated:false,localValidated:false,qualityPassed:false,reason,detail:'版本迁移已执行，本轮安装／首扫验证尚未完成；已完成阶段及原配置保留。',nextAction:'先处理具体原因，再用原增量入口续做同一事务；已完成阶段保留。',nativeResult:migrationResult.reportFile,businessBuildAuthorized:false};
  console.log('[待处理] '+result.detail+'\n本轮原因：'+reason+'\n下一步：'+result.nextAction);process.exitCode=2;
 }
 save('增量更新.json',result);
 receipt?.phase('保存更新与复验结果');
 if(mode==='project'&&migrationResult){
  const workspace=read(path.join(projectRoot,'quality/workspace.json'));
  const feedback=result.status==='project-update-incomplete'?{...result,status:'blocked'}:{...result,status:migrationResult.qualityPassed?'local-validated':'quality-blocked',detail:migrationResult.qualityPassed?'项目增量更新及首扫验证通过。':'项目增量接入验证完成；本轮代码质量仍阻断，不需要重装。',nextAction:'按本轮质量详情处理；修改代码后在01入口选择2重新检查。',receipt:migrationResult.reportFile};
  const report=writeProjectFeedback({root:projectRoot,result:feedback,kind:workspace.projectKind,version:map.gateVersion});save('升级后项目反馈.json',{...feedback,report});console.log('  在项目中查看：'+report);
 }
 console.log('[3/3] '+(result.status==='unchanged'?'受管资产无差异。':result.status==='updated'||result.status==='project-updated'||result.status==='project-updated-quality-blocked'?'差异已更新并复验，升级回执与回退备份已保存。':result.status==='project-update-incomplete'?'本轮未完成验证，具体原因和恢复入口已列出；不作为质量通过。':result.status==='canceled'?'已取消，原版本继续保留。':'尚未执行更新：'+result.status));
 if(result.status==='project-updated-quality-blocked')console.log('  软件接入已验证；本轮质量检查仍阻断，按报告处理，不能据升级成功放行构建。');
 if(result.trustMigrationRequired)console.log('  工具快照已变化：正式规则信任与旧Review授权需要重新复核，不能沿用旧授权放行。');
 if(mode==='jenkins'&&['updated','unchanged'].includes(result.status)){
  result.requiresRemoteReconcile=Boolean(result.requiresRemoteReconcile||priorConnection?.status!=='connected'||priorConnection?.runtimeHash!==map.runtimeFingerprint);
  result.remoteReconciliation=result.requiresRemoteReconcile?'pending-explicit-connection':'not-required-by-local-plan';
  save('增量更新.json',result);
  const entry=map.actions.connect;
  if(result.requiresRemoteReconcile)console.log('  节点资产核验完成，远端公共任务待核对。由运维另行运行 sh '+entry+'。');
  else console.log('  节点资产核验完成。日常检查结果请使用 sh '+entry+' --verify-pilot。');
 }
 if(result.requiresRemoteReconcile)console.log('  正式准入引用需按新快照重新复核；未自动授予构建或Review权限。');
 if(result.blockers?.length)console.log('  原版本继续保留；按上方具体缺项处理后重跑。');
 if(!['unchanged','updated','project-updated','project-updated-quality-blocked','canceled','preview'].includes(result.status)&&!previewOnly)process.exitCode=2;
 return result;
 }finally{ownLease?.release?.();}
}

export async function describeMigrationFailure({projectRoot,gateHome,result,startedAt}){
 let reason=result.failure||result.nextAction||'原生接入验证未完成';
 try{
  const file=path.join(projectRoot,'quality-reports/quality-summary.json');let current=projectRoot;
  for(const part of ['quality-reports','quality-summary.json']){current=path.join(current,part);if(lstatSync(current).isSymbolicLink())throw Error('报告路径为链接');}
  const {validateReportFile}=await import(pathToFileURL(path.join(gateHome,'lib/validate-report.js')));
  const {snapshotSource}=await import(pathToFileURL(path.join(gateHome,'lib/source-state.js')));
  const summary=read(file);
  const at=Date.parse(summary.run?.startedAt);
  if(!validateReportFile(file).ok||summary.run?.root!==projectRoot||summary.run?.sourceDigest!==snapshotSource(projectRoot).digest||!Number.isFinite(at)||!Number.isFinite(startedAt)||at<startedAt)throw Error('不是本轮报告');
  const invalid=summary.checks.filter(c=>c.status==='invalid');if(invalid.length)reason=invalid.slice(0,3).map(c=>c.checkId+'：'+c.reason).join('；');
 }catch{/* Never substitute an old or unverified green report. */}
 return reason;
}

// A preview must not enter the updater orchestrator: even its preview branch
// persists receipts. Resolve one actual target and call only the read-only plan.
export async function previewDeliveryUpdate({root,manifest,map,settings={},options={}}){
 const base={schemaVersion:1,kind:'wl-delivery-update-preview',action:'update',executed:false,networkExecuted:false,notificationSent:false,remoteModified:false,businessBuildAuthorized:false,
  packageVersion:map.gateVersion,target:{version:map.gateVersion,runtimeFingerprint:map.runtimeFingerprint},files:[],changes:[],blockers:[]};
 try{
  const {mode,projectRoot}=resolveDeliveryUpdateTarget(map,settings,options);
  if(mode==='project'&&!projectRoot)return {...base,status:'needs-target',mode:'project',nextAction:'用 --root 指定已接入项目Git根目录，或从该Git根运行。'};
  const prefix=installPrefix(settings,mode);
  const pointer=path.join(prefix,'gate-installation.json');
  if(!projectRoot&&!existsSync(pointer))return {...base,status:'needs-target',mode,
   nextAction:!map.actions.project?'未找到已接入节点：在现场参数.json填写该节点实际installPrefix；首次接入请使用Jenkins接入入口。':'未找到唯一已接入对象：在已接项目Git根运行，或在现场参数.json填写projectRoot；更新节点则填写实际installPrefix。'};
  if(projectRoot&&!existsSync(path.join(projectRoot,'quality/workspace.json')))return {...base,status:'needs-target',mode,projectRoot,
   nextAction:'projectRoot没有已接入清单quality/workspace.json；选择实际已接Git根，首次接入使用项目接入入口。'};
  const {active,lock}=inspectIncrementalUpdate({mode,projectRoot,settings,installPrefix:prefix});
  if(active)return {...base,status:'preview',mode,projectRoot:projectRoot||null,installPrefix:prefix,planStatus:'active-transaction',
   planHash:active.planHash,current:{version:active.fromVersion},target:{version:active.targetVersion,runtimeFingerprint:active.targetFingerprint},
   transaction:active,lock,nextAction:active.checkout&&!['verified','legacy-file-digest-only'].includes(active.checkout.state)?'回到原事务的 Git 分支及提交。':active.resumeOnly?'继续原迁移事务，取得可核验的更新后摘要。':
    active.targetFingerprint!==map.runtimeFingerprint?'使用原交付版本核对未完成事务，或按状态结果预览回退。':
     '核对当前事务后继续，请勿重新生成不同目标的升级计划。'};
  const previousInstallation=existsSync(pointer)?read(pointer):null;
  const workspace=projectRoot?read(path.join(projectRoot,'quality/workspace.json')):null;
  const archive=manifest.packages.find(p=>p.role==='gate');
  if(!archive?.sha256)throw Error('交付清单缺少固定Gate快照');
  const targetHome=path.join(prefix,'releases',archive.sha256,'node_modules/@agile-team/wl-skills-gate');
  let availableHome=existsSync(targetHome)?targetHome:undefined;
  const candidates=[process.env.WL_GATE_HOME,availableHome,previousInstallation?.runtimeFingerprint===map.runtimeFingerprint?previousInstallation.gateHome:undefined,
   projectRoot?path.join(projectRoot,workspace.projectKind==='backend'?'quality-tools/node_modules':'node_modules','@agile-team/wl-skills-gate'):undefined].filter(Boolean);
  for(const candidate of [...new Set(candidates)]){
   if(!existsSync(path.join(candidate,'lib/jenkins-integration.js')))continue;
   const home=realpathSync(candidate),pkg=read(path.join(home,'package.json'));
   if(pkg.name!=='@agile-team/wl-skills-gate'||pkg.version!==map.gateVersion)continue;
   if(fixedRuntimeFingerprint(home)!==map.runtimeFingerprint)throw Object.assign(Error('目标Gate字节与交付快照不同；预览未导入或执行该运行时。'),{code:'UPDATE-RUNTIME-DRIFT'});
   availableHome=home;break;
  }
  const current=workspace?{version:workspace.gateVersion,projectKind:workspace.projectKind}:previousInstallation?{version:previousInstallation.gateVersion||previousInstallation.version||null,runtimeFingerprint:previousInstallation.runtimeFingerprint,gateHome:previousInstallation.gateHome}:null;
  if(current&&!current.version&&current.gateHome&&existsSync(path.join(current.gateHome,'package.json')))current.version=read(path.join(current.gateHome,'package.json')).version;
  const previousLocks=process.env.GIT_OPTIONAL_LOCKS;process.env.GIT_OPTIONAL_LOCKS='0';
  let plan;try{plan=await planIncrementalUpdate({root,manifest,map,settings,mode,projectRoot,installPrefix:prefix,previousInstallation,gateHome:availableHome,previewOnly:true});}
  finally{if(previousLocks===undefined)delete process.env.GIT_OPTIONAL_LOCKS;else process.env.GIT_OPTIONAL_LOCKS=previousLocks;}
  return {...base,status:'preview',mode,projectRoot:projectRoot||null,installPrefix:prefix,current,target:plan.target,planStatus:plan.status,
   planHash:plan.planHash,files:plan.files.map(({target,action,category,before,after})=>({target,action,category,before,after})),changes:plan.changes||[],protectedFiles:plan.protectedFiles,blockers:plan.blockers,
   needsRuntimeInstallation:plan.needsRuntimeInstallation,runtimePreparation:plan.runtimePreparation,needsProjectDependencyMigration:plan.needsProjectDependencyMigration||false,
   requiresRemoteReconcile:plan.requiresRemoteReconcile,excludedActions:plan.excludedActions,
   nextAction:plan.needsRuntimeInstallation?'目标固定运行时尚未准备；本次仅显示已接版本与目标快照。正式更新入口会先准备新快照，再显示实际资产差异；本次未下载。':plan.blockers.length?'按blockers处理后重新预览；未应用任何差异。':plan.changes?.length?'预览到实际受管差异；正式更新时仍会重算并确认，当前未写入。':'已读取现有接入与固定快照，没有受管资产变化。'};
 }catch(error){return {...base,status:'blocked',blockers:[{id:error.code||'UPDATE-PREVIEW-BLOCKED',message:error.message}],nextAction:'预览读取未完成；按具体原因修正目标或现场配置后重试，本次没有执行安装或写入。'};}
}
