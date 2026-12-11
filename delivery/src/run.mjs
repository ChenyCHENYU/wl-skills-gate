import path from 'node:path';
import os from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {readFileSync,existsSync,lstatSync,mkdtempSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createInterface} from 'node:readline/promises';
import {consoleStyle} from './控制台.mjs';
import {projectOptions,projectPreview,renderProjectPreview,simulateProject,writeProjectFeedback} from './项目向导.mjs';
import {selectProjectMode,selectProjectRoot,selectProjectRegistry,guidedProjectPreview,resolveLocalProject,projectRootDefault} from './项目引导.mjs';
import {inspectProjectReentry,selectProjectReentry,acquireProjectEntry,recheckProject,canRestoreHookOnly,restoreLocalHookPath} from './项目重复执行.mjs';
import {autoConnectJenkins,renderAutoConnection,hiddenInput} from './Jenkins自动接线.mjs';
import {openReceiptRun,readScopedReceipt,projectTarget,jenkinsTarget,installTarget} from './运行回执.mjs';
import {acquireJenkinsOperation} from './执行锁.mjs';
const color=consoleStyle({isTTY:process.stdout.isTTY===true});
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),read=f=>{try{return JSON.parse(readFileSync(f,'utf8').replace(f===file('现场参数.json')?/^\uFEFF/:/$^/,''));}catch(e){throw Error(path.basename(f)+'读取失败：'+(e.code||'JSON格式无效，请使用UTF-8、双引号并检查逗号'));}},file=p=>path.join(root,p),hash=b=>createHash('sha256').update(b).digest('hex');
let map,settings,manifest,selectedRegistry,progress,tasks,projectLease,jenkinsLease,receiptRun,receiptStatus;
const taskPlans={
 update:{title:'增量更新',items:[['check','检查版本与受管资产'],['delta','只应用已确认差异'],['verify','复验与保留回退记录']]},
 connect:{title:'Jenkins节点安装',items:[['env','环境与目录检查'],['gate','查验／安装固定Gate'],['java','准备／核验后端分析器'],['entry','生成Jenkins公共入口'],['handover','核验巡检入口并记录业务状态']]},
 project:{title:'项目接入',items:[['env','项目环境与目录检查'],['packages','核对安装源中的固定版本'],['gate','查验／安装固定Gate'],['java','准备后端分析器（前端跳过）'],['apply','确认并执行项目接入'],['verify','核验本次安装、Hook与首扫回执']]},
 register:{title:'工程登记',items:[['env','执行环境与目录检查'],['gate','核验现有固定Gate'],['plan','核对登记前置文件及差异'],['write','确认并写入项目登记'],['handover','核对工程配置并输出下一步']]}
};
async function environment(projectRoot){tasks.start('env');const {preflight}=await import(pathToFileURL(file('_执行器/环境.mjs')));preflight({root,action,settings,prefix:prefix(),projectRoot});tasks.complete('env','依赖版本、当前账号及路径权限通过');}
async function prepareResponsibility(gateHome){
 if(!map.responsibilitySeed)return;
 const {prepareOpsDirectory}=await import(pathToFileURL(path.join(gateHome,'lib/ops-responsibility.js')));
 const result=prepareOpsDirectory({configDir:settings.centralConfigDir,seedFile:path.join(root,map.responsibilitySeed),confirm:true});
 save('人员责任配置.json',result);
 console.log('[责任人] 已载入运行责任目录，保留现场人员与项目映射；身份不授予Review权限。');
}
async function finishHandover(result,g){
 if(result.status==='blocked'){tasks.fail('handover','节点或巡检配置核验未通过');tasks.finish('failed','按失败项修复后重跑同一入口。');return;}
 if(action==='connect'){
  await prepareResponsibility(g.home);
  tasks.complete('handover','巡检配置已核验；项目缺项已留回执，不需运维填三个JSON');
  tasks.finish('completed','节点准备完成。现在继续自动接通Jenkins与飞书，不需要手工建任务或粘贴流水线。');
  const autoTasks=createAutomaticProgress();
  const scope=jenkinsTarget(settings);
  const previous=jenkinsLease.readRecovery()||readScopedReceipt(root,scope,'Jenkins自动接线.json',{legacy:value=>value.kind==='wl-jenkins-auto-connection'&&value.jenkinsOrigin===scope.origin});
  const env={...process.env};delete env.WL_QUALITY_INSPECT_JOBS;delete env.WL_QUALITY_MONITOR;
  const connected=await autoConnectJenkins({settings,node:result.node,gateHome:g.home,env,ask,askSecret:hiddenInput,expectedCiWebhookHash:manifest.notificationChannels?.find(b=>b.channel==='ci')?.webhookSha256,
   previous,
   save:value=>{
    const verifying=value.checks.some(check=>check.id==='verify');
    const sameRuns=JSON.stringify(value.runs)===JSON.stringify(previous?.runs);
    // Early progress or a rejected login must not replace an unconfirmed prior dispatch.
    const keep=value.clusterHash&&verifying&&(!previous||!sameRuns||value.status==='connected'||['NOTIFICATION-UNKNOWN','PROJECT-NOTIFICATION-UNKNOWN'].includes(value.failure?.code));
    if(keep)jenkinsLease.saveRecovery(value);
    save('Jenkins自动接线.json',value);
    if(keep)receiptRun.remember(scope,'Jenkins自动接线.json');
   },
   onEvent:event=>{
    if(event.status==='info'||['node-choice','verify-wait'].includes(event.id)){console.log(color.cyan('  '+event.message));return;}
    if(event.status==='running')autoTasks.start(event.id);
    else if(event.status==='passed')autoTasks.complete(event.id,event.message);
    else if(event.status==='canceled')autoTasks.cancel(event.id,event.message);
    else if(event.status==='failed'&&autoTasks.snapshot().tasks.find(t=>t.id===event.id)?.status==='running')autoTasks.fail(event.id,event.message);
   }});
  autoTasks.finish(connected.status==='connected'?'completed':connected.status==='canceled'?'canceled':connected.status==='needs-input'?'attention':'failed',connected.status==='connected'?(connected.operationalMode==='event-driven-check'?'节点与飞书连通已验证；未运行全量盘点，业务试点待验收。':'Jenkins盘点、通知和本轮复验已完成。'):connected.failure.message);
  result.connection=connected;result.installation.jenkinsConnectionVerified=connected.jenkinsConnectionVerified;
  result.installation.notificationDeliveryVerified=connected.notificationDeliveryVerified;
  result.operations.actualInspectionVerified=connected.projectInspectionVerified;result.operations.monitorEnabled=connected.monitorEnabled;
  result.nextActions=[{owner:connected.status==='connected'?'项目技术经理':'运维',detail:connected.nextAction}];
  save('Jenkins接入.json',result);
  receiptRun.remember(scope,'Jenkins接入.json');
  receiptRun.write('Jenkins接线.txt',renderAutoConnection(connected,{env:{NO_COLOR:'1'},isTTY:false})+'\n');
  console.log(renderAutoConnection(connected));
  receiptStatus=connected.status==='connected'?'completed':connected.status==='canceled'?'canceled':connected.status==='blocked'?'failed':'attention';
  if(connected.status!=='connected')process.exitCode=2;
  return;
 }
 if(result.status==='prepared-pending-integration'){tasks.attention('handover','业务准入配置待交付，详见回执');tasks.finish('attention','本次登记已核验；其余业务准入配置仍待交付。');}
 else{tasks.complete('handover','文件核对通过');tasks.finish('completed','本次登记与文件准备完成；实际检查、Review、飞书和报告访问仍须联验。');}
}
function createAutomaticProgress(){
 const value=createTaskProgressModule({title:'Jenkins与飞书自动接通',tasks:[['access','连接与权限检查'],['node','确认节点并补齐公共标签'],['credentials','复用／安全保存缺失凭据'],['jobs','创建并核验公共任务'],['verify','飞书连通测试与节点回执（全量盘点可选）']],save:progressSaver('Jenkins接线进度.json')});value.enablePersistence();return value;
}
let createTaskProgressModule;

function stage(number,label){console.log(color.cyan('[动作] ')+label);}
async function installationRegistry(preferred){if(selectedRegistry)return selectedRegistry;const {chooseRegistry}=await import(pathToFileURL(file('_执行器/安装源.mjs')));selectedRegistry=await chooseRegistry({root,settings,settingsFile:file('现场参数.json'),ask,runProgress:progress,preferred});return selectedRegistry;}
const action=process.argv[2],args=process.argv.slice(3),preview=args.includes('--preview');
const assert=(ok,m)=>{if(!ok)throw Error(m);};let prompt;
function showHelp(){
 const entry='sh '+map.actions[action];
 console.log(`${entry}  ·  Gate ${map.gateVersion}\n  无参数：${action==='project'?'打开项目操作向导':'进入实际操作向导'}`);
 if(action==='project')console.log(`  ${entry} --preview --text --root .    查看当前 Git 项目的接入步骤\n  ${entry} --preflight --root .        查本机工具和目录权限\n  ${entry} --simulate                 生成前端与 Java 演练示例\n  --preview --json 输出结构化计划，--kind 可选 frontend 或 backend`);
 else{
  console.log(`  ${entry} --preview --text    查看计划和后续操作\n  --preview 单独使用时输出 JSON`);
  if(action==='connect'||action==='register')console.log(`  ${entry} --preflight        查本机工具、配置和目录权限`);
  if(action==='update')console.log(`  ${entry} --status [--target project|jenkins] [--root <已接项目Git根>] [--json]\n  ${entry} --rollback <完整planHash> [--target project|jenkins] [--root <已接项目Git根>] [--preview]\n  --target 和 --root 也适用于实际更新与 --preview。实际回退在终端确认。`);
  if(action==='connect')console.log(`  ${entry} --verify-pilot --job <已登记CHECK> --build <构建号> --sha <完整SHA> [--history-registry <历史登记编号>] [--evidence-only]\n  ${entry} --snapshot-pilot-approval [--preview] [--json]\n  ${entry} --inventory-report --build <wl-quality-doctor具体构建号>\n  升级前用 --snapshot-pilot-approval 保存本机中央登记快照。查看入口只读，可加 --preview 先核对目标。`);
 }
}
async function viewEvidence(){
 const inventory=args.includes('--inventory-report'),options={};
 const snapshot=args.includes('--snapshot-pilot-approval');
 const modes=snapshot?['--snapshot-pilot-approval']:inventory?['--inventory-report','--build']:['--verify-pilot','--job','--build','--sha','--history-registry','--evidence-only'];
 const allowed=new Set([...modes,'--preview','--json']);
 for(let i=0;i<args.length;i++){
  const key=args[i];assert(allowed.has(key)&&!Object.hasOwn(options,key),'未知或重复参数，请用 --help 查看。');
  if(['--job','--build','--sha','--history-registry'].includes(key)){
   const value=args[++i];assert(value&&!value.startsWith('--'),key+' 需要填写值。');options[key]=value;
  }else options[key]=true;
 }
 assert(!inventory||!options['--job']&&!options['--sha'],'巡检归档只需填写具体构建号。');
 const {archiveEvidenceRegistry,readEvidenceRegistrySnapshot,readLiveEvidenceRegistry,evidenceTarget,readBuildEvidence,renderBuildEvidence}=await import('./Jenkins本轮证据.mjs');
 const historical={configDir:settings.centralConfigDir,jenkinsOrigin:settings.jenkinsOrigin,snapshotId:options['--history-registry']};
 if(snapshot){
  const result=archiveEvidenceRegistry({...historical,preview:options['--preview']});
  console.log(options['--json']?JSON.stringify(result,null,2):`登记快照${result.status==='preview'?'预览':'已保存'} · ${result.registryCount} 份批准登记 · ${result.projectCount} 条 CHECK\n历史登记编号 ${result.snapshotId}\n${result.archive}`);return;
 }
 const registry=inventory?undefined:historical.snapshotId?readEvidenceRegistrySnapshot(historical):readLiveEvidenceRegistry(historical);
 const target=evidenceTarget({jenkinsOrigin:settings.jenkinsOrigin,registry,job:options['--job'],build:options['--build'],
  sha:options['--sha'],inventory,historySnapshotId:historical.snapshotId});
 if(options['--preview']){
  const plan={status:'preview',networkExecuted:false,job:target.job,build:target.build,buildUrl:target.buildUrl,project:target.binding?.project,branch:target.binding?.branch,sha:target.sha,historySnapshotId:target.historySnapshotId};
  console.log(options['--json']?JSON.stringify(plan,null,2):`本轮证据只读预览\n${plan.job} #${plan.build}\n${plan.buildUrl}${plan.sha?'\n提交 '+plan.sha:''}`);return;
 }
 const user=await ask('Jenkins 只读账号',process.env.WL_JENKINS_REPORT_USER);
 const token=process.env.WL_JENKINS_REPORT_TOKEN||await hiddenInput('该账号的 Jenkins API Token');
 const findRepair=async facts=>{
  const automationConfigFile=path.join(settings.centralConfigDir,'automation-config.json');
  if(!existsSync(automationConfigFile))return;
  const {home}=await gate();
  const {readBuildPublicationRepair}=await import(pathToFileURL(path.join(home,'lib/governance.js')));
  return readBuildPublicationRepair({automationConfigFile,...facts});
 };
 const result=await readBuildEvidence({target,user,token,findRepair,verifyAccess:!options['--evidence-only']});
 console.log(options['--json']?JSON.stringify(result,null,2):renderBuildEvidence(result));
 if(!['check-verified','inventory-verified'].includes(result.status)||result.status==='check-verified'&&(result.publication!=='verified'||result.completeEvidence==='unverified'||!options['--evidence-only']&&result.acceptance.status!=='evidence-complete'))process.exitCode=2;
}
function showPlan(plan){
 console.log(`${taskPlans[action].title} · 只读预览 · Gate ${map.gateVersion}`);
 if(action==='update'){
  console.log('目标：'+(plan.projectRoot||plan.installPrefix||'待确定'));
  console.log('版本：'+(plan.current?.version||'待确认')+' → '+plan.target.version);
  if(Array.isArray(plan.changes)&&plan.changes.length)console.log('受管差异：'+plan.changes.length+' 项');
  for(const problem of plan.blockers||[])console.log('[待处理] '+(problem.message||problem.reason||problem.id));
  console.log('下一步：'+plan.nextAction);return;
 }
 const groups=[['本机任务',plan.tasks],...(plan.automaticConnection?[['Jenkins 与飞书接线',plan.automaticConnection.tasks.map(label=>({label}))]]:[])];
 for(const [label,items] of groups){
  console.log('\n'+label);
  for(const [i,item] of items.entries())console.log(`  ${i+1}/${items.length} ${item.label}`);
 }
 const connect=action==='connect';
 console.log('\n先准备：'+(connect?'在实际 Jenkins 执行节点核对现场参数、安装源、执行账号和批准凭据。':'核对已提交的项目、固定分支、Jenkins Job 和批准登记配置。'));
 console.log(`本机预检：sh ${map.actions[action]} --preflight`);
 console.log('执行后看：终端公布的本轮目录内的'+(connect?' Jenkins接线.txt 与 Jenkins接入.json':' 项目登记.json'));
}
async function ask(label,value,allowEmpty=false){if(value)return String(value);assert(process.stdin.isTTY,`${label}未填写；请填写现场参数.json，或在交互终端运行。`);prompt||=createInterface({input:process.stdin,output:process.stdout});const value2=(await prompt.question(color.cyan(label+'：'))).trim();prompt.close();prompt=undefined;assert(value2||allowEmpty,`${label}不能为空`);return value2;}
function startReceipt(operation,target){
 assert(!receiptRun,'已有本轮执行回执。');
 receiptRun=openReceiptRun({root,target,operation,gateVersion:map.gateVersion,deliveryRevision:manifest.deliveryRevision,snapshot:manifest.snapshot});
 console.error('[运行回执] '+receiptRun.directory);return receiptRun;
}
function save(name,value){assert(receiptRun,'缺少本轮执行回执。');receiptRun.save(name,value);}
const progressSaver=name=>value=>{receiptRun.phase(value.currentTask?.label||value.stage);save(name,value);};
async function run(command,argv,extra={},label='执行接入操作',timeoutMs=900000,interactive=false){const r=await progress(command,argv,{cwd:root,env:{...process.env,...extra},label,timeoutMs,interactive});assert(!r.error,`${command}无法启动：${r.error?.code||''}；检查Node/npm路径与执行权限。`);if(r.status!==0){const e=Error(`本阶段已停止（${r.status}），按上方原因处理后重跑；尚未登记成功。`);e.exitCode=[129,130,143].includes(r.status)?r.status:2;throw e;}}
function verifyBundle(){
 const declared=new Set(manifest.files.map(entry=>entry.path));
 const referenced=[...Object.values(map.actions),...Object.values(map.seeds||{}),map.responsibilitySeed,...manifest.packages.filter(entry=>entry.role!=='java'||entry.delivery!=='shared-offline').map(entry=>entry.path)].filter(Boolean);
 for(const rel of referenced)assert(declared.has(rel),'交付清单漏列必需文件：'+rel+'；请换用完整交付包。');
 for(const e of manifest.files){const f=file(e.path);assert(existsSync(f)&&lstatSync(f).isFile()&&!lstatSync(f).isSymbolicLink(),'交付文件缺失或无效：'+e.path+'；完整解压同一新版包，迁移现场参数.json和原执行回执目录。');assert(e.path==='现场参数.json'||e.path.startsWith('_工程配置/')&&manifest.editableFiles?.includes(e.path)||hash(readFileSync(f))===e.sha256,'交付文件摘要不符：'+e.path+'；文件已被改动或混用。Node路径由启动器处理，不要编辑受控脚本、删除verifyBundle或修改清单摘要。');}
}
const prefix=()=>process.env.WL_GATE_PREFIX||settings.installPrefix||(process.platform==='darwin'||action==='project'?path.join(os.homedir(),'.local/share/wl-quality/gate-validation'):'/opt/wl-quality/gate-validation');
async function gate(){
 const installed=path.join(prefix(),'gate-installation.json');
 const matches=value=>value?.runtimeFingerprint===map.runtimeFingerprint&&typeof value.gateHome==='string'&&path.isAbsolute(value.gateHome)&&path.relative(prefix(),value.gateHome).startsWith('releases'+path.sep);
 const prior=process.env.WL_GATE_HOME||existsSync(installed)?null:readScopedReceipt(root,installTarget(prefix()),'安装位置.json',{legacy:matches});
 const home=process.env.WL_GATE_HOME||(existsSync(installed)?read(installed).gateHome:null)||(matches(prior)?prior.gateHome:null);
 assert(home&&path.isAbsolute(home)&&existsSync(path.join(home,'lib/jenkins-integration.js')),'尚未准备Gate；先运行本包的节点准备脚本，项目侧直接运行项目接入脚本。');
 const {verifyFixedRuntime}=await import('./Gate快照.mjs');verifyFixedRuntime(home,map.runtimeFingerprint,map.gateVersion);
 const api=await import(pathToFileURL(path.join(home,'lib/jenkins-integration.js')));return {home,api,cli:path.join(home,'bin/wl-skills-gate.js')};
}
async function ensureGate(){
 tasks.start('gate');stage(1,'查验已有Gate固定版本与摘要');let g,reused=false;
 try{g=await gate();reused=true;console.log(color.green('[复用] ')+color.bold('Gate '+map.gateVersion)+' · 版本与摘要一致，跳过下载。');}
 catch{const registry=await installationRegistry(),p=manifest.packages.find(p=>p.role==='gate');stage(2,'首次安装Gate '+map.gateVersion+'；随包TGZ不含完整依赖树，需从所选源取得'+map.npmDependencyCount+'项锁定依赖。');await run('/bin/sh',[file('_执行器/install-gate.sh'),file(p.path),prefix(),map.runtimeFingerprint,p.sha256],{WL_GATE_NPM_REGISTRY:registry,WL_GATE_NPM_SCOPES:map.npmScopes.join(' ')},'安装Gate固定依赖并校验',900000);process.env.WL_GATE_HOME=read(path.join(prefix(),'gate-installation.json')).gateHome;g=await gate();}
 save('安装位置.json',{status:'gate-installed-and-fingerprint-verified',gateHome:g.home,runtimeFingerprint:map.runtimeFingerprint});receiptRun.remember(installTarget(prefix()),'安装位置.json');tasks.complete('gate',reused?'固定版本与摘要核验通过，复用已有安装':'固定版本安装及摘要核验通过');return g;
}
async function java(g){
 tasks.start('java');
 const asset=manifest.packages.find(item=>item.role==='java');
 const api=await import(pathToFileURL(path.join(g.home,'lib/java-distribution.js')));
 const home=api.javaDistributionHome({...process.env,...(settings.javaScanHome?{WL_JAVA_SCAN_HOME:settings.javaScanHome}:{})});
 const mode=existsSync(home)?'verify':'install',env={WL_JAVA_SCAN_HOME:home};
 api.javaReferenceLock();
 if(mode==='install'){
  const {resolveJavaArchive}=await import('./Java离线附件.mjs');
  env.WL_JAVA_SCAN_ARCHIVE=resolveJavaArchive({root,asset,settings});
 }
 stage(3,mode==='verify'?'核验已有 Java 分析器':'用固定 Java 离线附件准备分析器');
 await run('python3',[path.join(g.home,'scripts/java-distribution.py'),mode,'--directory',home,...(env.WL_JAVA_SCAN_ARCHIVE?['--archive',env.WL_JAVA_SCAN_ARCHIVE]:[])],env,'准备／核验后端固定分析器',240000);
 tasks.complete('java','固定离线分发核验通过');return env;
}
async function registryPackages(registry,kind){
const temp=mkdtempSync(path.join(os.tmpdir(),'wl-approved-packages-'));try{const packages=manifest.packages.filter(p=>p.type==='npm'&&(p.role==='gate'||p.appliesTo?.includes(kind)));for(const [index,p] of packages.entries()){
 const r=await progress('npm',['pack',p.name+'@'+p.version,'--json','--ignore-scripts','--registry',registry,'--@agile-team:registry='+registry,'--cache',path.join(temp,'cache'),'--pack-destination',temp,'--fetch-retries=1','--fetch-timeout=60000','--progress=false','--loglevel=error'],{cwd:root,label:'核对固定包 '+(index+1)+'/'+packages.length+' '+p.name+'@'+p.version,timeoutMs:180000,captureStdout:true});if([129,130,143].includes(r.status)){const e=Error('固定包核对已取消，未继续接入。');e.exitCode=r.status;throw e;}assert(r.status===0,`安装源未能提供${p.name}@${p.version}；检查网络及镜像固定产物后重跑。`);let info;try{info=JSON.parse(r.stdout)[0];}catch{throw Error('安装源产物回执无效');}assert(info?.filename&&path.basename(info.filename)===info.filename&&hash(readFileSync(path.join(temp,info.filename)))===p.sha256,`${p.name}与随包快照不同，停止项目接入。`);
 }tasks.complete('packages',packages.length+'个固定配套包摘要一致');}finally{rmSync(temp,{recursive:true,force:true});}
}
async function reportJenkinsReadiness(g,node){
 const clusterFile=path.join(settings.centralConfigDir,'jenkins-cluster.json');
 const {inspectJenkinsReadiness}=await import(pathToFileURL(path.join(g.home,'lib/jenkins-readiness.js')));
 const handover=inspectJenkinsReadiness({clusterFile});
 const nodeValid=handover.steps.find(s=>s.id==='节点公共入口')?.status==='passed';
 const opsFile=path.join(settings.centralConfigDir,'jenkins-ops.json');let opsValid=false,opsFailure;
 if(nodeValid){try{assert(existsSync(opsFile),'巡检配置文件缺失；重跑本包入口生成，勿建空JSON。');const {opsContext}=await import(pathToFileURL(path.join(g.home,'lib/jenkins-ops.js')));opsContext(clusterFile);opsValid=true;}catch(e){opsFailure=e.message;}}
 const status=!nodeValid||!opsValid?'blocked':handover.status==='handover-files-ready'?'prepared-and-handover-files-ready':'prepared-pending-integration';
 const scope=jenkinsTarget(settings);
 node||=readScopedReceipt(root,scope,'Jenkins接入.json',{legacy:value=>value.kind==='jenkins-onboarding-result'&&value.node?.clusterFile===clusterFile})?.node;
 const businessNextActions=handover.steps.filter(s=>s.status!=='passed').map(s=>({item:s.id,owner:s.owner,detail:s.detail}));
 const result={schemaVersion:1,kind:'jenkins-onboarding-result',updatedAt:new Date().toISOString(),status,node,handover,
  installation:{status:nodeValid&&opsValid?'completed':'blocked',scope:'execution-node-files-only',jenkinsConnectionVerified:false,notificationDeliveryVerified:false,businessBuildAuthorized:false},
  nextActions:action==='connect'?[{item:'Jenkins一次接线',owner:'运维',detail:'同一入口将继续自动连接Jenkins、核验凭据并实际运行doctor' }]:businessNextActions,businessNextActions,
  operations:{status:nodeValid&&opsValid?'ops-entry-prepared':'blocked',configFile:opsFile,configurationValidated:opsValid,...(opsFailure?{failure:opsFailure}:{}),job:'wl-quality-doctor',independentOfProjectRegistration:true},businessClosureValidated:false};
 save('Jenkins接入.json',result);
 if(action==='connect')receiptRun.remember(scope,'Jenkins接入.json');
 if(status==='blocked'){
  console.error(color.red('[失败] 节点／巡检入口核验未通过。'));
  console.error(opsFailure||handover.steps.find(s=>s.status!=='passed')?.detail||'查看本次接入回执。');process.exitCode=2;
 }else if(action!=='connect')console.log(color.yellow('[业务状态] ')+(businessNextActions.length?'仍有'+businessNextActions.length+'类准入配置待交付。':'文件已核验；业务执行尚待实际任务验证。')+' 详见 '+receiptRun.file('Jenkins接入.json'));
 return result;
}
async function updateDelivery(updateSettings,entryLease,options={}){
 const {runDeliveryUpdate}=await import('./更新入口.mjs');
 const result=await runDeliveryUpdate({root,manifest,map,settings:updateSettings,ask,save,previewOnly:false,entryLease,startReceipt,options});
 if(result?.exitCode)process.exitCode=result.exitCode;
 if(result?.status==='canceled')receiptStatus='canceled';
 else if(result?.status==='project-updated-quality-blocked'||result?.status==='project-update-incomplete'||result?.requiresRemoteReconcile)receiptStatus='attention';
}
async function main(){
 map=read(file('_执行器/步骤映射.json'));
 assert(Object.hasOwn(map.actions,action),'请使用本包编号脚本。');
 if(args.length===1&&['--help','-h'].includes(args[0])){showHelp();return;}
 settings=read(file('现场参数.json'));manifest=read(file('交付清单.json'));
 assert(settings&&typeof settings==='object'&&!Array.isArray(settings),'现场参数.json须为JSON对象，请保留包内字段结构。');
 if(action==='update'){
  verifyBundle();const {manageDeliveryUpdate,parseUpdateOptions,previewDeliveryUpdate}=await import('./更新入口.mjs');
  const options=parseUpdateOptions(args);
  if(options.status||options.planHash){await manageDeliveryUpdate({options,map,settings,ask,startReceipt});return;}
  if(options.preview){
   const result=await previewDeliveryUpdate({root,manifest,map,settings,options});
   if(options.text)showPlan(result);else console.log(JSON.stringify({...result,action,entry:map.actions[action],executed:false},null,2));
   if(['blocked','needs-target'].includes(result.status)||result.planStatus==='blocked')process.exitCode=2;
   return;
  }
  await updateDelivery(settings,undefined,options);return;
 }
 if(action==='connect'&&(args.includes('--verify-pilot')||args.includes('--inventory-report')||args.includes('--snapshot-pilot-approval'))){verifyBundle();await viewEvidence();return;}
 const project=action==='project'?projectOptions(args):null;
 const preflightOnly=project?.mode==='preflight'||((action==='connect'||action==='register')&&args.length===1&&args[0]==='--preflight');
 const planText=preview&&args.length===2&&args.includes('--text');
 assert(project||preflightOnly||planText||args.length<=1&&args.every(v=>v==='--preview'),'使用 --help 查看参数；可加 --preview --text 查看计划。');verifyBundle();const [major,minor]=process.versions.node.split('.').map(Number);assert(major===22&&minor>=13||major>=24,'需要Node 22.13+（22系列）或24+。');
 if(preflightOnly){
  const projectRoot=project&&(project.root?resolveLocalProject(project.root).root:projectRootDefault({settings,map,manifest})?.root);
  if(project){
   assert(projectRoot,'未定位到项目。请从项目 Git 根执行，或在 --root 中填写本机目录。');
   const plan=projectPreview({projectRoot,kind:project.kind,map,manifest});
   assert(!plan.issues.length&&plan.projectKind!=='unknown',plan.issues.join('；')||'未识别为 PC Vue 或 Java/Maven 项目。');
   console.log('项目：'+plan.projectName+' · '+(plan.gitRef||'Git 引用待确认')+' · '+plan.root);
  }
  console.log('[本机预检] 检查现场参数、本机命令和目录权限。');
  const {preflight}=await import('./环境.mjs');
  preflight({root,action,settings,prefix:prefix(),projectRoot,showChecks:true});
  console.log('[下一步] 继续预览或执行向导；安装源、项目专用工具和远端权限须在后续阶段核验。');return;
 }
 if(project){
  if(!project.mode){
   if(process.stdin.isTTY&&process.stdout.isTTY){
    project.mode=await selectProjectMode({ask});if(!project.mode){console.log('已退出，未执行安装或修改。');return;}
   }else project.mode='preview';
  }
  if(project.mode==='simulate'){const r=simulateProject({bundleRoot:root,map,kind:project.kind,output:project.json?()=>{}:console.log});if(project.json)console.log(JSON.stringify(r,null,2));return;}
  if(project.mode==='preview'){
   if(process.stdin.isTTY&&process.stdout.isTTY&&!project.json&&!project.text){
    const result=await guidedProjectPreview({ask,settings,initialRoot:project.root,kind:project.kind,map,manifest});
    if(result.canceled)console.log('已退出预览；没有安装、下载或修改项目。');return;
   }
   const selected=project.root?resolveLocalProject(project.root).root:projectRootDefault({settings,map,manifest})?.root;
   const p=projectPreview({projectRoot:selected,kind:project.kind,map,manifest});
   if(project.text)renderProjectPreview(p);else console.log(JSON.stringify(p,null,2));
   if(p.status==='blocked')process.exitCode=2;return;
  }
  assert(process.stdin.isTTY&&process.stdout.isTTY,'项目操作需要交互终端；请直接运行编号脚本选择3。尚未下载或修改项目。');
  console.log('\n'+color.bold('项目操作 · 先选本机 Git 目录，已有接入的项目可直接核验。'));
  const chosen=await selectProjectRoot({ask,initialRoot:project.root,settings,kind:project.kind,map,manifest});
  if(chosen.canceled){console.log('已退出，尚未下载或修改项目。');return;}project.root=chosen.root;
  const existingState=inspectProjectReentry({root:project.root,targetVersion:map.gateVersion,runtimeFingerprint:map.runtimeFingerprint});
  if(existingState.configured){
   const operation=await selectProjectReentry({state:existingState,ask});
   if(operation==='inspect'||operation==='quit'){console.log('[本次结束] 仅核验接入现状；安装0次、扫描0次，未修改项目。');return;}
   const needsCommit=['restore','update'].includes(operation)&&existingState.uncommitted?.length;
   if((['restore','check'].includes(operation)&&existingState.needsUpdate)||needsCommit||existingState.problems?.length&&operation!=='update'){
    console.log(color.yellow('[需要处理] ')+(existingState.needsUpdate?'当前固定版本不同，先选择4增量升级；不会按首次安装覆盖。':needsCommit?'请先审阅并正常提交接入文件，再恢复或升级；不自动暂存和提交。':'接入资产存在上方列出的冲突，保留现场，不重复写入。'));
    if(needsCommit)for(const file of existingState.uncommitted)console.log('  待提交：'+file);
    process.exitCode=2;return;
   }
   if(operation==='check'&&!existingState.canScan){console.log(color.yellow('[尚未复检] ')+'先选择3恢复缺失依赖或本机Hook；本轮未扫描，也未重复安装。');process.exitCode=2;return;}
   projectLease=acquireProjectEntry(project.root);if(projectLease.busy){console.log(color.yellow('[已有任务] ')+projectLease.reason);process.exitCode=2;return;}
   if(operation==='restore'&&canRestoreHookOnly(existingState)){
    startReceipt('项目恢复',projectTarget(project.root));receiptRun.phase('恢复本机Hook');
    const result=await restoreLocalHookPath({state:existingState,ask});
    if(result.status==='canceled'){receiptStatus='canceled';console.log('[已取消] '+result.detail);return;}
    const report=writeProjectFeedback({root:project.root,result,kind:existingState.projectKind,version:map.gateVersion});save('项目环境恢复.json',{...result,report});console.log(color.green('[环境已恢复] ')+result.detail+'\n下一步：'+result.nextAction+'\n在项目中查看：'+report);return;
   }
   if(operation==='check'){
    startReceipt('项目复检',projectTarget(project.root));
    const {runProgress}=await import('./进度.mjs');
    const result=await recheckProject({state:existingState,map,runProgress:(command,argv,options)=>runProgress(command,argv,{...options,lease:projectLease,saveProgress:progressSaver('安装进度.json')})});
    const report=writeProjectFeedback({root:project.root,result,kind:existingState.projectKind,version:map.gateVersion});
    save('项目复检.json',{...result,root:project.root,report,dependencyInstallationExecuted:false});
    if(!result.qualityPassed)receiptStatus='attention';
    console.log((result.qualityPassed?color.green:color.yellow)('[复检结果] ')+result.detail);if(result.reason)console.log('本轮原因：'+result.reason);console.log('在项目中查看：'+report+'\n下一步：'+result.nextAction);process.exitCode=result.exitCode;return;
   }
   if(operation==='update'){
    await updateDelivery({...settings,projectRoot:project.root},projectLease);return;
   }
   project.reentryAction=operation;
  }

  const source=await selectProjectRegistry({ask,settings,projectRoot:project.root});
  if(source.canceled){console.log('已退出，尚未下载或修改项目。');return;}settings.approvedNpmRegistry=source.registry;
  if(!projectLease){projectLease=acquireProjectEntry(project.root);if(projectLease.busy){console.log(color.yellow('[已有任务] ')+projectLease.reason);process.exitCode=2;return;}}

 }
 if(preview){const plan={status:'preview',executed:false,action,entry:map.actions[action],packageVersion:map.gateVersion,...(action==='connect'?{automaticConnection:{executed:false,afterNodeInstallation:true,tasks:['连接与权限检查','确认节点并补齐公共标签','复用／安全保存缺失凭据','创建并核验公共任务','飞书连通测试与节点回执（全量盘点可选）']}}:{}),tasks:taskPlans[action].items.map(([id,label])=>({id,label,status:'pending'}))};if(planText)showPlan(plan);else console.log(JSON.stringify(plan,null,2));return;}
 const {createTaskProgress}=await import(pathToFileURL(file('_执行器/任务进度.mjs')));
 createTaskProgressModule=createTaskProgress;
 let registerRoot;
 if(action==='register'){
  registerRoot=resolveLocalProject(await ask('已接入并提交的项目Git根目录',settings.projectRoot)).root;
  startReceipt('项目登记',{...projectTarget(registerRoot),registryFile:path.resolve(settings.jenkinsRegistryFile)});
 }else if(action==='connect')startReceipt('Jenkins接线',jenkinsTarget(settings));
 else startReceipt(project.reentryAction==='restore'?'项目恢复':project.reentryAction==='resume'?'项目续跑':'项目接入',projectTarget(project.root));
 tasks=createTaskProgress({title:taskPlans[action].title,tasks:taskPlans[action].items,save:progressSaver('任务进度.json')});
 tasks.enablePersistence();
 const {runProgress}=await import(pathToFileURL(file('_执行器/进度.mjs')));
 progress=(command,argv,options)=>runProgress(command,argv,{...options,lease:projectLease||jenkinsLease,context:()=>tasks.context(),onUpdate:value=>tasks.childUpdate(value),saveProgress:progressSaver('安装进度.json')});
 if(action==='project'){
  tasks.start('env');const projectRoot=project.root||await ask('项目Git根目录',settings.projectRoot);const {preflight}=await import(pathToFileURL(file('_执行器/环境.mjs')));preflight({root,action,settings,prefix:prefix(),projectRoot});const selected=projectPreview({projectRoot,kind:project.kind,map,manifest});assert(!selected.issues.length,selected.issues.join('；'));assert(selected.projectKind!=='unknown','项目类型未识别；仅支持已批准PC Vue或Java/Maven项目');tasks.complete('env','项目Git根、依赖与目录权限通过');
  const workspaceFile=path.join(projectRoot,'quality/workspace.json');
  const workspace=existsSync(workspaceFile)?read(workspaceFile):null,plannedKind=workspace?.projectKind||selected.projectKind;
  tasks.start('packages');
  const registry=await installationRegistry(settings.approvedNpmRegistry||workspace?.registry);
  await registryPackages(registry,plannedKind);
  const g=await ensureGate();
  let kind;try{kind=workspace?.projectKind||(await import(pathToFileURL(path.join(g.home,'lib/onboard.js')))).detectProject({root:projectRoot,kind:project.kind||'auto'}).kind;}catch(e){if(selected.projectKind!=='frontend'||project.kind)throw e;assert(await ask('检测到Vue项目；请确认它是PC管理端（输入1确认，其他取消）')==='1','项目范围未确认，未继续安装项目依赖');kind='frontend';}
  assert(kind===plannedKind,'项目类型在固定版本核对期间发生变化，请重跑预览确认。');
  let extra={};if(kind==='backend')extra=await java(g);else tasks.skip('java','前端项目无需后端分析器');
  tasks.start('apply');const {snapshotProjectReceipts,inspectProjectResult}=await import(pathToFileURL(file('_执行器/项目回执.mjs')));
  const {prepareJavaHooks,rollbackEmptyJavaHooks}=await import('./Java接线.mjs');
  const javaHooks=kind==='backend'?await prepareJavaHooks({root:projectRoot,ask,save}):null;
  if(javaHooks?.status==='canceled'){const result={status:'canceled',localValidated:false,detail:'已取消Java接线，项目接入尚未完成。'};const report=writeProjectFeedback({root:projectRoot,result,kind,version:map.gateVersion});save('项目接入.json',{root:projectRoot,...result,report});tasks.cancel('apply',result.detail);tasks.attention('verify','尚未执行本机验证');tasks.finish('canceled',result.detail);console.log('在项目中查看：'+report);return;}
  const before=snapshotProjectReceipts(projectRoot);prompt?.close();prompt=undefined;
  const {projectInitializationRoute}=await import(pathToFileURL(path.join(g.home,'lib/init-route.js')));const route=project.reentryAction==='restore'?{mode:'workspace',reason:'explicit-environment-restore'}:projectInitializationRoute({root:projectRoot});
  const childArgs=route.mode==='project'?[g.cli,'setup','project','--root',projectRoot,'--registry',registry,'--kind',kind]:[g.cli,'setup','workspace','--root',projectRoot];
  console.log('[进度说明] 总体百分比按完成任务数计算；实际安装包含多次差异确认与首扫，请按提示操作。');
  let commandError;try{await run(process.execPath,childArgs,extra,'项目接入：核对计划后确认安装',0,true);}catch(e){commandError=e;}
  tasks.returned('apply','入口已返回，等待核验本次真实回执');tasks.start('verify');
  const result=inspectProjectResult(projectRoot,before,{interactive:process.stdin.isTTY===true&&process.stdout.isTTY===true,exitCode:commandError?.exitCode||0});
  if(commandError&&result.localValidated)throw Error('命令异常退出，与通过回执不一致；保留证据后人工核对');
  if(commandError&&!result.reason)result.reason=commandError.message;
  if([129,130,143].includes(commandError?.exitCode))receiptStatus='canceled';
  if(rollbackEmptyJavaHooks(projectRoot,javaHooks)){save('Java接线.json',{...javaHooks,status:'restored-before-hooks-created',after:null,changed:false});console.log('[已恢复] 尚未生成Gate Hook，已恢复本次新设的Java Hook路径。');}
  const report=writeProjectFeedback({root:projectRoot,result,kind,version:map.gateVersion});save('项目接入.json',{root:projectRoot,...result,report,businessClosureValidated:false});
  if(result.localValidated){tasks.complete('apply','本次真实回执证明已执行');tasks.complete('verify',result.receipt);tasks.finish('completed',result.detail);}
  else if(result.status==='preview'){tasks.preview('apply','本次为只读计划，未执行安装');tasks.preview('verify','没有本次安装验证结果');tasks.finish('preview',result.detail);}
  else if(result.status==='canceled'){tasks.cancel('apply',result.detail);tasks.attention('verify','尚未完成本机验证');tasks.finish('canceled',result.detail);}
  else{tasks.attention('apply',result.installationValidated?'已完成工具安装，质量检查仍未通过':'本次执行未完成全部验证');tasks.attention('verify',result.reason||result.detail);tasks.finish('attention',result.detail);process.exitCode=2;}
  console.log('\n'+color.bold('在项目中查看：')+'\n  '+report);if(result.reason)console.log(color.yellow('本轮原因：')+result.reason);console.log('下一步：'+(result.nextAction||'按本轮原因处理，再运行同一入口；不需要从头重装。'));
  return;
 }
 if(action==='connect'){
  await environment();
  jenkinsLease=acquireJenkinsOperation(jenkinsTarget(settings));
  assert(!jenkinsLease.busy,jenkinsLease.reason);
  const {assertJenkinsEntryTargetCompatible}=await import('./增量升级.mjs');
  const entryTarget={settings,installPrefix:prefix(),runtimeFingerprint:map.runtimeFingerprint};
  const approval=assertJenkinsEntryTargetCompatible(entryTarget);
  const g=await ensureGate();let extra={};if(settings.prepareJavaAnalyzer===false)tasks.skip('java','按prepareJavaAnalyzer=false跳过，未宣称分析器就绪');else extra=await java(g);const api=await import(pathToFileURL(path.join(g.home,'lib/jenkins-installation.js')));const input={prefix:prefix(),configDir:settings.centralConfigDir,jenkinsOrigin:settings.jenkinsOrigin,registryFiles:approval.registryFiles,centralAgentLabel:approval.cluster?.agents?.central||settings.centralAgentLabel,reviewSignerAgentLabel:approval.cluster?.agents?.review||settings.reviewSignerAgentLabel};tasks.start('entry');console.log(color.cyan('[动作] ')+"生成公共入口与巡检配置");const plan=api.planJenkinsInstallation(input);
  const plannedTarget={...entryTarget,proposedNativeEntry:plan.nativeEntry};
  assert(JSON.stringify(assertJenkinsEntryTargetCompatible(plannedTarget))===JSON.stringify(approval),'准备期间中央登记变化，请重新核对。');
  if(plan.files.some(f=>f.action==='update')){console.log('发现已存在配置的变更：'+plan.files.filter(f=>f.action==='update').map(f=>f.file).join('、'));if(await ask('输入1确认更新公共入口')!=='1'){console.log('已取消，保留原入口。');tasks.cancel('entry','操作人取消更新');tasks.finish('canceled','已完成步骤保留，公共入口未更新；下次重跑会重新核对。');return;}}
  assert(JSON.stringify(assertJenkinsEntryTargetCompatible(plannedTarget))===JSON.stringify(approval),'确认期间中央登记变化，请重新核对。');
  const result=api.applyJenkinsInstallation({...input,confirm:true,planHash:plan.planHash});if(extra.WL_JAVA_SCAN_HOME)result.nodeEnvironment.WL_JAVA_SCAN_HOME=extra.WL_JAVA_SCAN_HOME;receiptRun.write('生成_公共入口.Jenkinsfile',result.pipelineScript);tasks.complete('entry','公共入口、集群及独立运维巡检配置已准备');tasks.start('handover');const readiness=await reportJenkinsReadiness(g,result);await finishHandover(readiness,g);return;
 }
 await environment();tasks.start('gate');const g=await gate();tasks.complete('gate','固定版本与运行时摘要一致');
 if(action==='register'){
  jenkinsLease=acquireJenkinsOperation(jenkinsTarget(settings));
  assert(!jenkinsLease.busy,jenkinsLease.reason);
  tasks.start('plan');const projectRoot=registerRoot,kind=(await import(pathToFileURL(path.join(g.home,'lib/onboard.js')))).detectProject({root:projectRoot,kind:'auto'}).kind;const seedFile=settings.registrationFile?path.resolve(settings.registrationFile):file(map.seeds[kind]);assert(!/REPLACE(?:_|\b)/.test(readFileSync(seedFile,'utf8')),'项目登记说明仍含占位值：'+seedFile+'；工程维护者填写真实仓库、Job及批准构建／Review配置。');
  const {readJenkinsRegistryScope,requireListedRegistry}=await import('./Jenkins登记范围.mjs');
  const clusterFile=path.join(settings.centralConfigDir,'jenkins-cluster.json');
  const scope=readJenkinsRegistryScope(clusterFile,{expectedOrigin:settings.jenkinsOrigin,expectedConfigDir:settings.centralConfigDir});
  const registryFile=requireListedRegistry(scope,settings.jenkinsRegistryFile);
  const input={root:projectRoot,seedFile,registryFile,clusterFile};const p=g.api.planJenkinsBinding(input);console.log(JSON.stringify(p.summary,null,2));tasks.complete('plan','项目、前置文件、范围与摘要核验通过');tasks.start('write');if(await ask('确认项目、分支、范围和Job，输入1确认登记')!=='1'){console.log('已取消登记。');tasks.cancel('write','操作人未确认写入');tasks.finish('canceled','登记未写入；已完成核验保留，后续任务未执行。');return;}const r=await g.api.applyJenkinsBinding({...input,confirm:true,planHash:p.planHash});save('项目登记.json',r);console.log('[通过] 项目已登记（jenkins-binding-written）。');tasks.complete('write','jenkins-binding-written');tasks.start('handover');const readiness=await reportJenkinsReadiness(g);await finishHandover(readiness,g);return;
 }

}
try{await main();}
catch(e){const canceled=[129,130,143].includes(e.exitCode);receiptStatus=canceled?'canceled':'failed';tasks?.failCurrent(e.message,canceled);console.error(color.red('[未完成] ')+e.message);process.exitCode=e.exitCode||2;}
finally{
 projectLease?.release?.();jenkinsLease?.release?.();prompt?.close();
 if(receiptRun){
  const progressStatus=tasks?.snapshot().status;
  const status=receiptStatus||(progressStatus==='preview'?'attention':['completed','attention','canceled','failed'].includes(progressStatus)?progressStatus:process.exitCode?'failed':'completed');
  try{receiptRun.finish(status,process.exitCode||0);}catch(error){console.error('[回执] 终态保存失败：'+error.message);process.exitCode=process.exitCode||2;}
 }
}
