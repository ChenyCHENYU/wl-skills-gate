import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {readFileSync,readdirSync,rmSync,writeFileSync,cpSync} from 'node:fs';
import {fixture,bind,git,put,commit} from '../test-support/jenkins-fixture.mjs';
import {planJenkinsInstallation,applyJenkinsInstallation} from '../../lib/jenkins-installation.js';
import {runJenkinsAction} from '../../lib/jenkins-runtime.js';
import {spawnSync} from 'node:child_process';
import {archiveQualityReport,publicationInput,verifyPublishedQualityReport} from '../../lib/report-publication.js';
import {checkNotice,checkObservations,notifyJenkinsCheck} from '../../lib/jenkins-check-notification.js';
import {jenkinsReportInput} from '../../lib/jenkins-report-presentation.js';
const people={dev:{name:'执行甲',feishu:{idType:'user_id',id:'dev_id',verified:true}},lead:{name:'经理乙',feishu:{idType:'user_id',id:'lead_id',verified:true}}};
const owner={technicalManager:'lead'};
async function setup(t){
 const f=fixture(t);put(f.root,'src/Order.java','class Order {} // BAD\n');commit(f.root);
 const cfg={prefix:path.join(f.base,'native'),configDir:f.base,jenkinsOrigin:f.seed.jenkinsOrigin,registryFiles:[f.registryFile],centralAgentLabel:'test-node',reviewSignerAgentLabel:'isolated-test-signer'};
 const p=planJenkinsInstallation(cfg);applyJenkinsInstallation({...cfg,planHash:p.planHash,confirm:true});await bind(f);
 put(f.base,'ops-responsibility-directory.json',{schemaVersion:1,kind:'wl-ops-responsibility-directory',people,owners:{'wl-produce':owner},networkAccess:'intranet-vpn'});
 return f;
}
async function scan(f,number='12',publicationOverview=false){
 const env={...process.env,...f.environment('CHECK'),BUILD_NUMBER:number,BUILD_URL:`https://jenkins.example.invalid/job/produce/job/CHECK/${number}/`,WL_GATE_BUILD_USER_ID:'dev',WL_JENKINS_REPORT_USER:'reader',WL_JENKINS_REPORT_TOKEN:'reader-secret',WL_FEISHU_CI_WEBHOOK:'https://open.feishu.cn/open-apis/bot/v2/hook/mock-test-only',WL_FEISHU_CI_SECRET:'ci-secret-test-only'};
 const runner=(exe,args,options)=>args[1]==='ci-prepare'?{status:0}:spawnSync(exe,args,options);
 await runJenkinsAction({action:'check',registryFile:f.registryFile,root:f.root,env,runner});
 const summaryFile=path.join(f.root,'quality-reports/quality-summary.json');
 const input=publicationInput({summaryFile,reviewIndexFile:path.join(f.root,'quality-reports/review-latest.json')});
 const publication=archiveQualityReport({input,outDir:path.join(f.root,'quality-reports/archives'),jenkinsBuildUrl:env.BUILD_URL,publicationOverview});
 put(f.root,'quality-reports/report-publication.json',publication);
 return {env,publication,report:input.summary};
}
test('真实Git/扫描/归档串联：只发当前报告，双@、彩色数字，修复提交复扫仅报告观测，重复运行不重复推送',async t=>{
 const f=await setup(t);let latest=await scan(f),posts=0,gets=0,payload;
 const fetchImpl=async(url,opts)=>{
  if(opts.method==='GET'){gets++;assert.equal(url,latest.publication.reportUrl);return new Response(readFileSync(latest.publication.entryFile),{status:200,headers:{'content-type':'text/html; charset=utf-8'}});}
  posts++;assert.match(url,/^https:\/\/open.feishu.cn\//);payload=JSON.parse(opts.body);return new Response('{"code":0}',{status:200});
 };
 const args=()=>({registryFile:f.registryFile,root:f.root,configDir:f.base,env:latest.env,fetchImpl});
 const first=await notifyJenkinsCheck(args());assert.equal(first.status,'sent');assert.equal(first.notificationComplete,true);assert.deepEqual(first.mentions,['dev_id','lead_id']);assert.equal(posts,1);
 assert.equal(first.evidence.commitSha,latest.report.run.commitSha);assert.equal(first.evidence.buildNumber,'12');
 assert.match(first.destinationFingerprint,/^[a-f0-9]{64}$/);assert.doesNotMatch(JSON.stringify(first),/hook\//);
 assert(JSON.stringify(payload).includes(first.evidence.commitSha.slice(0,12)));
 assert.match(JSON.stringify(payload),/严重 1/);assert.doesNotMatch(JSON.stringify(payload),/reader-secret|ci-secret-test-only|已修复/);
 const reused=await notifyJenkinsCheck(args());assert.equal(reused.reused,true);assert.deepEqual(reused.evidence,first.evidence);assert.equal(posts,1);assert.equal(gets,2);
 rmSync(path.join(f.root,'quality-reports'),{recursive:true});put(f.root,'src/Order.java','class Order {}\n');commit(f.root);latest=await scan(f,'13');
 const second=await notifyJenkinsCheck(args());assert.equal(posts,2);assert.equal(second.observations.notSeen,1);assert.equal(second.observations.repaired,null);assert.equal(second.observations.closed,false);
 assert.match(JSON.stringify(payload),/本轮不再检出 1 项/);assert.doesNotMatch(JSON.stringify(payload),/已修复|整体修复通过/);
 assert.match(JSON.stringify(payload),/dev_id/);assert.match(JSON.stringify(payload),/lead_id/);
 // A mismatched source/manifest cannot produce a new request even if its URL looks real.
 const proofFile=path.join(f.root,'quality-reports/ci-integration/entry-context.json');const proof=JSON.parse(readFileSync(proofFile));put(f.root,'quality-reports/ci-integration/entry-context.json',{...proof,sha:'f'.repeat(40)});
 await assert.rejects(notifyJenkinsCheck(args()),/不匹配/);assert.equal(posts,2);
});
test('同一构建换用其他归档，或扫描回执被替换，均在读取远端前拒绝',async t=>{
 const f=await setup(t),latest=await scan(f);
 const input={summary:structuredClone(latest.report),presentation:{}};
 input.summary.run.eventId='different-archive-event';
 const other=archiveQualityReport({input,outDir:path.join(f.root,'quality-reports/archives'),jenkinsBuildUrl:latest.env.BUILD_URL});
 assert.notEqual(other.archiveId,latest.publication.archiveId);
 const args={registryFile:f.registryFile,root:f.root,configDir:f.base,env:latest.env,fetchImpl:()=>assert.fail('不应发起请求')};
 put(f.root,'quality-reports/report-publication.json',{...latest.publication,manifestFile:other.manifestFile});
 await assert.rejects(notifyJenkinsCheck(args),/归档清单与本轮发布回执不一致/);
 put(f.root,'quality-reports/report-publication.json',latest.publication);
 const rel='quality-reports/ci-integration/check-receipt.json';
 const check=JSON.parse(readFileSync(path.join(f.root,rel),'utf8'));
 put(f.root,rel,{...check,buildNumber:'11'});
 await assert.rejects(notifyJenkinsCheck(args),/检查回执与本轮构建/);
});
test('新版通知复用同轮完整证据验收，只重读概览再推送',async t=>{
 const f=await setup(t),latest=await scan(f,'14',true),publication=latest.publication;
 const cssUrl=new URL('report.css',publication.reportUrl).href;
 const paths=[];
 const fetchImpl=async(url,opts)=>{
  paths.push(opts.method==='POST'?'notification':url);
  if(opts.method==='POST')return new Response('{"code":0}');
  if(url===publication.reportUrl)return new Response(readFileSync(publication.entryFile),{headers:{'content-type':'text/html'}});
  if(url===cssUrl)return new Response(readFileSync(path.join(publication.archiveDir,'report.css')),{headers:{'content-type':'text/css'}});
  assert.equal(url,publication.evidenceUrl);
  return new Response(readFileSync(path.join(publication.archiveDir,'quality-summary.json')),{headers:{'content-type':'application/json'}});
 };
 const verified=await verifyPublishedQualityReport({manifestFile:publication.manifestFile,expectedOrigin:f.seed.jenkinsOrigin,fetchImpl});
 assert.deepEqual(paths,[publication.reportUrl,cssUrl,publication.evidenceUrl]);paths.length=0;
 const args={registryFile:f.registryFile,root:f.root,configDir:f.base,env:latest.env,fetchImpl};
 await assert.rejects(notifyJenkinsCheck(args),/ENOENT|不存在/);assert.deepEqual(paths,[]);
 put(f.root,'quality-reports/report-publication-check.json',verified);
 const result=await notifyJenkinsCheck(args);assert.equal(result.status,'sent');assert.equal(result.evidence.completeEvidenceUrl,publication.evidenceUrl);
 assert.deepEqual(paths,[publication.reportUrl,cssUrl,'notification']);
});
test('发送超时不自动重复发；失效/缩小检查范围不能冒充已修复，缺执行人仍必须提醒经理并明确通知未完成',async t=>{
 const f=await setup(t),latest=await scan(f);let posts=0;
 const fetchImpl=async(url,opts)=>{if(opts.method==='GET')return new Response(readFileSync(latest.publication.entryFile),{headers:{'content-type':'text/html'}});posts++;throw new Error('provider timeout');};
 const args={registryFile:f.registryFile,root:f.root,configDir:f.base,env:latest.env,fetchImpl};assert.equal((await notifyJenkinsCheck(args)).status,'unknown');assert.equal((await notifyJenkinsCheck(args)).status,'unknown');assert.equal(posts,1);
 const before={...latest.report,buildNumber:'12'},after=structuredClone(latest.report);after.findings=[];after.decision.status='invalid';after.checks[0].status='invalid';
 const changes=checkObservations(before,after,{ancestorVerified:true});assert.equal(changes.notSeen,0);assert.equal(changes.recheckUnavailable,1);assert.equal(changes.repaired,null);
 assert.equal(checkObservations(before,after,{ancestorVerified:false}),null);
 const broken=checkNotice({report:latest.report,binding:{project:'wl-produce',branch:'test',validationBranch:true},people,owner,publication:latest.publication,job:'produce/CHECK',number:'12'});
 assert.equal(broken.notificationComplete,false);assert.deepEqual(broken.mentions,['lead_id']);assert.match(JSON.stringify(broken.payload),/执行人.*未登记/);
});
test('报告从工作区外读取可信人员与当前入口证明，不把Git作者当执行人，拒绝错误源码',async t=>{
 const f=await setup(t),latest=await scan(f);
 const args={summaryFile:path.join(f.root,'quality-reports/quality-summary.json'),reviewIndexFile:path.join(f.root,'quality-reports/review-latest.json'),registryFile:f.registryFile,root:f.root,configDir:f.base,env:latest.env};
 const input=jenkinsReportInput(args);
 assert.equal(input.presentation.submitterName,'执行甲');assert.equal(input.presentation.technicalManagerName,'经理乙');assert.equal(input.presentation.pipelineLabel,'produce/CHECK · #12');assert.equal(input.presentation.observations,null);
 const noActor={...latest.env,WL_GATE_BUILD_TRIGGER:'manual',WL_GATE_BUILD_USER_ID:'not-mapped',BUILD_USER_ID:'dev',gitlabUserUsername:'dev'};
 const unidentified=jenkinsReportInput({...args,env:noActor}).presentation;
 assert.equal(unidentified.submitterName,'飞书身份待登记');
 assert.equal(unidentified.submitterId,'not-mapped');
 let sentCard;
 const sent=await notifyJenkinsCheck({...args,env:noActor,fetchImpl:async(url,opts)=>{
  if(opts.method==='GET')return new Response(readFileSync(latest.publication.entryFile),{headers:{'content-type':'text/html'}});
  sentCard=JSON.parse(opts.body);return new Response('{"code":0}');
 }});
 assert.deepEqual(sent.mentionRoles,{executor:'missing',technicalManager:'mapped'});
 assert.deepEqual(sent.mentions,['lead_id']);assert.equal(sent.notificationComplete,false);
 assert.match(JSON.stringify(sentCard),/not-mapped/);assert.doesNotMatch(JSON.stringify(sentCard),/dev_id|执行甲/);
 assert.equal(jenkinsReportInput({...args,env:{...noActor,WL_GATE_BUILD_TRIGGER:'timer'}}).presentation.submitterId,undefined);
 assert.throws(()=>jenkinsReportInput({...args,configDir:f.root}),/工作区外/);
 const changed=structuredClone(latest.report);changed.run.commitSha='f'.repeat(40);put(f.root,'quality-reports/quality-summary.json',changed);
 assert.throws(()=>jenkinsReportInput(args),/报告不是本轮|九维草稿不是本轮/);
});
test('网页和飞书共用同轮冻结比较基线，较慢的旧构建不会使基线倒退',async t=>{
 const f=await setup(t);let current=await scan(f,'12');
 const fetchImpl=async(url,opts)=>opts.method==='GET'
   ?new Response(readFileSync(current.publication.entryFile),{headers:{'content-type':'text/html'}})
   :new Response('{"code":0}');
 const context=()=>({registryFile:f.registryFile,root:f.root,configDir:f.base,env:current.env,fetchImpl});
 assert.equal((await notifyJenkinsCheck(context())).status,'sent');
 rmSync(path.join(f.root,'quality-reports'),{recursive:true});put(f.root,'src/Order.java','class Order {}\n');commit(f.root);current=await scan(f,'14');
 const args={...context(),summaryFile:path.join(f.root,'quality-reports/quality-summary.json'),reviewIndexFile:path.join(f.root,'quality-reports/review-latest.json')};
 const input=jenkinsReportInput(args);
 assert.equal(input.presentation.observations.previousBuild,'12');
 current.publication=archiveQualityReport({input,outDir:path.join(f.root,'quality-reports/archives'),jenkinsBuildUrl:current.env.BUILD_URL});
 put(f.root,'quality-reports/report-publication.json',current.publication);
 const stateDir=path.join(f.base,'check-notification-state'), stateFile=path.join(stateDir,readdirSync(stateDir).find(name=>name.endsWith('.json')));
 const state=JSON.parse(readFileSync(stateFile));state.last.buildNumber='15';writeFileSync(stateFile,JSON.stringify(state));
 assert.equal(jenkinsReportInput(args).presentation.observations.previousBuild,'12');
 const result=await notifyJenkinsCheck(context());
 assert.deepEqual(result.observations,input.presentation.observations);
 assert.equal(JSON.parse(readFileSync(stateFile)).last.buildNumber,'15');
});

test('超过二十轮的发送、未知、不同目标和首次延迟到达分别处理',async t=>{
 const f=await setup(t),first=await scan(f,'12');
 const output=path.join(f.root,'quality-reports'),saved=path.join(f.base,'preserved-12');
 cpSync(output,saved,{recursive:true});
 let current=first,posts=0;
 const deliver=(hook='mock-test-only')=>notifyJenkinsCheck({registryFile:f.registryFile,root:f.root,configDir:f.base,
  env:{...current.env,WL_FEISHU_CI_WEBHOOK:'https://open.feishu.cn/open-apis/bot/v2/hook/'+hook},
  fetchImpl:async(url,opts)=>{
   if(opts.method==='GET')return new Response(readFileSync(current.publication.entryFile),{headers:{'content-type':'text/html'}});
   posts++;
   if(hook==='timeout')throw Error('mock response lost');
   return new Response('{"code":0}');
  }});
 assert.equal((await deliver()).status,'sent');assert.equal((await deliver('timeout')).status,'unknown');
 for(let i=13;i<=32;i++){
  rmSync(output,{recursive:true});current=await scan(f,String(i));assert.equal((await deliver()).status,'sent');
 }
 rmSync(output,{recursive:true});cpSync(saved,output,{recursive:true});current=first;
 const prior=await deliver();assert.equal(prior.status,'sent');assert.equal(prior.reused,true);
 const unknown=await deliver('timeout');assert.equal(unknown.status,'unknown');assert.equal(unknown.reused,true);
 assert.equal(posts,22);
 assert.equal((await deliver('different-destination')).status,'sent');assert.equal(posts,23);
 rmSync(output,{recursive:true});current=await scan(f,'8');assert.equal((await deliver()).status,'sent');assert.equal(posts,24);
});

test('旧版台账缺失的历史不盲发，已知目的地的回执可复用',async t=>{
 const f=await setup(t),current=await scan(f,'12');
 let posts=0;
 const args={registryFile:f.registryFile,root:f.root,configDir:f.base,env:current.env,
  fetchImpl:async(url,opts)=>{
   if(opts.method==='GET')return new Response(readFileSync(current.publication.entryFile),{headers:{'content-type':'text/html'}});
   posts++;return new Response('{"code":0}');
  }};
 const sent=await notifyJenkinsCheck(args);
 const dir=path.join(f.base,'check-notification-state');
 const name=readdirSync(dir).find(n=>n.endsWith('.json'));
 const ledger=path.join(dir,name),runFile=path.join(dir,name.slice(0,-5),'12.json');
 const state=JSON.parse(readFileSync(ledger)),{summaryHash}=JSON.parse(readFileSync(runFile));
 rmSync(runFile);
 state.attempts={12:{summaryHash,receipt:sent}};
 writeFileSync(ledger,JSON.stringify(state));assert.equal((await notifyJenkinsCheck(args)).reused,true);
 delete state.attempts[12].receipt.destinationFingerprint;
 writeFileSync(ledger,JSON.stringify(state));const ambiguous=await notifyJenkinsCheck(args);
 assert.equal(ambiguous.status,'unknown');assert.equal(ambiguous.providerAccepted,false);
 state.attempts=Object.fromEntries(Array.from({length:20},(_,i)=>[String(13+i),{summaryHash,receipt:sent}]));
 writeFileSync(ledger,JSON.stringify(state));assert.equal((await notifyJenkinsCheck(args)).status,'unknown');assert.equal(posts,1);
});
