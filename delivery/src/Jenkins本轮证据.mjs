import { createHash, randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {readJenkinsRegistryScope,readJenkinsScopeRegistries,indexRegistryJobs} from './Jenkins登记范围.mjs';

const MAX_EVIDENCE_BYTES = 64 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const PUBLIC_JOBS = new Set(['wl-quality-doctor','wl-quality-verify','wl-quality-central','wl-quality-review','wl-quality-fleet']);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const assert = (ok, message) => { if (!ok) throw Error(message); };

const ordered = value => Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
const HISTORY = 'jenkins-registry-history';

function boundedFile(file) {
  const stat = lstatSync(file);
  assert(stat.isFile() && stat.size <= 4 * 1024 * 1024, '历史登记须为受控目录内不超过 4 MiB 的普通文件。');
  return readFileSync(file);
}

export function readLiveEvidenceRegistry({configDir, jenkinsOrigin}) {
  const scope = readJenkinsRegistryScope(path.join(configDir,'jenkins-cluster.json'), {expectedOrigin:jenkinsOrigin,expectedConfigDir:configDir});
  const entries = readJenkinsScopeRegistries(scope);
  const indexed = indexRegistryJobs(entries);
  const bindings = [...indexed.values()].filter(row => row.mode === 'check').map(({binding}) => {
    const project = binding.project, branch = binding.branch, scopeName = binding.scope;
    assert(ID.test(project || '') && ID.test(scopeName || '') && typeof branch === 'string' && branch && branch.length <= 250,
      '批准登记缺少项目、分支或范围。');
    return {project,branch,scope:scopeName,jobs:{check:binding.jobs.check}};
  }).sort((a,b) => a.jobs.check < b.jobs.check ? -1 : a.jobs.check > b.jobs.check ? 1 : 0);
  assert(bindings.length > 0, '集群批准登记缺少可核验的业务 CHECK。');
  return {jenkinsOrigin:scope.jenkinsOrigin,nativeEntry:ordered(scope.nativeEntry),bindings,
    clusterHash:scope.configHash,registryHashes:entries.map(({sha256}) => sha256)};
}

export function archiveEvidenceRegistry({configDir, jenkinsOrigin, preview = false}) {
  const registry = readLiveEvidenceRegistry({configDir,jenkinsOrigin});
  const root = realpathSync(configDir);
  const bytes = Buffer.from(JSON.stringify({schemaVersion:2,kind:'wl-jenkins-historical-evidence-registry',...registry}, null, 2) + '\n');
  assert(bytes.length <= 4 * 1024 * 1024, '集群历史登记快照超过 4 MiB，请核对批准范围。');
  const snapshotId = sha256(bytes);
  const directory = path.join(root, HISTORY);
  const archive = path.join(directory, `${snapshotId}.json`);
  if (!preview) {
    assert(JSON.stringify(readLiveEvidenceRegistry({configDir,jenkinsOrigin})) === JSON.stringify(registry),
      '保存前集群或登记发生变化，请重新核对。');
    try { mkdirSync(directory, {mode:0o750}); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    assert(lstatSync(directory).isDirectory(), '历史登记目录不能是符号链接。');
    const temporary = path.join(directory, `.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, bytes, {flag:'wx',mode:0o640});
      try { linkSync(temporary, archive); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      assert(sha256(boundedFile(archive)) === snapshotId, '同名历史登记已变化，由运维核对后再处理。');
    } finally { rmSync(temporary, {force:true}); }
  }
  return {status:preview?'preview':'saved',snapshotId,archive,registryCount:registry.registryHashes.length,projectCount:registry.bindings.length,networkExecuted:false};
}

export function readEvidenceRegistrySnapshot({configDir, snapshotId, jenkinsOrigin}) {
  assert(HASH.test(snapshotId || ''), '填写终端回执里的完整 64 位历史登记编号。');
  const directory = path.join(realpathSync(configDir), HISTORY);
  assert(lstatSync(directory).isDirectory(), '历史登记目录不能是符号链接。');
  const bytes = boundedFile(path.join(directory, `${snapshotId}.json`));
  assert(sha256(bytes) === snapshotId, '历史登记摘要与编号不符。');
  const registry = JSON.parse(bytes);
  assert([1,2].includes(registry.schemaVersion) && registry.kind === 'wl-jenkins-historical-evidence-registry' && registry.jenkinsOrigin === jenkinsOrigin,
    '历史登记格式或 Jenkins 实例不匹配。');
  if(registry.schemaVersion===2)assert(HASH.test(registry.clusterHash||'')&&Array.isArray(registry.registryHashes)&&
    registry.registryHashes.length>0&&registry.registryHashes.every(value=>HASH.test(value||'')), '历史登记缺少集群摘要或批准登记摘要。');
  return registry;
}

export function evidenceTarget({jenkinsOrigin, registry, job, build, sha, inventory = false, historySnapshotId}) {
  const origin = new URL(jenkinsOrigin);
  assert(origin.protocol === 'https:' && origin.href === origin.origin+'/', '请在现场参数填写批准的 Jenkins HTTPS 根地址。');
  assert(/^[1-9][0-9]*$/.test(build) && Number.isSafeInteger(Number(build)), '请填写页面上的具体构建号，例如 156。');
  let binding;
  if (inventory) job = 'wl-quality-doctor';
  else {
    assert(typeof job === 'string' && job.split('/').every(name => name && !/^(?:\.|\.\.)$/.test(name) && !/[\\%?#\x00-\x1f\x7f]/.test(name)), '填写 Jenkins Job 全名，目录与任务用 / 分隔。');
    assert(SHA.test(sha||''), '提交 SHA 必须是完整的 40 或 64 位小写十六进制。');
    assert(registry?.jenkinsOrigin === origin.href && registry.nativeEntry, '现场登记与批准入口不一致，或尚未登记公共入口。');
    const matches = registry.bindings?.filter(item=>item.jobs?.check===job)||[];
    assert(matches.length===1&&!PUBLIC_JOBS.has(job), '仅允许复验登记里唯一匹配的业务 CHECK 任务。');
    binding=matches[0];
    assert(ID.test(binding.project||'')&&binding.branch&&binding.scope&&HASH.test(registry.nativeEntry.runtimeHash||''), '接入登记缺少项目、分支、范围或运行时摘要。');
  }
  const jobRoute = job.split('/').map(name=>`job/${encodeURIComponent(name)}`).join('/');
  return {inventory,job,build:String(build),sha,binding,nativeEntry:registry?.nativeEntry,historySnapshotId,buildUrl:new URL(`${jobRoute}/${build}/`,origin).href};
}

function evidenceReader(target,user,token,fetchImpl){
  assert(typeof user==='string'&&user&&!/[:\r\n]/.test(user)&&typeof token==='string'&&token&&!/[\r\n]/.test(token), '读取本轮 Jenkins 证据需要 Jenkins 用户名和 API Token。');
  const headers = {Authorization:`Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`};
  return async (relative,{optional=false,limit=1024*1024,html=false,digestType}={})=>{
    const url = new URL(relative,target.buildUrl).href;
    assert(url.startsWith(target.buildUrl), '请求路径不属于选定的 Jenkins 构建。');
    let response;
    try{response=await fetchImpl(url,{method:'GET',redirect:'error',headers,signal:AbortSignal.timeout(15000)});}
    catch{throw Error('本轮证据访问失败。核对内网、Jenkins 地址和证书，然后重试。');}
    if(optional&&response.status===404)return undefined;
    if(response.status===401||response.status===403)throw Error(`读取本轮证据被拒绝（HTTP ${response.status}）。核对该账号的 Job 与归档读取权限。`);
    assert(response.status===200&&(!response.url||response.url===url),'本轮资源无法读取（HTTP '+response.status+'）。');
    if(html)assert(/^text\/html(?:;|$)/i.test(response.headers.get('content-type')||''),'报告没有返回 HTML，检查本轮发布状态。');
    const digest = digestType && createHash('sha256');
    if(digest)assert(digestType.test(response.headers.get('content-type') || ''),'本轮链接的文件类型不符。');
    const chunks=[];let size=0;
    if(response.body)for await(const chunk of response.body){size+=chunk.byteLength;assert(size<=limit,`本轮证据读取至 ${size} 字节，超过 ${limit} 字节上限。`);if(digest)digest.update(chunk);else chunks.push(Buffer.from(chunk));}
    if(digest)return {bytes:size,sha256:digest.digest('hex')};
    const bytes=Buffer.concat(chunks);
    if(html)return bytes;
    try{return {value:JSON.parse(bytes),bytes};}catch{return {invalid:true};}
  };
}

export async function readBuildEvidence({target,user,token,fetchImpl=fetch,findRepair,verifyAccess=false}){
  const read=evidenceReader(target,user,token,fetchImpl);
  const run=(await read('api/json?tree=number,url,building,result')).value;
  assert(run?.number===Number(target.build)&&run.url===target.buildUrl,'Jenkins 返回的 Job 或构建号与本次指定值不一致。');
  const result={job:target.job,build:target.build,buildUrl:target.buildUrl,jenkinsResult:run.result||null,building:run.building===true,
    ...(target.historySnapshotId?{historySnapshotId:target.historySnapshotId,verificationScope:'historical-evidence'}:{})};
  if(result.building)return {...result,status:'building'};
  assert(run.building===false&&typeof run.result==='string','Jenkins 未给出有效的终态。');
  const artifact=async(file,options)=>read('artifact/'+file,{optional:true,...options});
  if(target.inventory){
    const record=(await artifact('wl-ops-public/summary.json',{limit:16*1024*1024}))?.value;
    if(!record)return {...result,status:'missing-inventory'};
    assert(record.kind==='jenkins-ops-report'&&record.runUrl===target.buildUrl&&record.jenkinsOrigin===new URL(target.buildUrl).origin+'/'&&Array.isArray(record.projects)&&Array.isArray(record.globalGaps),'巡检报告未绑定所选运行。');
    return {...result,status:'inventory-verified',inventoryStatus:record.status,checkedAt:record.checkedAt,projects:record.projects.length,
      needsAttention:record.projects.filter(project=>project.status!=='ready').length,globalGapCount:record.globalGaps.length};
  }
  const {binding,sha,nativeEntry}=target;
  const [summary,entry]=await Promise.all([artifact('quality-reports/quality-summary.json',{limit:MAX_EVIDENCE_BYTES}),artifact('quality-reports/ci-integration/entry-context.json')]);
  if(!summary?.value||!entry?.value)return {...result,status:'missing-check',project:binding.project,branch:binding.branch,sha};
  const report=summary.value,p=entry.value;
  const entryHash=sha256(JSON.stringify(ordered(nativeEntry)));
  assert(p.schemaVersion===1&&p.kind==='wl-quality-native-execution'&&p.job===target.job&&String(p.buildNumber)===target.build&&p.sha===sha&&p.project===binding.project&&p.scope===binding.scope&&p.runtimeHash===nativeEntry.runtimeHash&&p.entryPointHash===entryHash&&HASH.test(p.sourceDigest||''),'入口回执的构建、SHA、项目或运行时不匹配。');
  assert(report.run?.project===binding.project&&report.run.trace?.branch===binding.branch&&report.run.commitSha===sha&&report.run.sourceDigest===p.sourceDigest&&report.run.stage==='ci'&&ID.test(report.run.eventId||'')&&['passed','blocked','invalid'].includes(report.decision?.status),'归档检查结果与选定构建的项目、分支或提交不匹配。');
  const ret={...result,status:'check-verified',project:binding.project,branch:binding.branch,sha,eventId:report.run.eventId,decision:report.decision.status,publication:'missing',notification:'missing'};
  const [check,publication,notice]=await Promise.all([artifact('quality-reports/ci-integration/check-receipt.json'),artifact('quality-reports/report-publication.json'),artifact('quality-reports/ci-integration/notification.json')]);
  if(check){
    const c=check.value;
    assert(c?.kind==='wl-quality-check-receipt'&&c.job===target.job&&c.buildNumber===target.build&&c.buildUrl===target.buildUrl&&c.project===binding.project&&c.branch===binding.branch&&c.scope===binding.scope&&c.sha===sha&&c.sourceDigest===p.sourceDigest&&c.eventId===ret.eventId&&c.summarySha256===sha256(summary.bytes),'原始报告与扫描回执不一致。');
    ret.scanReceipt='verified';
  }else ret.scanReceipt='legacy';
  const proof=(await artifact('quality-reports/report-publication-check.json'))?.value;
  let archive=publication?.value, repair;
  if(findRepair && (!archive || archive.layout==='overview-v1' && !matchesPublicationProof(proof,archive))) {
    try {
      repair=await findRepair({project:binding.project,scope:binding.scope,sha,build:target.build,buildUrl:target.buildUrl,
        reportHash:sha256(summary.bytes),scanEventId:ret.eventId});
      ret.centralRepair=repair?'recorded':'not-found';
    } catch {ret.centralRepair='unavailable';}
  }
  if(repair){
    assert(HASH.test(repair.archiveId) && Number.isFinite(Date.parse(repair.verifiedAt)), '中央补验回执缺少归档身份或时间。');
    const directory=`wl-quality/${binding.project}/ci/${repair.archiveId}/`;
    assert(new URL(directory+'index.html',target.buildUrl).href===repair.reportUrl,'中央补验地址与选定构建不一致。');
    if(archive)assert(repair.archiveId===archive.archiveId && repair.reportUrl===archive.reportUrl,'中央补验与本轮归档冲突。');
    else archive=(await read(directory+'archive.json',{optional:true}))?.value;
    ret.centralVerifiedAt=repair.verifiedAt;
  }
  if(archive){
    const a=archive;
    if(repair)assert(a.archiveId===repair.archiveId && a.reportUrl===repair.reportUrl,'中央补验引用的清单和归档不一致。');
    assert(a?.kind==='quality-report-archive'&&a.schemaVersion===1&&a.simulation===false&&a.project===binding.project&&a.stage==='ci'&&a.buildUrl===target.buildUrl&&a.commitSha===sha&&a.eventId===ret.eventId&&HASH.test(a.archiveId||'')&&HASH.test(a.htmlSha256||'')&&a.summarySha256===sha256(JSON.stringify(report,null,2)+'\n'),'发布归档与本轮构建、提交或摘要不一致。');
    const location=`wl-quality/${binding.project}/ci/${a.archiveId}/index.html`;
    assert(a.reportUrl===new URL(location,target.buildUrl).href,'报告地址与本轮归档不一致。');
    try{
      const html=await read(location,{optional:true,html:true,limit:16*1024*1024});
      ret.publication=html&&sha256(html)===a.htmlSha256?'verified':'unavailable-or-mismatch';
    }catch{ret.publication='unavailable-or-mismatch';}
    if(ret.publication==='verified')ret.reportUrl=a.reportUrl;
    ret.archiveId=a.archiveId;
    const directory=location.slice(0,location.lastIndexOf('/')+1);
    if(a.layout==='overview-v1')ret.stylesheet='missing-digest';
    if(a.layout==='overview-v1' && a.styleSha256!==undefined){
      assert(HASH.test(a.styleSha256),'本轮报告样式摘要无效。');
      try {
        const css=await read(directory+'report.css',{optional:true,limit:1024*1024,digestType:/^text\/css(?:;|$)/i});
        ret.stylesheet=css?.sha256===a.styleSha256?'verified':'unavailable-or-mismatch';
      } catch {ret.stylesheet='unavailable-or-mismatch';}
    }
    if(a.layout==='overview-v1'){
      const completeUrl=new URL(`wl-quality/${binding.project}/ci/${a.archiveId}/quality-summary.json`,target.buildUrl).href;
      const completeBytes=Buffer.byteLength(JSON.stringify(report,null,2)+'\n');
      assert(a.evidenceUrl===completeUrl&&a.evidenceBytes===completeBytes,'本轮完整证据地址或字节数不一致。');
      ret.completeEvidence=matchesPublicationProof(proof,a)?'verified-at-publication':'unverified';
      ret.initialPublication=ret.completeEvidence==='verified-at-publication'?'verified':'unverified';
      if((verifyAccess || repair) && ret.publication==='verified'){
        ret.completeEvidence='unverified';
        try {
          const current=await read(directory+'quality-summary.json',{optional:true,limit:Math.min(a.evidenceBytes,MAX_EVIDENCE_BYTES),
            digestType:/^(?:application\/(?:json|octet-stream)|text\/plain)(?:;|$)/i});
          if(current?.bytes===a.evidenceBytes && current.sha256===a.summarySha256)
            ret.completeEvidence=repair?'verified-after-central-repair':'verified-on-read';
        } catch { /* An inaccessible member link keeps acceptance pending. */ }
      }
      if(ret.completeEvidence!=='unverified' && ret.publication==='verified')ret.completeEvidenceUrl=completeUrl;
    }
  }
  if(notice){
    const n=notice.value;
    ret.notification=typeof n?.status==='string'?n.status:'invalid-receipt';
    ret.providerAccepted=n?.providerAccepted===true;
    ret.mentionMappingComplete=n?.mentionMappingComplete===true;
    if(n?.mentionRoles)ret.mentionRoles=Object.fromEntries(['executor','technicalManager'].map(role=>[role,n.mentionRoles[role]==='mapped'?'mapped':'missing']));
    ret.notificationIdentity='archive-path-only';
    if(n?.evidence){
      const e=n.evidence;
      const expected={project:binding.project,branch:binding.branch,commitSha:sha,eventId:ret.eventId,archiveId:ret.archiveId,buildNumber:target.build,buildUrl:target.buildUrl,reportUrl:archive?.reportUrl};
      assert(Object.entries(expected).every(([k,v])=>v&&e[k]===v),'通知回执与本轮归档或构建不一致。');
      ret.notificationIdentity='verified';
    }
  }
  const missing=[];
  if(ret.scanReceipt!=='verified')missing.push('本轮扫描回执');
  if(ret.publication!=='verified')missing.push('本轮报告首页');
  if(ret.stylesheet && ret.stylesheet!=='verified')missing.push('报告样式 report.css');
  if(!ret.completeEvidenceUrl)missing.push('完整证据');
  if(ret.notificationIdentity!=='verified' || ret.notification!=='sent' || !ret.providerAccepted)missing.push('本轮飞书发送回执');
  if(ret.mentionRoles){
    if(ret.mentionRoles.executor!=='mapped')missing.push('执行人 @');
    if(ret.mentionRoles.technicalManager!=='mapped')missing.push('技术经理 @');
  }
  if(!ret.mentionMappingComplete && (!ret.mentionRoles || Object.values(ret.mentionRoles).every(v=>v==='mapped')))missing.push('责任人 @ 映射');
  ret.acceptance={status:missing.length?'pending':'evidence-complete', missing};
  return ret;
}

function matchesPublicationProof(proof,a){
  return proof?.schemaVersion===1 && proof.kind==='verified-quality-report-publication' && proof.status==='accessible' &&
    ['project','stage','archiveId','buildUrl','eventId','commitSha','reportUrl','summarySha256','htmlSha256'].every(key=>proof[key]===a[key]) &&
    proof.evidence?.status==='accessible' && proof.evidence.url===a.evidenceUrl && proof.evidence.bytes===a.evidenceBytes && proof.evidence.sha256===a.summarySha256;
}

export function renderBuildEvidence(result){
  const lines=[`${result.job} #${result.build}`,`构建记录 ${result.buildUrl}`,`Jenkins 结果 ${result.jenkinsResult||'执行中'}`];
  if(result.historySnapshotId)lines.push(`历史证据核验 · 登记 ${result.historySnapshotId} · 构建准入按当前批准配置单独处理`);
  if(result.building)return [...lines,'构建尚在运行，结束后用同一构建号复验。'].join('\n');
  if(result.status==='inventory-verified')return [...lines,`历史巡检 ${result.checkedAt||'时间未提供'} · ${result.projects} 个项目 · ${result.needsAttention} 项待处理 · ${result.globalGapCount} 类全局缺项`].join('\n');
  if(result.status==='missing-inventory')return [...lines,'此构建尚无巡检归档，核对是否为连通测试或执行中断。'].join('\n');
  const decision={passed:'本轮机器检查通过',blocked:'本轮质量阻断',invalid:'本轮有检查失效'};
  lines.push(`项目 ${result.project} · ${result.branch}`,`提交 ${result.sha}`);
  if(result.status==='missing-check')return [...lines,'本轮缺少质量摘要或入口回执。请查看同一构建的失败阶段。'].join('\n');
  lines.push(`检查结论 ${decision[result.decision]}`,`扫描事件 ${result.eventId}`,`扫描回执 ${result.scanReceipt==='verified'?'已核对':'历史格式，已核对构建入口和归档摘要'}`);
  lines.push(result.reportUrl?`本轮报告 ${result.reportUrl}`:result.publication==='missing'?'本轮尚无发布归档':'报告链接未通过读取或摘要核验，打开本次构建排查。');
  if(result.stylesheet)lines.push('报告样式 '+(result.stylesheet==='verified'?'可读':'缺失或摘要不匹配'));
  if(result.initialPublication)lines.push('首次完整证据回执 '+(result.initialPublication==='verified'?'已核对':'未确认'));
  if(result.centralVerifiedAt)lines.push('中央补验完成 '+result.centralVerifiedAt);
  else if(result.centralRepair==='unavailable')lines.push('中央台账暂未读通，以下为本次 Jenkins 读取结果。');
  if(result.completeEvidence)lines.push(result.completeEvidenceUrl?`完整证据 ${result.completeEvidenceUrl}${result.completeEvidence==='verified-at-publication'?'（发布时已核对）':'（本次已读回并核对摘要）'}`:'完整证据尚未通过本轮核验。');
  const notify={missing:'未找到通知回执','invalid-receipt':'通知回执为空或无法解析',unknown:'送达未知，核对目标群',sent:'已记录发送',rejected:'接口拒绝', 'not-sent':'未发送'};
  lines.push(`飞书 ${notify[result.notification]||'状态需核对'} · ${result.providerAccepted?'接口接收已确认':'接口接收待核对'}${result.mentionMappingComplete?' · 责任人映射完整':''}`);
  if(result.mentionRoles)lines.push(`执行人 @ ${result.mentionRoles.executor==='mapped'?'已映射':'待补齐'} · 技术经理 @ ${result.mentionRoles.technicalManager==='mapped'?'已映射':'待补齐'}`);
  else if(result.mentionMappingComplete)lines.push('旧回执记录双角色映射完整，未分别留存角色明细。');
  if(result.acceptance)lines.push(result.acceptance.missing.length?'链路验收待处理 · '+result.acceptance.missing.join('、'):'链路证据齐备 · 请由项目成员确认报告访问和群内实际 @');
  return lines.join('\n');
}
