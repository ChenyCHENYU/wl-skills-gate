import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { archiveEvidenceRegistry, evidenceTarget, readBuildEvidence, readEvidenceRegistrySnapshot, readLiveEvidenceRegistry, renderBuildEvidence } from '../_执行器/Jenkins本轮证据.mjs';
import { checkedSummaryArchive } from '../_执行器/项目向导.mjs';

const origin='https://jenkins.example.invalid/',sha='a'.repeat(40), hash=v=>createHash('sha256').update(v).digest('hex');
const encode=v=>JSON.stringify(v,null,2)+'\n';
const nativeEntry={loaderFile:'/fixture/entry.groovy',loaderHash:'f'.repeat(64),runtimeHash:'b'.repeat(64)}, entryHash=hash(JSON.stringify(nativeEntry));
const registry={jenkinsOrigin:origin,nativeEntry,bindings:[{project:'pilot',branch:'test',scope:'standard',jobs:{check:'组/CHECK-SIT',build:'组/BUILD'}}]};
const options={jenkinsOrigin:origin,job:'组/CHECK-SIT',build:'12',sha,registry};

function fixture(targetOptions=options){
  const target=evidenceTarget(targetOptions),calls=[],responses=new Map(),put=(name,value,type)=>responses.set(name,{value,type});
  const artifact=(name,value)=>put('artifact/quality-reports/'+name,value);
  const html='<h1>Exact archived report</h1>', location=`wl-quality/pilot/ci/${'c'.repeat(64)}/index.html`;
  const report={run:{project:'pilot',trace:{branch:'test'},commitSha:sha,sourceDigest:'d'.repeat(64),stage:'ci',eventId:'event-12'},decision:{status:'blocked'}};
  const proof={schemaVersion:1,kind:'wl-quality-native-execution',job:target.job,buildNumber:'12',sha,project:'pilot',scope:'standard',runtimeHash:nativeEntry.runtimeHash,entryPointHash:entryHash,sourceDigest:report.run.sourceDigest};
  put('api/json?tree=number,url,building,result',{number:12,url:target.buildUrl,building:false,result:'UNSTABLE'});
  artifact('quality-summary.json',report);artifact('ci-integration/entry-context.json',proof);
  const archive={kind:'quality-report-archive',schemaVersion:1,simulation:false,project:'pilot',stage:'ci',buildUrl:target.buildUrl,commitSha:sha,eventId:'event-12',archiveId:'c'.repeat(64),htmlSha256:hash(html),summarySha256:hash(encode(report)),reportUrl:target.buildUrl+location};
  artifact('report-publication.json',archive);put(location,html,'text/html; charset=utf-8');
  const check={...proof,kind:'wl-quality-check-receipt',buildUrl:target.buildUrl,branch:'test',eventId:'event-12',summarySha256:hash(encode(report))};
  artifact('ci-integration/check-receipt.json',check);
  artifact('ci-integration/notification.json',{status:'sent',providerAccepted:true,mentionMappingComplete:false,evidence:{project:'pilot',branch:'test',commitSha:sha,eventId:'event-12',archiveId:archive.archiveId,buildNumber:'12',buildUrl:target.buildUrl,reportUrl:archive.reportUrl}});
  const fetchImpl=async(url,opts)=>{
    assert(url.startsWith(target.buildUrl));assert.equal(opts.method,'GET');assert.equal(opts.redirect,'error');
    calls.push(url);const r=responses.get(url.slice(target.buildUrl.length));
    if(!r)return new Response('',{status:404});
    return new Response(r.type?r.value:encode(r.value),{headers:{'content-type':r.type||'application/json'}});
  };
  return {target,calls,check,archive,location,put,artifact,responses,run:(options={})=>readBuildEvidence({...options,target,user:'reader',token:'fixture-secret',fetchImpl})};
}

test('历史登记在当前运行时升级后仍可核对同轮证据，且回执不携带凭据', async t => {
  const configDir=mkdtempSync(path.join(realpathSync(tmpdir()),'wl-evidence-history-'));
  t.after(()=>rmSync(configDir,{recursive:true,force:true}));
  const registryFiles=['primary.json','secondary.json'];
  const cluster={schemaVersion:1,kind:'wl-quality-jenkins-cluster',configDir,jenkinsOrigin:origin,nativeEntry,registryFiles};
  const writeCluster=selected=>writeFileSync(path.join(configDir,'jenkins-cluster.json'),encode(selected));
  const writeRegistry=(file,selected)=>writeFileSync(path.join(configDir,file),
    encode({schemaVersion:1,kind:'wl-gate-jenkins-bindings',jenkinsOrigin:origin,nativeEntry,
      ...selected,bindings:selected.bindings.map(row=>({...row,runtimeHash:(selected.nativeEntry||nativeEntry).runtimeHash}))}));
  const primary={bindings:[{...registry.bindings[0],jobs:{check:'组/CHECK-PRIMARY'}}]};
  const secondary={bindings:[{...registry.bindings[0],scmCredentialId:'fixture-private-reference'}]};
  writeCluster(cluster);
  writeRegistry(registryFiles[0],primary);
  writeRegistry(registryFiles[1],secondary);
  const props={configDir,jenkinsOrigin:origin};
  const live=readLiveEvidenceRegistry(props);
  assert.equal(evidenceTarget({...options,registry:live}).binding.jobs.check,'组/CHECK-SIT');
  const preview=archiveEvidenceRegistry({...props,preview:true});
  assert.equal(existsSync(preview.archive),false);
  assert.equal(preview.registryCount,2);
  assert.equal(preview.projectCount,2);
  const historical=archiveEvidenceRegistry(props);
  assert.equal(historical.snapshotId,preview.snapshotId);
  assert.equal(archiveEvidenceRegistry(props).snapshotId,preview.snapshotId);
  assert.doesNotMatch(readFileSync(historical.archive,'utf8'),/fixture-private-reference/);

  const current={...registry,nativeEntry:{...nativeEntry,runtimeHash:'e'.repeat(64)}};
  writeCluster({...cluster,nativeEntry:current.nativeEntry});
  writeRegistry(registryFiles[0],{...primary,nativeEntry:current.nativeEntry});
  writeRegistry(registryFiles[1],{...secondary,nativeEntry:current.nativeEntry});
  await assert.rejects(fixture({...options,registry:readLiveEvidenceRegistry(props)}).run(),/运行时不匹配/);
  const historySnapshotId=historical.snapshotId;
  const snap=readEvidenceRegistrySnapshot({...props,snapshotId:historySnapshotId});
  const result=await fixture({...options,registry:snap,historySnapshotId}).run();
  assert.equal(result.status,'check-verified');
  assert.equal(result.verificationScope,'historical-evidence');
  assert.match(renderBuildEvidence(result),/历史证据核验/);
  assert.throws(()=>readEvidenceRegistrySnapshot({...props,snapshotId:historySnapshotId,jenkinsOrigin:'https://elsewhere.invalid/'}),/实例/);
  writeFileSync(historical.archive,'{}\n');
  assert.throws(()=>readEvidenceRegistrySnapshot({...props,snapshotId:historySnapshotId}),/摘要/);
});

test('旧单文件历史快照继续读取，批准清单重复或入口漂移明确阻止本轮核验', async t => {
  const configDir=mkdtempSync(path.join(realpathSync(tmpdir()),'wl-evidence-history-'));
  t.after(()=>rmSync(configDir,{recursive:true,force:true}));
  const registryFiles=['a.json','b.json'];
  writeFileSync(path.join(configDir,'jenkins-cluster.json'),encode({schemaVersion:1,kind:'wl-quality-jenkins-cluster',configDir,jenkinsOrigin:origin,nativeEntry,registryFiles}));
  const registryBody={schemaVersion:1,kind:'wl-gate-jenkins-bindings',...registry,
    bindings:registry.bindings.map(row=>({...row,runtimeHash:nativeEntry.runtimeHash}))};
  for(const file of registryFiles)writeFileSync(path.join(configDir,file),encode(registryBody));
  const props={configDir,jenkinsOrigin:origin};
  assert.throws(()=>readLiveEvidenceRegistry(props),/Job.*重复/);
  writeFileSync(path.join(configDir,registryFiles[1]),encode({...registryBody,nativeEntry:{...nativeEntry,loaderHash:'d'.repeat(64)}}));
  assert.throws(()=>archiveEvidenceRegistry({...props,preview:true}),/公共入口不一致/);
  assert.equal(existsSync(path.join(configDir,'jenkins-registry-history')),false);
  const legacy=encode({schemaVersion:1,kind:'wl-jenkins-historical-evidence-registry',...registry});
  const snapshotId=hash(legacy),dir=path.join(configDir,'jenkins-registry-history');
  mkdirSync(dir);writeFileSync(path.join(dir,snapshotId+'.json'),legacy);
  const oldRegistry=readEvidenceRegistrySnapshot({...props,snapshotId});
  assert.equal((await fixture({...options,registry:oldRegistry,historySnapshotId:snapshotId}).run()).status,'check-verified');
});

test('本轮只读验证区分 Jenkins、质量、报告、飞书和责任人',async()=>{
  const f=fixture(),r=await f.run();
  assert.equal(r.status,'check-verified');assert.equal(r.jenkinsResult,'UNSTABLE');assert.equal(r.decision,'blocked');
  assert.equal(r.scanReceipt,'verified');assert.equal(r.notificationIdentity,'verified');assert(r.providerAccepted);assert(!r.mentionMappingComplete);
  assert.equal(r.reportUrl,f.archive.reportUrl);assert.match(renderBuildEvidence(r),/本轮质量阻断/);assert.doesNotMatch(JSON.stringify(r),/fixture-secret/);
});
test('读取 v19 归档，空通知回执与缺发送分开',async()=>{
  const f=fixture();f.responses.delete('artifact/quality-reports/ci-integration/check-receipt.json');
  f.put('artifact/quality-reports/ci-integration/notification.json','','application/json');
  const r=await f.run();assert.equal(r.scanReceipt,'legacy');assert.equal(r.notification,'invalid-receipt');assert.equal(r.publication,'verified');
});
test('报告页被替换时不给出详情入口，保留本轮质量结果',async()=>{
  const f=fixture();f.put(f.location,'<h1>Login or another report</h1>','text/html');
  const r=await f.run();assert.equal(r.publication,'unavailable-or-mismatch');assert.equal(r.reportUrl,undefined);assert.equal(r.decision,'blocked');
});
test('轻量报告只使用同轮完整证据发布回执，日常复验无需再下载完整 JSON',async()=>{
  const f=fixture();
  const raw=f.responses.get('artifact/quality-reports/quality-summary.json').value;
  const evidenceUrl=f.archive.reportUrl.replace(/index\.html$/,'quality-summary.json'),evidenceBytes=Buffer.byteLength(encode(raw));
  const overview={...f.archive,layout:'overview-v1',evidenceUrl,evidenceBytes};f.artifact('report-publication.json',overview);
  let result=await f.run();assert.equal(result.completeEvidence,'unverified');assert.equal(result.completeEvidenceUrl,undefined);
  const proof={...overview,kind:'verified-quality-report-publication',status:'accessible',evidence:{status:'accessible',url:evidenceUrl,bytes:evidenceBytes,sha256:overview.summarySha256}};
  f.artifact('report-publication-check.json',{...proof,eventId:'older-event'});
  result=await f.run();assert.equal(result.completeEvidence,'unverified');
  f.artifact('report-publication-check.json',proof);
  result=await f.run();assert.equal(result.completeEvidence,'verified-at-publication');assert.equal(result.completeEvidenceUrl,evidenceUrl);
  assert(!f.calls.includes(evidenceUrl));
});
test('旧构建、旧扫描回执和错发布目标分别停止',async()=>{
  let f=fixture();f.put('api/json?tree=number,url,building,result',{number:11,url:f.target.buildUrl,building:false,result:'SUCCESS'});
  await assert.rejects(f.run(),/构建号/);assert.equal(f.calls.length,1);
  f=fixture();f.artifact('ci-integration/check-receipt.json',{...f.check,buildNumber:'11'});
  await assert.rejects(f.run(),/扫描回执/);assert(!f.calls.includes(f.archive.reportUrl));
  f=fixture();f.artifact('report-publication.json',{...f.archive,reportUrl:'https://other.example.invalid/'});
  await assert.rejects(f.run(),/报告地址/);assert(!f.calls.some(url=>url.includes('other.example')));
});
test('不接受未登记的 Job、BUILD 或浮动编号；巡检只读指定归档',async()=>{
  for(const opts of [{...options,job:'组/BUILD'},{...options,job:'其他'},{...options,build:'lastBuild'}])assert.throws(()=>evidenceTarget(opts));
  const target=evidenceTarget({jenkinsOrigin:origin,build:'184',inventory:true}),paths=[];
  const result=await readBuildEvidence({target,user:'reader',token:'fixture',fetchImpl:async(url,opts)=>{
    assert.equal(opts.method,'GET');paths.push(new URL(url).pathname);
    return new Response(JSON.stringify(paths.length===1?{number:184,url:target.buildUrl,building:false,result:'SUCCESS'}:{kind:'jenkins-ops-report',runUrl:target.buildUrl,jenkinsOrigin:origin,projects:[{status:'ready'}],globalGaps:[]}));
  }});
  assert.equal(result.status,'inventory-verified');assert.equal(paths.length,2);
});
test('只有回执摘要匹配时才提供项目本轮固定扫描摘要',t=>{
  const root=path.resolve(mkdtempSync(path.join(tmpdir(),'gate-evidence-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const value={run:{eventId:'event-12',commitSha:sha,root:realpathSync(root)}},raw=JSON.stringify(value,null,2);
  const archive=`quality-reports/runs/event-12/${hash(JSON.stringify(value))}`;mkdirSync(path.join(root,archive),{recursive:true});
  writeFileSync(path.join(root,archive,'quality-summary.json'),raw);writeFileSync(path.join(root,'quality-reports/quality-summary.json'),raw);
  assert.equal(checkedSummaryArchive(root,{reportEventId:'event-12',reportSha256:hash(raw)}).sha,sha);
  assert.equal(checkedSummaryArchive(root,{reportEventId:'event-12',reportSha256:'0'.repeat(64)}),null);
});

test('同轮中央补验联合当前账号读取权限，逐角色归集缺项',async()=>{
  const f=fixture(),raw=f.responses.get('artifact/quality-reports/quality-summary.json').value;
  const evidenceUrl=new URL('quality-summary.json',f.archive.reportUrl).href, css='body{}';
  const overview={...f.archive,layout:'overview-v1',evidenceUrl,evidenceBytes:Buffer.byteLength(encode(raw)),styleSha256:hash(css)};
  const directory=f.location.slice(0,-'index.html'.length);
  f.responses.delete('artifact/quality-reports/report-publication.json');
  f.put(directory+'archive.json',overview);
  f.put(directory+'report.css',css,'text/css');
  f.put(directory+'quality-summary.json',raw);
  const message=f.responses.get('artifact/quality-reports/ci-integration/notification.json').value;
  const verifiedAt='2026-10-25T03:10:00Z';
  const options={verifyAccess:true,findRepair:async query=>{
    assert.equal(query.reportHash,hash(encode(raw)));assert.equal(query.build,'12');assert.equal(query.scanEventId,'event-12');
    return {archiveId:overview.archiveId,reportUrl:overview.reportUrl,verifiedAt};
  }};
  f.artifact('ci-integration/notification.json',{...message,mentionRoles:{executor:'missing',technicalManager:'mapped'}});
  const blocked=await f.run(options);
  assert.equal(blocked.centralVerifiedAt,verifiedAt);
  assert.equal(blocked.initialPublication,'unverified');assert.equal(blocked.completeEvidence,'verified-after-central-repair');
  assert.deepEqual(blocked.acceptance,{status:'pending',missing:['执行人 @']});assert.match(renderBuildEvidence(blocked),/执行人 @ 待补齐/);
  f.artifact('ci-integration/notification.json',{...message,mentionMappingComplete:true,mentionRoles:{executor:'mapped',technicalManager:'mapped'}});
  const accepted=await f.run(options);assert.equal(accepted.acceptance.status,'evidence-complete');assert.equal(accepted.decision,'blocked');
  f.responses.delete(directory+'report.css');
  f.responses.delete('artifact/quality-reports/ci-integration/notification.json');
  const unavailable=await f.run(options);assert.deepEqual(unavailable.acceptance.missing,['报告样式 report.css','本轮飞书发送回执','责任人 @ 映射']);
  f.responses.delete(directory+'quality-summary.json');
  assert((await f.run(options)).acceptance.missing.includes('完整证据'));
});
