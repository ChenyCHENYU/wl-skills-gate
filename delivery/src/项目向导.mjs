import path from 'node:path';
import {existsSync,lstatSync,readFileSync,realpathSync,mkdirSync,mkdtempSync,writeFileSync,renameSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
import {consoleStyle,plainText} from './控制台.mjs';
import {createTaskProgress} from './任务进度.mjs';

export function projectOptions(args){
 const out={},seen=new Set();
 for(let i=0;i<args.length;i++){
  const key=args[i];if(seen.has(key))throw Error('重复参数：'+key);seen.add(key);
  if(['--preview','--simulate','--install','--preflight','--text','--json'].includes(key))out[key.slice(2)]=true;
  else if(['--root','--kind'].includes(key)){const value=args[++i];if(!value||value.startsWith('--'))throw Error(key+'缺少值');out[key.slice(2)]=value;}
  else throw Error('未知参数：'+key+'；使用 --help 查看支持的参数。');
 }
 const modes=['preview','simulate','install','preflight'].filter(k=>out[k]);if(modes.length>1)throw Error('模拟、预览、项目操作和环境预检只能选一种');
 if(out.text&&out.json)throw Error('--text与--json不能同时使用');
 if(out.kind&&!['frontend','backend'].includes(out.kind))throw Error('--kind请选择frontend或backend');
 if(out.simulate&&out.root)throw Error('模拟使用随包独立演练项目；不要传真实项目路径');
 if(out.install&&out.json)throw Error('实际安装需交互确认，不支持--json');
 if(out.preflight&&(out.json||out.text))throw Error('--preflight 直接输出本机检查结果，无需 --text 或 --json。');
 return {...out,mode:modes[0]};
}
const parse=f=>JSON.parse(readFileSync(f,'utf8').replace(/^\uFEFF/,''));
export function projectLocations(kind){
 if(kind==='unknown')return [...projectLocations('frontend'),...projectLocations('backend').filter(([label])=>['Gate工具','Java配套','工具声明','Maven接线'].includes(label)).map(([label,relative,description])=>['Java '+label,relative,description])];
 return [
  ['接入结果','quality-reports/接入结果.html','本入口实际执行或模拟后生成；浏览器直接打开'],
  ['阶段回执','quality-reports/setup/','每轮计划、原始结果JSON与阶段反馈HTML'],
  ['质量详情','quality-reports/quality-report.html','真实首扫产生；未生成时不能视为检查通过'],
  ['重点数据','quality-reports/quality-summary.json','真实扫描摘要，是否有效以本轮证据为准'],
  ['项目配置','quality/workspace.json','项目类型、工具目录、检查配置入口'],
  ['Gate工具',`${kind==='backend'?'quality-tools/':''}node_modules/@agile-team/wl-skills-gate/`,'固定版本工具依赖'],
  ...(kind==='backend'?[
   ['Java配套','quality-tools/node_modules/@agile-team/wl-skills-bd/','Java规范工具'],
   ['工具声明','quality-tools/package.json','Java项目的Node工具声明与锁文件同目录'],
   ['Maven接线','pom.xml','只按预览确认的质量profile接线；业务构建仍用Maven']
  ]:[['前端配套','node_modules/@agile-team/','Kit与UI；按项目已批准版本安装']])
 ];
}
export function projectPreview({projectRoot,kind,map,manifest}){
 const issues=[];let root=projectRoot,detected=kind||'unknown',name='尚未选择项目',gitRoot,gitRef=null;
 if(root){
  if(!path.isAbsolute(root)||!existsSync(root)||!lstatSync(root).isDirectory())throw Error('项目目录须为当前环境中存在的Git根绝对路径');
  root=realpathSync(root);const git=spawnSync('git',['-C',root,'rev-parse','--show-toplevel'],{encoding:'utf8',timeout:15000});
  if(git.error||git.status!==0||realpathSync(git.stdout.trim())!==root)issues.push('所选目录不是项目Git根；实际安装前须修正');else{
   gitRoot=root;
   const gitValue=args=>spawnSync('git',['-C',root,...args],{encoding:'utf8',timeout:10000,maxBuffer:65536});
   const branch=gitValue(['symbolic-ref','--quiet','--short','HEAD']);
   if(branch.status===0)gitRef=branch.stdout.trim();
   else{const sha=gitValue(['rev-parse','--short','HEAD']);if(sha.status===0)gitRef='分离 HEAD · '+sha.stdout.trim();}
  }
  const workspace=path.join(root,'quality/workspace.json'),pkg=path.join(root,'package.json');
  if(existsSync(workspace)){const w=parse(workspace);detected=w.projectKind;name=w.projectName||path.basename(root);}
  else if(existsSync(path.join(root,'pom.xml'))){detected='backend';name=path.basename(root);}
  else if(existsSync(pkg)){const p=parse(pkg);name=p.name||path.basename(root);const d={...p.dependencies,...p.devDependencies};if(d['@dcloudio/uni-app']||/uni-app|mini-program/.test(p.name||''))issues.push('移动端不适用本PC前端接入包');else if(d.vue)detected='frontend';else issues.push('未识别为PC Vue或Java/Maven项目');}
  else issues.push('缺少项目根package.json或pom.xml');
  if(kind&&detected!==kind)issues.push('指定类型与实际项目不符，不据此执行安装');
 }
 if(!['frontend','backend'].includes(detected))detected='unknown';
 const tasks=[
  ['检查环境','先核对 Git 根、Node、npm 与目录权限。按项目准备固定包管理器；Java 还需 Python、JDK 和 Maven。'],
  ['核对安装源与配套','显示npm源，允许输入内网HTTPS源；核验固定配套包摘要。'],
  ['准备固定Gate',`复用摘要一致的Gate ${map.gateVersion}；首次需从批准源安装锁定依赖。`],
  ['准备Java分析器',detected==='frontend'?'前端自动跳过。':'Java核验固定缓存或同一交付批次的离线附件。'],
  ['预览差异并分阶段安装','逐阶段列出文件、依赖、Hook和Maven差异；每阶段确认后应用，取消即停。'],
  ['真实Hook与首扫验证','验证Hook并真实首扫；提取本轮失败原因，在项目中生成接入结果页。']
 ].map(([label,detail],i)=>({number:i+1,label,detail,status:'not-executed'}));
 const packages=manifest.packages.filter(p=>detected==='unknown'||p.role==='gate'||p.appliesTo?.includes(detected)).map(p=>({name:p.name,version:p.version}));
 const notes=detected==='backend'&&root&&!existsSync(path.join(root,'wl-produce-pl/wl-produce-pl-service/pom.xml'))?['此Java项目不是内置生产PL模块；实际安装将要求负责人批准的模块与必测配套目录（含backend/与automation/），不会猜测范围或直接套用PL。']:[];
 return {schemaVersion:1,status:issues.length?'blocked':'preview',action:'project',entry:map.actions.project,executed:false,networkUsed:false,projectModified:false,packageVersion:map.gateVersion,root:root||null,gitRoot:gitRoot||null,gitRef,projectName:name,projectKind:detected,issues,notes,tasks,packages,locations:projectLocations(detected),scope:'接入步骤与目录预览；精确文件差异以实际接入的计划为准',nextAction:issues.length?'先处理上方项目问题，再重新预览。':'准备好后从同一入口选择 3 打开项目操作。'};
}
export function renderProjectPreview(p,{output=console.log}={}){
 const c=consoleStyle({isTTY:process.stdout.isTTY===true});
 output('\n'+c.bold('安装预览 · 0/'+p.tasks.length+' 步已执行'));
 output('项目：'+p.projectName+' | 类型：'+({frontend:'PC前端',backend:'Java / Maven',unknown:'待识别'}[p.projectKind]));
 if(p.root)output('目录：'+p.root+'\n当前 Git 引用：'+(p.gitRef||'待确认'));
 output(c.cyan('固定版本：')+p.packages.map(p=>p.name+'@'+p.version).join('、'));
 for(const t of p.tasks)output(`\n[${t.number}/${p.tasks.length}] ${c.bold(t.label)}\n  ${t.detail}`);
 output('\n'+c.bold('安装后在项目中查看'));
 for(const [label,relative,description] of p.locations)output(`  ${label}：${relative}\n    ${description}`);
 for(const issue of p.issues)output(c.yellow('[需处理] ')+issue);
 for(const note of p.notes||[])output(c.cyan('[范围确认] ')+note);
 output('\n'+c.dim(p.scope));output((p.issues.length?c.yellow('[预览有缺项] '):c.green('[预览结束] '))+p.nextAction);
}
const escape=v=>plainText(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function safeOutput(root,relative){
 root=realpathSync(root);let current=root;for(const part of relative.split('/')){current=path.join(current,part);try{if(lstatSync(current).isSymbolicLink())throw Error('报告路径含符号链接，停止写入：'+current);}catch(e){if(e.code!=='ENOENT')throw e;}}
 mkdirSync(path.dirname(current),{recursive:true});return current;
}
export function checkedSummaryArchive(root,result){
 const id=result.reportEventId,digest=result.reportSha256;
 if(!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id||'')||!/^[a-f0-9]{64}$/.test(digest||''))return null;
 const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
 const readLocal=relative=>{
  let current=realpathSync(root);
  for(const part of relative.split('/')){current=path.join(current,part);if(lstatSync(current).isSymbolicLink())throw Error('报告路径含符号链接');}
  if(!lstatSync(current).isFile())throw Error('报告文件不可读');
  return readFileSync(current);
 };
 try{
  const bytes=readLocal('quality-reports/quality-summary.json'),summary=JSON.parse(bytes);
  if(sha(bytes)!==digest||summary.run?.eventId!==id||summary.run?.root!==realpathSync(root))return null;
  const rel=`quality-reports/runs/${id}/${sha(JSON.stringify(summary))}/quality-summary.json`;
  if(sha(readLocal(rel))!==digest)return null;
  return {relative:rel,eventId:id,sha:summary.run.commitSha};
 }catch{return null;}
}
export function writeProjectFeedback({root,result,kind,version,simulation=false,scenarios=[]}){
 const target=safeOutput(root,'quality-reports/接入结果.html');
 const title=simulation?'模拟演练完成':({ 'local-validated':'本机接入与首扫通过','quality-blocked':'工具已安装，代码检查未通过','recheck-passed':'本轮代码复检通过','recheck-invalid':'本轮检查未有效完成','environment-restored':'本机环境已恢复，待质量复检',canceled:'已取消，接入未完成',blocked:'接入中断，需处理',attention:'接入尚未完成' }[result.status]||'接入尚未完成');
 const locations=projectLocations(kind),links=locations.map(([label,relative,description])=>{
  const own=relative==='quality-reports/接入结果.html',exists=own||existsSync(path.join(root,relative));let link=escape(relative);
  if(!own&&exists&&realpathSync(path.join(root,relative)).startsWith(realpathSync(root)+path.sep))link=`<a href="${escape(path.relative(path.dirname(target),path.join(root,relative)).split(path.sep).map(encodeURIComponent).join('/'))}">${link}</a>`;
  const qualityArtifact=['质量详情','重点数据'].includes(label);
  const status=own?'本页':!exists?'尚未生成':qualityArtifact?'最近一份扫描结果，按回执确认轮次':'已存在';
  return `<tr><th>${escape(label)}</th><td>${link}<small>${escape(description)}</small></td><td>${status}</td></tr>`;
 }).join('');
 const receipt=result.receipt&&path.relative(root,result.receipt);const receiptLink=receipt&&!receipt.startsWith('..')&&existsSync(result.receipt)?`<p>本轮原始回执：<a href="${escape(path.relative(path.dirname(target),result.receipt).split(path.sep).map(encodeURIComponent).join('/'))}">${escape(receipt)}</a></p>`:'';
 const exact=!simulation&&checkedSummaryArchive(root,result);
 const evidence=exact?`<p>扫描事件 ${escape(exact.eventId)} · 提交 ${escape(exact.sha||'未登记')} · <a href="${escape(path.relative(path.dirname(target),path.join(root,exact.relative)).split(path.sep).map(encodeURIComponent).join('/'))}">本轮固定扫描摘要</a></p>`:'';
 const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · Gate接入</title><style>body{margin:0;background:#f3f6fb;color:#1e324e;font:15px/1.7 system-ui,sans-serif}header{background:#172a43;color:white;padding:18px 6%}main{max-width:1100px;margin:28px auto;padding:0 20px}section{background:white;border:1px solid #d9e3ef;border-radius:10px;padding:24px;margin-bottom:18px}h1{font-size:28px;margin:8px 0}h2{font-size:19px}small{display:block;color:#617591}a{color:#205dd3;overflow-wrap:anywhere}.badge{color:#88570a;background:#fff4d9;padding:8px 14px;display:inline-block;border-radius:6px}table{border-collapse:collapse;width:100%}td,th{padding:12px;text-align:left;border-bottom:1px solid #e3eaf3;vertical-align:top}th{white-space:nowrap}.notice{border-left:4px solid #2d65e8;padding:12px;background:#f0f5ff}p,li,td{overflow-wrap:anywhere}@media(max-width:650px){td,th{padding:8px;font-size:13px}section{padding:16px}}</style><header>WL · Gate工程包 · 技术经理接入反馈</header><main><section><div class="badge">${simulation?'模拟数据 · 不代表实际安装或质量通过':'本轮实际执行结果'}</div><h1>${escape(title)}</h1><p>${escape(path.basename(root))} · ${kind==='backend'?'Java / Maven':'PC前端'} · Gate ${escape(version)}</p><small>${escape(root)}<br>${escape(new Date().toISOString())}</small></section><section><h2>当前结果与下一步</h2><p>${escape(result.detail)}</p>${result.reason?`<div class="notice">本轮原因：${escape(result.reason)}</div>`:''}${receiptLink}${evidence}<p>${escape(result.nextAction||'处理本轮原因后，重新运行同一入口；已完成阶段保留并重新预览差异。')}</p><small>本地接入、九维检查、远端Review和业务构建分别验收；本页不授予构建或部署权限。</small></section>${scenarios.length?`<section><h2>模拟链路 · 3种结果</h2>${scenarios.map(s=>`<h3>${escape(s.title)}</h3><p>${escape(s.detail)}</p>`).join('')}</section>`:''}<section><h2>在项目中查看</h2><table><thead><tr><th>内容</th><th>项目内位置</th><th>状态</th></tr></thead><tbody>${links}</tbody></table>${kind==='backend'?'<p class="notice">Java质量工具放在项目根 quality-tools/，报告放在项目根 quality-reports/；使用IDE文件视图即可看到。工具不进入业务JAR。JDK/Maven路径与固定分析器缓存登记在本机环境，不提交到源码。</p>':''}</section></main></html>`;
 const tmp=target+'.'+randomUUID()+'.tmp';writeFileSync(tmp,html,{flag:'wx',mode:0o600});renameSync(tmp,target);return target;
}
export function simulateProject({bundleRoot,map,kind,output=console.log}){
 const base=safeOutput(bundleRoot,'演练项目/.keep');const directory=mkdtempSync(path.join(path.dirname(base),'演练-'));const projects=[];
 output('\n模拟演练：使用独立示例，不连接网络、不安装Gate、不修改真实项目。');
 for(const k of kind?[kind]:['frontend','backend']){
  const root=path.join(directory,k==='backend'?'java示例':'前端示例');mkdirSync(root);
  writeFileSync(path.join(root,k==='backend'?'pom.xml':'package.json'),k==='backend'?'<project><modelVersion>4.0.0</modelVersion><groupId>demo</groupId><artifactId>gate-demo</artifactId><version>1.0.0</version></project>\n':JSON.stringify({name:'gate-onboarding-demo',private:true,dependencies:{vue:'3'}},null,2)+'\n');
  const tasks=createTaskProgress({title:(k==='backend'?'Java':'前端')+'接入演练（模拟）',tasks:[['read','识别示例项目'],['preview','展示安装步骤'],['missing','演示未安装Gate'],['issue','演示检查发现问题'],['fixed','演示修复后重新检查'],['report','生成演练查看页']],output});
  tasks.start('read');tasks.complete('read',root);tasks.start('preview');renderProjectPreview(projectPreview({kind:k,map,manifest:{packages:[]}}),{output});tasks.complete('preview','只展示步骤，未安装');
  const scenarios=[{title:'1. 未接入Gate → 接入缺项',detail:'应提示补齐工具和配置；未扫描，不能显示零风险或质量通过。'},{title:'2. 已接入但检出问题 → 质量阻断',detail:'应展示具体规则、文件和责任人；只修复确认的问题后重新检查。'},{title:'3. 修复后重新检查 → 以新结果为准',detail:'重新产生当前代码的检查证据；只有真实检查通过才进入后续Review。此处仅演示，不执行扫描。'}];
  for(const [id,i] of [['missing',0],['issue',1],['fixed',2]]){tasks.start(id);tasks.complete(id,scenarios[i].detail);}
  tasks.start('report');const result={status:'simulation',localValidated:false,installationValidated:false,qualityPassed:false,detail:'演练已跑完：未接入 → 发现问题 → 修复复检。全部为示例，未执行真实安装和扫描。',nextAction:'确认流程后回到编号入口，选择2预览真实项目，选择3实际安装。'};
  const report=writeProjectFeedback({root,result,kind:k,version:map.gateVersion,simulation:true,scenarios});writeFileSync(path.join(root,'演练记录.json'),JSON.stringify({...result,kind:'project-onboarding-simulation',simulation:true,networkUsed:false,report,scenarios},null,2)+'\n');
  tasks.complete('report',report);tasks.finish('completed','模拟流程已执行完毕；真实安装与质量检查均未执行。');output('浏览器打开：'+report);projects.push({root,kind:k,report});
 }
 return {status:'simulation-completed',simulation:true,executed:false,networkUsed:false,projectModified:false,projects};
}
