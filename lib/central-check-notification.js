import {pipelineCheckNotification} from './pipeline-notification.js';
import {findingPreview} from './notification-style.js';
import {sha256,stableStringify} from './util.js';
import {pipelineDiagnostics,findingDimensions} from './notification-diagnostics.js';

export const scopeNotification=(config,project,scope)=>config.projects[project].scopes[scope].notification;
export const scopeChannel=(config,project,scope)=>scopeNotification(config,project,scope)?.channel || config.projects[project].channel;
const branch=ref=>ref?.replace(/^(?:refs\/remotes\/origin\/|refs\/heads\/|origin\/)/,'');
const short=(value,max=500)=>typeof value==='string'?[...value].slice(0,max).join(''):value;

// Immutable, bounded view of an already validated full source report. The full
// nine-dimensional report stays archived; one outbox row per run, not per risk.
export function checkSnapshot(report,event,notification){
  // An invalid check cannot erase already reported defects and make the risk
  // count appear to improve. Keep the source findings and add the failure fact.
  const findings=(report.findings || []).filter(f=>f.ruleId!=='GOV/CHECK-INVALID');
  const diagnostics=pipelineDiagnostics(report);
  const totals=Object.fromEntries(['blocker','error','warning','info'].map(level=>[level,findings.filter(f=>f.severity===level).length]));
  const preview=findingPreview(findings).visible.map(f=>Object.fromEntries(['severity','ruleId','file','line','endLine','message','suggestion','dimension'].filter(k=>f[k]!==undefined).map(k=>[k,short(f[k])])));
  const actualBranch=branch(event.ref);
  if(actualBranch!==notification.branch)throw Error('质量事件实际分支与通知批准分支不一致');
  const commit=report.run.trace?.commits?.[0];
  const executionStates=[{name:'完整代码检查',status:report.decision.status==='passed'?'passed':'blocked',result:report.decision.status==='passed'?'机器结果已记录':report.decision.status==='invalid'?'检查失效，具体原因见下方':'未通过，具体问题见下方'}];
  if (event.jenkinsResult === 'UNSTABLE' || event.jenkinsResult === 'FAILURE') {
    executionStates.push({name:'Jenkins 运行',status:'blocked',result:event.jenkinsResult === 'UNSTABLE' ? '结果不稳定' : '运行失败'});
  }
  if (event.reportPublication === 'unavailable') executionStates.push({name:'在线详情',status:'pending',result:'本轮完整报告未能验证，请从本轮构建核对归档'});
  if (event.notification) {
    const {providerAccepted,mentionMappingComplete,status}=event.notification;
    const result=providerAccepted ? mentionMappingComplete ? '飞书已接收，责任人映射完整' : '飞书已接收，责任人 @ 尚未齐备' : ({rejected:'飞书未接收','not-sent':'尚未送出',unknown:'送达未确认',unverified:'本轮回执未验证'})[status] || '送达未确认';
    executionStates.push({name:'流水线通知',status:providerAccepted&&mentionMappingComplete?'passed':'pending',result});
  }
  executionStates.push({name:'正式Review / 业务构建',status:'pending',result:'以独立正式记录为准'});
  const delivery=event.notification, nativeDelivery=/^[a-f0-9]{64}$/.test(delivery?.destinationFingerprint||"") && (delivery.status==="unknown" || delivery.status==="sent" && delivery.providerAccepted===true);
  const jenkinsBuild = event.source?.system === 'jenkins' && notification.surface === 'ci-summary';
  const submitterId = jenkinsBuild ? event.jenkinsTrigger?.employeeId || undefined : event.authorId;
  const triggerAccount = jenkinsBuild ? event.jenkinsTrigger?.account : undefined;
  return {schemaVersion:1,kind:'quality-check-notification',eventId:event.eventId,project:event.project,scope:event.scope,sha:event.sha,authorId:event.authorId,reportHash:event.reportHash,
    ...(nativeDelivery?{nativeDelivery:{destinationFingerprint:delivery.destinationFingerprint,status:delivery.status,mentionMappingComplete:delivery.mentionMappingComplete===true}}:{}),
    reportUrl:event.reportUrl,pipelineUrl:event.pipelineUrl,totals,
    summary:{run:{project:event.project,commitSha:event.sha,stage:'ci',eventId:event.reportEventId || event.eventId,startedAt:report.run.startedAt,...(report.run.finishedAt?{finishedAt:report.run.finishedAt}:{}),
      trace:{branch:actualBranch,...(commit?{commits:[{subject:short(commit.subject,250)}]}:{})}},decision:{status:report.decision.status},findings:preview},
    presentation:{...(submitterId?{submitterId}:{}),...(jenkinsBuild?{jenkinsBuildCause:true}:{}),
      ...(triggerAccount&&!submitterId?{submitterName:triggerAccount+'（飞书身份待登记）'}:{}),reportUrl:event.reportUrl,pipelineLabel:`${event.jobId} · 运行 ${event.pipelineId}`,surface:notification.surface,approvedBranch:notification.branch,validationBranch:notification.validationBranch===true,requireResolvedFindings:notification.requireResolvedFindings===true,
      ...(event.reportPublication==='unavailable'?{reportUnavailable:true}:{}),
      diagnostics:diagnostics.slice(0,3),diagnosticCount:diagnostics.length,dimensionTotals:findingDimensions(findings),
      executionStates}};
}
export function checkSnapshotHash(snapshot){return sha256(stableStringify(snapshot));}
export function centralCheckNotification(snapshot,config){
  const project=config.projects[snapshot.project],n=scopeNotification(config,snapshot.project,snapshot.scope);
  const viewConfig={...config,projects:{...config.projects,[snapshot.project]:{...project,...(n.technicalManager?{technicalManager:n.technicalManager}:{})}}};
  const result=pipelineCheckNotification({summary:snapshot.summary,notificationTotals:snapshot.totals,presentation:snapshot.presentation},viewConfig,{jenkinsBuildCause:snapshot.presentation?.jenkinsBuildCause===true});
  if(!result.payload)throw Error('批准检查消息被错误跳过');
  return result;
}
