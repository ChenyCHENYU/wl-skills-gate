import path from 'node:path';
import {existsSync,lstatSync,realpathSync,readFileSync,mkdirSync,writeFileSync,renameSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {fixedRuntimeFingerprint} from './更新入口.mjs';
import {consoleStyle} from './控制台.mjs';
import {acquireExecutionLock} from './执行锁.mjs';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const parse=file=>JSON.parse(readFileSync(file,'utf8'));
const quit=value=>/^(?:q|退出)$/i.test(value);
const c=()=>consoleStyle({isTTY:process.stdout.isTTY===true});
function git(root,args){const r=spawnSync('git',['-C',root,...args],{encoding:'utf8',timeout:15000,maxBuffer:1024*1024});return r.status===0?r.stdout.trim():null;}
function inside(root,relative){
 if(typeof relative!=='string'||!relative||path.isAbsolute(relative)||relative.includes('\\')||relative.split('/').some(p=>['','..','.','.git','node_modules'].includes(p)))throw Error('登记资产路径不安全');
 let file=root;for(const part of relative.split('/')){file=path.join(file,part);if(existsSync(file)&&lstatSync(file).isSymbolicLink())throw Error('登记资产包含符号链接');}
 return file;
}
function ordinary(root,relative){const file=inside(root,relative);if(!existsSync(file)||!lstatSync(file).isFile())throw Error('文件缺失：'+relative);return file;}
function trackedSame(root,relative){const r=spawnSync('git',['-C',root,'show','HEAD:'+relative],{encoding:null,timeout:15000,maxBuffer:8*1024*1024});return r.status===0&&existsSync(path.join(root,relative))&&hash(r.stdout)===hash(readFileSync(path.join(root,relative)));}

// Read-only detection. A manifest or an old green report is never a new scan.
export function inspectProjectReentry({root,targetVersion,runtimeFingerprint}){
 root=realpathSync(root);const file=path.join(root,'quality/workspace.json');if(!existsSync(file))return {status:'not-configured',configured:false,root};
 const problems=[],missing=[],uncommitted=[];let workspace;
 try{workspace=parse(ordinary(root,'quality/workspace.json'));if(workspace.schemaVersion!==1||workspace.kind!=='wl-quality-workspace'||!['frontend','backend'].includes(workspace.projectKind))throw Error('接入清单身份无效');}catch(e){return {status:'configuration-conflict',configured:true,root,problems:[e.message],canScan:false,canResume:false};}
 const directory=workspace.projectKind==='backend'?'quality-tools/':'',roles=workspace.projectKind==='backend'?['gate','bd']:['gate','kit','ui'];
 let pkg;try{pkg=parse(ordinary(root,directory+'package.json'));}catch(e){problems.push(e.message);}
 const tools=[];
 for(const role of roles){
  const name='@agile-team/wl-skills-'+role,buckets=['dependencies','devDependencies','optionalDependencies','peerDependencies'].filter(b=>pkg?.[b]?.[name]!==undefined);
  const declared=buckets.length===1?pkg[buckets[0]][name]:null;
  if(buckets.length>1)problems.push(name+'在'+buckets.join('、')+'重复声明；保留现场，需核对后合并，不再次安装叠加');
  else if(!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(declared||''))problems.push(name+'未固定为唯一明确版本');
  const location=path.join(root,directory,'node_modules',name);let home,version;
  try{home=realpathSync(location);if(!home.startsWith(root+path.sep))throw Error('工具位于项目外');const value=parse(path.join(home,'package.json'));if(value.name!==name)throw Error('工具身份不同');version=value.version;if(version!==declared)throw Error('实际版本与声明不同');}catch{missing.push(name+'缺失或版本不一致');home=null;}
  tools.push({role,name,declared,version,home});
 }
 const gate=tools.find(t=>t.role==='gate');if(gate?.declared!==workspace.gateVersion)problems.push('Gate依赖声明与接入清单版本不同');
 const hooks=workspace.hookFiles||[],managed=workspace.managedFiles||[],seen=new Set();
 for(const item of [...hooks,...managed]){
  try{if(!item||seen.has(item.path)||!/^[a-f0-9]{64}$/.test(item.sha256||''))throw Error('受管资产登记缺失、重复或摘要无效');seen.add(item.path);if(hash(readFileSync(ordinary(root,item.path)))!==item.sha256)throw Error('登记资产已改变：'+item.path);}catch(e){problems.push(e.message);}
 }
 const names=workspace.projectKind==='backend'?['pre-push','commit-msg']:['pre-commit','pre-push','commit-msg'];
 const source=workspace.hooksPath==='.husky/_'?'.husky':workspace.hooksPath;
 for(const name of names){const rel=source+'/'+name;if(!hooks.some(h=>h.path===rel))problems.push('缺少Hook登记：'+rel);}
 let actualHooks=git(root,['config','--path','--get','core.hooksPath']);
 if(actualHooks!==workspace.hooksPath)missing.push(actualHooks?'当前Hook路径与登记不同；保留自定义设置':'本机Hook尚未激活');
 if(workspace.hooksPath==='.husky/_'&&!existsSync(path.join(root,'.husky/_/h')))missing.push('Husky转发器尚未准备');
 const lock=directory?'quality-tools/package-lock.json':'pnpm-lock.yaml';if(!existsSync(path.join(root,lock)))missing.push('依赖锁缺失：'+lock);
 for(const rel of ['quality/workspace.json',directory+'package.json',lock,...hooks.map(h=>h.path),...managed.map(m=>m.path)]){
  try{ordinary(root,rel);if(!trackedSame(root,rel))uncommitted.push(rel);}catch{}
 }
 let canResume=false,priorInstallationValidated=false,priorFailure=null;
 const receipt=path.join(root,'quality-reports/onboarding/execution.json');
 if(existsSync(receipt)){
  try{const v=parse(ordinary(root,'quality-reports/onboarding/execution.json'));if(v.root!==root||v.kind!=='onboarding-execution')throw Error('原接入回执来自其他目录或身份不符；不清空旧记录');priorInstallationValidated=v.installationValidated===true||v.localValidated===true;canResume=!priorInstallationValidated;priorFailure=v.failure||null;}catch(e){problems.push(e.message);}
 }
 const needsUpdate=workspace.gateVersion!==targetVersion;
 let runtimeMatches=false;
 if(!needsUpdate&&gate?.home){try{runtimeMatches=fixedRuntimeFingerprint(gate.home)===runtimeFingerprint;if(!runtimeMatches)problems.push('项目Gate运行时摘要与本包不符；不执行已改变的工具');}catch(e){problems.push(e.message);}}
 let lastReport=null;const summary=path.join(root,'quality-reports/quality-summary.json');
 if(existsSync(summary))try{const s=parse(ordinary(root,'quality-reports/quality-summary.json'));lastReport={decision:s.decision?.status||'unknown',at:s.run?.finishedAt||s.run?.startedAt||null,eventId:s.run?.eventId||null,forThisDirectory:s.run?.root===root,invalidReasons:(s.checks||[]).filter(v=>v.status==='invalid').slice(0,3).map(v=>v.checkId+'：'+v.reason)};}catch{}
 const status=problems.length?'configuration-conflict':needsUpdate?'version-update-required':missing.length?'environment-recovery-required':canResume?'configured-verification-pending':'configured-ready';
 return {kind:'project-reentry-inspection',status,configured:true,root,workspace,projectKind:workspace.projectKind,currentVersion:workspace.gateVersion,targetVersion,expectedRuntimeFingerprint:runtimeFingerprint,needsUpdate,tools,gateHome:gate?.home||null,runtimeMatches,problems,missing,uncommitted:[...new Set(uncommitted)],canResume,priorInstallationValidated,priorFailure,lastReport,canScan:!problems.length&&!needsUpdate&&!missing.length&&runtimeMatches,qualityPassed:null,scanExecuted:false};
}

export function renderProjectReentry(state,{output=console.log}={}){
 output('\n'+c().bold('已检测到项目接入记录 · 默认不重复安装'));
 output('项目：'+path.basename(state.root)+'｜当前Gate '+(state.currentVersion||'待核对')+'｜交付目标 '+(state.targetVersion||'待核对'));
 for(const t of state.tools||[])output('  '+t.name+'：'+(t.version?'已安装 '+t.version:'待恢复')+'；声明 '+(t.declared||'待核对'));
 for(const issue of state.problems||[])output(c().yellow('[配置需核对] ')+issue);
 for(const item of state.missing||[])output(c().yellow('[待恢复] ')+item);
 if(state.needsUpdate)output(c().yellow('[可增量升级] ')+'保留项目策略和旧快照；使用选项4，不再按首次安装重建配置。');
 if(state.uncommitted?.length)output(c().yellow('[待提交] ')+state.uncommitted.length+'项接入文件尚未提交；查看现状不受影响，恢复环境／升级前须先审阅提交。');
 output('本次尚未运行扫描。'+(state.lastReport?.forThisDirectory?'上次报告：'+state.lastReport.decision+'，时间 '+(state.lastReport.at||'未记录')+'；不作为本轮通过结果。':'没有本目录可引用的扫描记录，不代表零问题。'));
 if(state.canResume)output(c().yellow('[上次接入验证未完成] ')+(state.lastReport?.forThisDirectory&&state.lastReport.invalidReasons?.length?state.lastReport.invalidReasons.join('；'):state.priorFailure||'已完成阶段保留；选择5继续，或选择2先复检代码。'));
 output('接入结果：'+path.join(state.root,'quality-reports/接入结果.html'));
}

export async function selectProjectReentry({state,ask,output=console.log}){
 renderProjectReentry(state,{output});
 output('  1 只核验接入现状（默认，不安装、不扫描、不改文件）\n  2 重新运行真实质量检查（不重装）\n  3 恢复缺失依赖和本机Hook（不重建策略）\n  4 增量升级到本包固定版本\n'+(state.canResume?'  5 继续上次未完成的首次接入\n':'')+'  q 退出');
 for(;;){const v=(await ask('已接入项目操作 [1]',null,true)).trim();if(v===''||v==='1')return 'inspect';if(quit(v))return 'quit';if(v==='2')return 'check';if(v==='3')return 'restore';if(v==='4')return 'update';if(v==='5'&&state.canResume)return 'resume';output('[请重选] 回车只核验；输入2、3、4'+(state.canResume?'、5':'')+'或q。');}
}

export function canRestoreHookOnly(state){return !state.problems?.length&&!state.needsUpdate&&!state.uncommitted?.length&&state.runtimeMatches===true&&state.tools?.every(t=>t.home)&&state.missing?.length===1&&state.missing[0]==='本机Hook尚未激活';}
export async function restoreLocalHookPath({state,ask,output=console.log}){
 if(!canRestoreHookOnly(state))throw Error('不满足仅恢复Hook的前提；保留当前配置，使用完整环境恢复计划');
 inside(state.root,state.workspace.hooksPath);
 output('[恢复预览] 工具、版本锁和Hook原件已核验；只恢复本机 core.hooksPath → '+state.workspace.hooksPath+'。不安装、不改源码、不扫描。');
 if((await ask('输入1恢复本机Hook，回车取消',null,true)).trim()!=='1')return {status:'canceled',detail:'已取消恢复；本机Hook和项目文件未改动。',qualityPassed:null,scanExecuted:false};
 const current=inspectProjectReentry({root:state.root,targetVersion:state.targetVersion,runtimeFingerprint:state.expectedRuntimeFingerprint});
 if(!canRestoreHookOnly(current)||current.workspace.hooksPath!==state.workspace.hooksPath)throw Error('确认期间项目环境已变化，未覆盖Hook配置');
 const result=spawnSync('git',['-C',state.root,'config','--local','core.hooksPath',state.workspace.hooksPath],{encoding:'utf8',timeout:15000});
 if(result.status!==0||git(state.root,['config','--path','--get','core.hooksPath'])!==state.workspace.hooksPath)throw Error('本机Hook路径写入或回读未通过；请核对Git本地配置');
 const value={kind:'project-environment-restoration',status:'environment-restored',root:state.root,gateVersion:state.targetVersion,restoredAt:new Date().toISOString(),hooksPath:state.workspace.hooksPath,dependencyInstallationExecuted:false,sourceChanged:false,scanExecuted:false,qualityPassed:null,installationValidated:state.priorInstallationValidated===true,detail:'本机Hook路径已恢复；没有重装依赖或改动项目配置。本轮未扫描。',nextAction:'选择2运行真实复检；环境恢复不代表代码质量通过。'};
 const receipt=inside(state.root,'quality-reports/environment-restores/'+randomUUID()+'.json');mkdirSync(path.dirname(receipt),{recursive:true});writeFileSync(receipt,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});return {...value,receipt};
}

// One lease per real Git working tree; separate package copies share this lock.
export function acquireProjectEntry(root,options){
 root=realpathSync(root);
 const dir=git(root,['rev-parse','--absolute-git-dir']);
 if(!dir)throw Error('项目Git目录不可读取');
 const base=path.join(realpathSync(dir),'wl-quality');
 mkdirSync(base,{recursive:true,mode:0o700});
 if(!lstatSync(base).isDirectory())throw Error('本机接入状态目录应为普通目录');
 return acquireExecutionLock(path.join(base,'project-entry.lock'),{kind:'wl-quality-project-entry-lock',root},options);
}

export async function recheckProject({state,map,runProgress,output=console.log}){
 if(!state.canScan)throw Error('接入状态未满足复检前提；先按列出的版本、工具或Hook缺项恢复，不重复安装');
 const api=await import(pathToFileURL(path.join(state.gateHome,'lib/source-state.js'))),schema=await import(pathToFileURL(path.join(state.gateHome,'lib/validate-report.js'))),configApi=await import(pathToFileURL(path.join(state.gateHome,'lib/config.js')));
 const root=state.root,before=api.snapshotSource(root),summary=inside(root,'quality-reports/quality-summary.json'),old=existsSync(summary)?hash(readFileSync(summary)):null;
 output('[复检] 复用已有工具、配置及Hook；本次不安装、不改依赖或业务代码。');
 const r=await runProgress('/bin/sh',[ordinary(root,'scripts/quality/project-env.sh'),ordinary(root,'scripts/quality/project-actions.mjs'),'check'],{cwd:root,env:{...process.env},label:'已接项目真实质量复检',timeoutMs:1800000,interactive:true});
 const after=api.snapshotSource(root);if(before.sha!==after.sha||before.digest!==after.digest)throw Error('复检期间项目源码发生变化，停止判定；保留原始报告，不认定修复或通过');
 let result={status:'recheck-invalid',root,installationValidated:state.priorInstallationValidated===true,localValidated:false,qualityPassed:false,scanExecuted:true,detail:'本次复检未取得完整有效结果；既有安装保留，不重复安装。',reason:'复检未产生本轮有效报告；不要引用历史结果。',nextAction:'查看本轮检查日志，恢复失效检查后重新选择2复检。',exitCode:2};
 if(existsSync(summary)&&hash(readFileSync(summary))!==old){
  const validation=schema.validateReportFile(summary),s=parse(summary),cfg=configApi.loadConfig(root),checks=cfg.policy.checks.filter(v=>v.profiles.includes('standard'));
  const matches=validation.ok&&s.run?.root===root&&s.run?.sourceDigest===before.digest&&s.checks?.length===checks.length&&checks.every(c=>s.checks.some(actual=>actual.checkId===c.id&&actual.tool===c.tool&&(c.required===false||actual.required===true)));
  const invalid=(s.checks||[]).filter(v=>v.status==='invalid');
  if(matches&&s.decision?.status==='passed'&&r.status===0&&!invalid.length)result={...result,status:'recheck-passed',qualityPassed:true,detail:'本轮真实复检通过；没有重复安装或重建配置。',reason:null,nextAction:'按本轮报告继续正式审核和受控Job验收；本地复检不授予构建或部署权限。',exitCode:0};
  else if(matches&&s.decision?.status==='blocked'&&r.status===1&&!invalid.length)result={...result,status:'quality-blocked',detail:'已完成真实复检，代码质量仍有阻断；安装未重复，既有配置保留。',reason:s.decision.reasons?.join('；')||'本轮仍有质量阻断',nextAction:'按本轮报告修复具体问题，再选择2复检；不需要重装。',exitCode:1};
  else result.reason=invalid.length?invalid.slice(0,3).map(v=>v.checkId+'：'+v.reason).join('；'):'报告与本轮完整检查身份不一致，或执行器未正常结束。';
  result.reportEventId=s.run?.eventId;result.reportSha256=hash(readFileSync(summary));
 }
 const record={...result,kind:'project-recheck-execution',runId:randomUUID(),checkedAt:new Date().toISOString(),sourceSha:before.sha,sourceDigest:before.digest,gateVersion:map.gateVersion,dependencyInstallationExecuted:false,sourceChanged:false,businessBuildAuthorized:false};
 const receipt=inside(root,'quality-reports/rechecks/'+record.runId+'.json'),directory=path.dirname(receipt);
 ordinary(root,'scripts/quality/project-actions.mjs');mkdirSync(directory,{recursive:true});const temp=receipt+'.tmp';writeFileSync(temp,JSON.stringify(record,null,2)+'\n',{flag:'wx',mode:0o600});renameSync(temp,receipt);
 return {...result,receipt};
}
