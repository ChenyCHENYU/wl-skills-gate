import path from 'node:path';
import {existsSync,lstatSync,readdirSync,readFileSync,realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function files(root){
 const out=[];
 for(const [relative,setup] of [['quality-reports/setup',true],['quality-reports/onboarding/workspaces',false]]){
  const dir=path.join(root,relative);if(!existsSync(dir))continue;
  if(lstatSync(dir).isSymbolicLink()||!lstatSync(dir).isDirectory()||!realpathSync(dir).startsWith(realpathSync(root)+path.sep))throw Error('项目回执目录不是项目内真实目录');
  for(const name of readdirSync(dir)){
   const id=setup?name:name.replace(/\.json$/,'');if(!uuid.test(id)||!setup&&!name.endsWith('.json'))continue;
   const folder=path.join(dir,name);if(lstatSync(folder).isSymbolicLink())throw Error('项目回执不能是符号链接');
   const file=setup?path.join(folder,'result.json'):folder;
   if(existsSync(file)&&lstatSync(file).isFile()&&!lstatSync(file).isSymbolicLink())out.push(file);
  }
 }
 return out;
}
const hash=f=>createHash('sha256').update(readFileSync(f)).digest('hex');
export const snapshotProjectReceipts=root=>{const value=Object.fromEntries(files(root).map(f=>[f,hash(f)])),report=path.join(root,'quality-reports/quality-summary.json');value['@quality-summary']=existsSync(report)?hash(report):null;return value;};
function currentDiagnostics(root,before){
 const file=path.join(root,'quality-reports/quality-summary.json');if(!existsSync(file)||lstatSync(file).isSymbolicLink()||!realpathSync(file).startsWith(realpathSync(root)+path.sep)||hash(file)===before['@quality-summary'])return [];
 const report=JSON.parse(readFileSync(file,'utf8'));return (report.checks||[]).filter(c=>c.status==='invalid').map(c=>({checkId:c.checkId,reason:String(c.reason||'检查未有效完成').slice(0,1600)}));
}
export function inspectProjectResult(root,before,{interactive,exitCode=0}){
 if(!interactive)return {status:'preview',localValidated:false,detail:'本次仅预览；未确认项目安装、Hook或首扫。请在交互终端核对计划后确认。'};
 const current=files(root);if(current.some(f=>Object.hasOwn(before,f)&&before[f]!==hash(f)))throw Error('历史不可变项目回执被改动，不能用于本次验收');const changed=current.filter(f=>!Object.hasOwn(before,f));
 const records=changed.map(file=>({file,value:JSON.parse(readFileSync(file,'utf8'))}));
 for(const {file,value} of records){const expected=path.basename(file)==='result.json'?path.basename(path.dirname(file)):path.basename(file,'.json');if(value.root!==realpathSync(root)||!['project-setup-session','workspace-initialization-execution'].includes(value.kind)||(value.sessionId||value.runId)!==expected)throw Error('本次项目回执身份或目录不匹配');}
 const success=records.filter(({value})=>value.status==='local-validated-awaiting-remote-acceptance'&&value.localValidated===true);
 if(success.length===1&&exitCode===0&&records.every(({value})=>['local-validated-awaiting-remote-acceptance','workspace-approval-required'].includes(value.status)))return {status:'local-validated',localValidated:true,installationValidated:true,qualityPassed:true,receipt:success[0].file,nextAction:'审阅并正常提交接入文件和依赖锁；将真实仓库、分支、Job与责任人交工程维护者登记，再人工启动受控Jenkins检查。',detail:'本机接入与真实Hook首扫通过；远端接线、Review及业务闭环仍待验收。'};
 const session=records.find(({value})=>value.kind==='project-setup-session')||records[0];
 if(session){
  const {file,value}=session;const diagnostics=currentDiagnostics(root,before);const base={localValidated:false,installationValidated:value.installationValidated===true,qualityPassed:false,receipt:file,nextAction:value.nextAction,diagnostics};
  if(value.status==='canceled')return {...base,status:'canceled',detail:'操作人取消；已完成阶段保留，项目接入未全部完成。'};
  if(value.status==='installed-quality-blocked'&&value.installationValidated===true)return {...base,status:'quality-blocked',detail:'Gate与Hook安装验证已完成；真实扫描未通过，修复问题后复检。',reason:value.failure||'质量报告中仍有阻断项，查看本轮质量详情。'};
  const failed=(value.steps||value.stages||[]).filter(s=>s.failure||s.status==='blocked'||s.status==='failed').at(-1);
  return {...base,status:'blocked',detail:diagnostics.length?'工具已执行，'+diagnostics.length+'项检查失效；本轮不判为质量通过。':'本次接入未完成，已保留实际阶段回执。',reason:diagnostics.length?diagnostics.slice(0,3).map(d=>d.checkId+'：'+d.reason).join('；'):value.failure||failed?.failure||failed?.blockers?.map(b=>b.reason||b.id).join('；')||'本次回执未证明Hook与首扫完成；查看原始阶段记录。'};
 }
 return {status:'attention',localValidated:false,installationValidated:false,qualityPassed:false,detail:'本次未取得新的安装验证回执；不以退出码0或历史报告判定成功。',reason:exitCode?'执行器异常退出，未生成本轮原始回执。':undefined};
}
