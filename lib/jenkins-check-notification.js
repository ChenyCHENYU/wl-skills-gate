// Trusted post-check presentation. Never called while project scripts execute.
import path from 'node:path';
import {readFileSync,statSync,existsSync,linkSync,rmSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {controlledPath,readControlledJson,lockedJson,writeExclusiveJson} from './control-store.js';
import {inspectJenkinsBinding,assertBoundCheckout,digest,inside} from './jenkins-integration.js';
import {assertNativeProof,assertCheckReceipt,CHECK_RECEIPT_PATH,ENTRY_CONTEXT_PATH,entryPointHash} from './jenkins-entry-contract.js';
import {assertReportEvidenceSize,publicationInput,verifyPublishedQualityReport} from './report-publication.js';
import {jenkinsExecutorId} from './notification-people.js';
import {loadOpsDirectory,mergeOpsDirectory} from './ops-responsibility.js';
import {pipelineCheckNotification} from './pipeline-notification.js';
import {deliverCiNotification} from './jenkins-ops-notification.js';
import {feishuDestination} from './feishu-destination.js';
import {git,safePath} from './source-state.js';
const assert=(ok,message)=>{if(!ok)throw Error(message);};
const findings=report=>(report.findings||[]).filter(f=>f.ruleId!=='GOV/CHECK-INVALID');

// Across different commits this describes observations, never claims a repair or closure.
export function checkObservations(before,after,{ancestorVerified=false}={}){
 if(!before||!ancestorVerified)return null;
 if(before.run.project!==after.run.project||before.run.stage!=='ci'||after.run.stage!=='ci'||before.run.profile!==after.run.profile)return null;
 for(const key of ['policyHash','ruleSetHash','baselineHash','waiversHash'])if(!before.policy?.[key]||before.policy[key]!==after.policy?.[key])return null;
 const prior=findings(before),current=findings(after),ids=new Set(prior.map(f=>f.fingerprint)),next=new Set(current.map(f=>f.fingerprint));
 if([...prior,...current].some(f=>!/^[a-f0-9]{64}$/.test(f.fingerprint||'')))return null;
 const absent=prior.filter(f=>!next.has(f.fingerprint));
 const rechecked=f=>{
  const old=before.checks?.find(c=>c.checkId===f.checkId),check=after.checks?.find(c=>c.checkId===f.checkId);
  return !!old&&!!check&&old.status==='ok'&&check.status==='ok'&&check.toolVersionVerified===true&&check.toolVersion===old.toolVersion&&check.coverage?.complete!==false;
 };
 return {previousBuild:before.buildNumber,previousSha:before.run.commitSha,added:current.filter(f=>!ids.has(f.fingerprint)).length,
  notSeen:absent.filter(rechecked).length,recheckUnavailable:absent.filter(f=>!rechecked(f)).length,remaining:current.length,observationOnly:true,repaired:null,closed:false,
  complete:after.decision.status!=='invalid'&&(after.checks||[]).every(c=>c.status==='ok')};
}

// Freeze the comparison independently of the sender journal. A later or
// slower notification cannot change an already published build's baseline.
export function checkComparison({configDir, job, number, binding, source, raw, report, root, previous, persist=false}) {
 assert(/^[1-9][0-9]*$/.test(String(number))&&Number.isSafeInteger(Number(number)),'比较数据需要固定构建号');
 const identity={schemaVersion:1,kind:'wl-check-presentation-comparison',job,number:String(number),bindingId:binding.id,sha:source.sha,summaryHash:digest(raw)};
 const file=controlledPath(path.join(configDir,'check-report-presentation',digest(`${job}:${binding.id}`),`${number}.json`));
 const read=()=>{
   const stored=readControlledJson(file);
   assert(Object.entries(identity).every(([key,value])=>stored[key]===value)&&Array.isArray(stored.changedFiles),'本轮报告展示快照已变化');
   return stored;
 };
 if(existsSync(file))return read();
 const earlier=Number(previous?.buildNumber)<Number(number)?previous:null;
 let ancestorVerified=false,changedFiles=[];
 try {
   const from=earlier?.run?.commitSha||binding.approvedSource.sha;
   git(['merge-base','--is-ancestor',from,source.sha],root);ancestorVerified=true;
   const findingFiles=new Set(findings(report).map(f=>f.file));
   changedFiles=git(['diff','--no-ext-diff','--name-only',from,source.sha],root).split('\n').filter(file=>findingFiles.has(file));
 } catch { /* Noncomparable histories must not imply a repaired issue. */ }
 const current={...identity,changedFiles,observations:checkObservations(earlier,report,{ancestorVerified})};
 if(!persist)return current; // compatibility for reports published before frozen comparisons
 const temporary=path.join(path.dirname(file),`.${randomUUID()}.tmp`);
 try{
   writeExclusiveJson(temporary,current);
   try{linkSync(temporary,file);}catch(error){if(error.code!=='EEXIST')throw error;}
   return read();
 }finally{rmSync(temporary,{force:true});}
}

export function checkNotice({report,dimensions=[],binding,people,owner,executor,publication,job,number,changedFiles=[],observations,networkAccess}){
 assert(report.run.stage==='ci'&&report.run.project===binding.project&&report.run.trace?.branch===binding.branch,'通知报告不是批准项目/分支的CI结果');
 const current={...report,findings:findings(report)};
 const changed=current.findings.filter(f=>changedFiles.includes(f.file));
 const project={domain:owner.domain,technicalManager:owner.technicalManager,managerSubmissionNotify:owner.managerSubmissionNotify};
 return pipelineCheckNotification({summary:current,dimensions,presentation:{submitterId:executor,reportUrl:publication.reportUrl,
  pipelineLabel:`${job} · #${number}`,approvedBranch:binding.branch,validationBranch:binding.validationBranch,
  requireResolvedFindings:true,networkAccess,logUrl:new URL('console',publication.buildUrl).href,logView:'report-summary',
  changeFindings:changed,observations,executionStates:[{name:'代码检查',status:report.decision.status==='passed'?'passed':'blocked',result:report.decision.status==='invalid'?'部分检查失效，已产生的发现仍须处理':report.decision.status==='passed'?'本轮机器检查完成':'本轮未通过'},
   {name:'正式Review与构建',status:'not-run',result:'未放行；以当前提交的正式Review与准入记录为准'}]}},{projects:{[binding.project]:project},people},{jenkinsBuildCause:true});
}

export async function notifyJenkinsCheck({registryFile,configDir,root=process.cwd(),env=process.env,fetchImpl=fetch,now=Date.now}={}){
 root=controlledPath(path.resolve(root));configDir=controlledPath(path.resolve(configDir));assert(!inside(root,configDir),'通知配置和状态须位于业务工作区外');
 const context=inspectJenkinsBinding({registryFile,root,env}),binding=context.binding;assert(context.mode==='check','只有当前批准CHECK能发送该结果');
 const source=assertBoundCheckout(context,root,env);
 const summaryFile=controlledPath(safePath(root,'quality-reports/quality-summary.json'));
 assertReportEvidenceSize(statSync(summaryFile).size);
 const raw=readFileSync(summaryFile);assertReportEvidenceSize(raw.length);
 const report=JSON.parse(raw);assert(report.run.project===binding.project&&report.run.commitSha===source.sha&&report.run.sourceDigest===source.sourceDigest&&report.run.stage==='ci','通知不得使用其他源码、阶段或旧报告');
 const proof=readControlledJson(safePath(root,ENTRY_CONTEXT_PATH));assertNativeProof(proof,{project:binding.project,scope:binding.scope,jobPath:env.JOB_NAME,nativeEntry:{runtimeHash:context.config.nativeEntry.runtimeHash,entryPointHash:entryPointHash(context.config.nativeEntry)}},{sha:source.sha,runId:env.BUILD_NUMBER});
 assert(proof.bindingHash===context.bindingHash&&proof.registryHash===context.registryHash&&proof.sourceDigest===source.sourceDigest,'通知公共入口证据已漂移');
 assertCheckReceipt(readControlledJson(safePath(root,CHECK_RECEIPT_PATH)),{binding,source,env,report,raw});
 const publication=readControlledJson(safePath(root,'quality-reports/report-publication.json'));
 assert(publication.kind==='quality-report-archive'&&publication.project===binding.project&&publication.stage==='ci'&&publication.eventId===report.run.eventId&&publication.commitSha===source.sha&&publication.buildUrl===env.BUILD_URL&&publication.summarySha256===digest(JSON.stringify(report,null,2)+'\n'),'发布归档不是当前运行原件');
 const verifiedEvidenceReceipt=publication.layout==='overview-v1'?readControlledJson(safePath(root,'quality-reports/report-publication-check.json')):undefined;
 const verified=await verifyPublishedQualityReport({manifestFile:publication.manifestFile,expectedOrigin:context.config.jenkinsOrigin,expectedPublication:publication,verifiedEvidenceReceipt,user:env.WL_JENKINS_REPORT_USER,token:env.WL_JENKINS_REPORT_TOKEN,fetchImpl,now:typeof now==='function'?now():now});
 const opsFile=path.join(configDir,'jenkins-ops.json');const ops=existsSync(opsFile)?readControlledJson(opsFile):{};
 const config=mergeOpsDirectory(ops,loadOpsDirectory(configDir));const owner=config.owners?.[binding.project]||{};
 const executor=jenkinsExecutorId(env);
 const stateDir=path.join(configDir,'check-notification-state');
 const jobKey=digest(`${env.JOB_NAME}:${binding.id}`);
 const previousFile=path.join(stateDir,jobKey+'.json');
 const input=publicationInput({summaryFile:safePath(root,'quality-reports/quality-summary.json'),reviewIndexFile:safePath(root,'quality-reports/review-latest.json')});
 return lockedJson(previousFile,{schemaVersion:1,kind:'wl-ci-notification-state',attempts:{}},async state=>{
  assert(state.kind==='wl-ci-notification-state'&&state.schemaVersion===1&&state.attempts&&typeof state.attempts==='object'&&!Array.isArray(state.attempts),'通知状态无效');
  const key=String(env.BUILD_NUMBER),hash=digest(raw);
  assert(/^[1-9][0-9]*$/.test(key)&&Number.isSafeInteger(Number(key)),'发送记录需要固定构建号');
  const legacy=state.attempts[key];
  if(legacy)assert(legacy.summaryHash===hash,'同一运行报告发生变化，不覆盖已有通知');
  const evidence={project:verified.project,branch:binding.branch,commitSha:verified.commitSha,eventId:verified.eventId,archiveId:verified.archiveId,buildNumber:key,buildUrl:verified.buildUrl,reportUrl:verified.reportUrl,...(verified.evidence?{completeEvidenceUrl:verified.evidence.url}:{})};
  const destinationFingerprint=feishuDestination(env.WL_FEISHU_CI_WEBHOOK)?.fingerprint;
  const destination=destinationFingerprint?{destinationFingerprint}:{};
  const destKey=destinationFingerprint||'unconfigured';
  const unknown={status:'unknown',providerAccepted:false,notificationComplete:false,buildAuthorized:false,evidence,...destination};

  // Older versions evicted all but the 20 newest attempts. Keep the bounded
  // legacy window intact so its missing history never becomes a new send.
  const oldNumbers=Object.keys(state.attempts).map(Number);
  const legacyHistoryMissing=!legacy&&oldNumbers.length>=20&&Number(key)<Math.min(...oldNumbers);
  const legacyReceipt=legacy?.receipt;
  const runFile=path.join(stateDir,jobKey,key+'.json');
  const legacyDestinationUnknown = legacy && !legacyReceipt?.destinationFingerprint &&
    !['not-sent','rejected'].includes(legacyReceipt?.status);
  if ((legacyHistoryMissing && !existsSync(runFile)) || legacyDestinationUnknown) {
   return {...unknown,reused:true,reason:'旧版发送记录缺少历史回执或目的地，请核对原构建的归档及目标群。'};
  }
  if (legacyReceipt?.destinationFingerprint === destKey) {
   const original = legacyReceipt.evidence;
   if (!original || !['buildNumber','buildUrl','eventId','archiveId','commitSha','project','branch'].every(field => original[field] === evidence[field])) {
    return {...unknown,reused:true,reason:'旧版回执缺少与本轮匹配的完整证据，请核对原构建及目标群。'};
   }
   return {...legacyReceipt,status:legacyReceipt.status||'unknown',reused:true};
  }

  const identity={schemaVersion:1,kind:'wl-check-delivery',job:env.JOB_NAME,buildNumber:key,buildUrl:env.BUILD_URL,summaryHash:hash,eventId:report.run.eventId,archiveId:verified.archiveId};
  const outcome=await lockedJson(runFile,{...identity,destinations:{}},async(run,save)=>{
   assert(Object.entries(identity).every(([field,value])=>run[field]===value)&&run.destinations&&typeof run.destinations==='object'&&!Array.isArray(run.destinations),'同一构建的发送记录与当前证据不一致');
   if(Object.hasOwn(run.destinations,destKey)){
    const prior=run.destinations[destKey];
    assert(prior&&typeof prior.status==='string','本轮既有发送回执格式异常，请核对原归档');
    return {...prior,reused:true};
   }
   const {changedFiles,observations}=checkComparison({configDir,job:env.JOB_NAME,number:key,binding,source,raw,report,root,previous:state.last});
   const notice=checkNotice({report,dimensions:input.dimensions,binding,people:config.people||{},owner,executor,publication:verified,job:env.JOB_NAME,number:env.BUILD_NUMBER,changedFiles,observations,networkAccess:config.networkAccess});
   run.destinations[destKey]={...unknown,reason:'本轮发送已占位；核对群消息后人工处理，禁止自动重复发送'};
   save();
   const receipt={...await deliverCiNotification(notice,{presentationFile:path.join(configDir,'notification-presentation.json')},{env,fetchImpl,now}),evidence,...destination};
   run.destinations[destKey]=receipt;
   return {...receipt,observations,reportUrl:verified.reportUrl};
  });
  if(!state.last||Number(state.last.buildNumber)<Number(key))state.last={run:report.run,policy:report.policy,decision:report.decision,checks:report.checks,buildNumber:key,findings:findings(report).map(f=>({fingerprint:f.fingerprint,severity:f.severity,checkId:f.checkId}))};
  return outcome;
 });
}
