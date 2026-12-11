import path from 'node:path';
import {existsSync,readFileSync} from 'node:fs';
import {controlledPath,readControlledJson} from './control-store.js';
import {publicationInput} from './report-publication.js';
import {inspectJenkinsBinding,assertBoundCheckout,inside,digest} from './jenkins-integration.js';
import {assertNativeProof,assertCheckReceipt,CHECK_RECEIPT_PATH,ENTRY_CONTEXT_PATH,entryPointHash} from './jenkins-entry-contract.js';
import {jenkinsExecutorId} from './notification-people.js';
import {loadOpsDirectory,mergeOpsDirectory} from './ops-responsibility.js';
import {checkComparison} from './jenkins-check-notification.js';
import {safePath} from './source-state.js';
const assert=(ok,message)=>{if(!ok)throw Error(message);};

// Called after project commands have ended. Only central configuration supplies
// authenticated people and the prior CHECK; Git authors never become executors.
export function jenkinsReportInput({summaryFile,reviewIndexFile,registryFile,configDir,root=process.cwd(),env=process.env}) {
  root=controlledPath(path.resolve(root));configDir=controlledPath(path.resolve(configDir));
  assert(!inside(root,configDir),'报告人员配置须位于业务工作区外');
  assert(controlledPath(path.resolve(summaryFile))===controlledPath(safePath(root,'quality-reports/quality-summary.json')),'报告必须读取本轮固定原件');
  const input=publicationInput({summaryFile,reviewIndexFile}),report=input.summary;
  const context=inspectJenkinsBinding({registryFile,root,env}),binding=context.binding;
  assert(context.mode==='check','报告人员与复检展示只用于批准CHECK');
  const source=assertBoundCheckout(context,root,env);
  assert(report.run.project===binding.project&&report.run.commitSha===source.sha&&report.run.sourceDigest===source.sourceDigest&&report.run.stage==='ci','报告不是本轮批准源码的CI结果');
  const proof=readControlledJson(safePath(root,ENTRY_CONTEXT_PATH));
  assertNativeProof(proof,{project:binding.project,scope:binding.scope,jobPath:env.JOB_NAME,nativeEntry:{runtimeHash:context.config.nativeEntry.runtimeHash,entryPointHash:entryPointHash(context.config.nativeEntry)}},{sha:source.sha,runId:env.BUILD_NUMBER});
  assert(proof.bindingHash===context.bindingHash&&proof.registryHash===context.registryHash&&proof.sourceDigest===source.sourceDigest,'报告公共入口证据已经变化');
  const raw=readFileSync(controlledPath(summaryFile));
  assert(JSON.stringify(report)===JSON.stringify(JSON.parse(raw)),'原始报告在准备发布时发生变化');
  assertCheckReceipt(readControlledJson(safePath(root,CHECK_RECEIPT_PATH)),{binding,source,env,report,raw});
  const opsFile=path.join(configDir,'jenkins-ops.json');
  const config=mergeOpsDirectory(existsSync(opsFile)?readControlledJson(opsFile):{},loadOpsDirectory(configDir));
  const owner=config.owners?.[binding.project]||{};
  const executor=jenkinsExecutorId(env);
  const stateFile=path.join(configDir,'check-notification-state',digest(`${env.JOB_NAME}:${binding.id}`)+'.json');
  let previous=null;
  if(existsSync(stateFile)){const state=readControlledJson(stateFile);assert(state.schemaVersion===1&&state.kind==='wl-ci-notification-state','上一轮检查记录格式无效');previous=state.last;}
  const {observations,changedFiles}=checkComparison({configDir,job:env.JOB_NAME,number:env.BUILD_NUMBER,binding,source,raw,report,root,previous,persist:true});
  input.presentation={domain:owner.domain,submitterId:executor,submitterName:config.people?.[executor]?.name||(executor?'飞书身份待登记':undefined),
    technicalManagerName:config.people?.[owner.technicalManager]?.name,pipelineLabel:`${env.JOB_NAME} · #${env.BUILD_NUMBER}`,
    buildUrl:env.BUILD_URL,networkAccess:config.networkAccess,observations,
    changeFindings:report.findings.filter(f=>changedFiles.includes(f.file)&&f.ruleId!=='GOV/CHECK-INVALID')};
  return input;
}
