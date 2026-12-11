import path from "node:path";
import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { controlledPath } from "./control-store.js";
import { safePath } from "./source-state.js";
import { stableStringify } from "./util.js";
import { renderProjectReviewReport, renderPipelineReviewReport } from "./project-review-report.js";
import { validateSummaryAgainstSchema, DEFAULT_SCHEMA_FILE } from "./validate-report.js";
import { REPORT_PAGE_STYLES } from "./report-page-styles.js";

const assert = (ok, message) => { if (!ok) throw new Error(message); };
const hash = (value) => createHash("sha256").update(value).digest("hex");
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const OVERVIEW = 'overview-v1';
export const MAX_REPORT_EVIDENCE_BYTES = 64 * 1024 * 1024;

export function assertReportEvidenceSize(bytes, limit = MAX_REPORT_EVIDENCE_BYTES) {
  if (bytes > limit) {
    const error = new Error(`完整报告证据为 ${bytes} 字节，超过本次读取上限 ${limit} 字节。保留本轮扫描原件，可在 Jenkins 构建工件中下载。`);
    error.code = 'REPORT-EVIDENCE-SIZE';
    throw error;
  }
}

function buildUrl(value) {
  const u = new URL(value);
  assert(u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash && /^\/(?:job\/[^/]+\/)+[1-9][0-9]*\/$/.test(u.pathname), "报告必须绑定具体Jenkins构建编号的HTTPS链接，不能使用latest/lastBuild或携带凭据");
  return u;
}

// The caller supplies an existing report/draft. Archiving grants no approval.
export function archiveQualityReport({ input, outDir, jenkinsBuildUrl, publicationOverview = false }) {
  const run = input?.summary?.run, stage = run?.stage;
  assert(run && ID.test(run.project || "") && ID.test(run.eventId || "") && ["local-hook", "ci"].includes(stage), "报告缺少项目、事件编号或明确的项目/流水线阶段");
  assert(input.presentation?.simulation === true || SHA.test(run.commitSha || ""), "正式归档必须绑定本轮源码SHA");
  if (!input.presentation?.simulation) assert(validateSummaryAgainstSchema(input.summary, JSON.parse(readFileSync(DEFAULT_SCHEMA_FILE, "utf8"))).length === 0, "正式归档的原始报告Schema无效");
  const build = jenkinsBuildUrl ? buildUrl(jenkinsBuildUrl) : null;
  assert(!publicationOverview || (stage === 'ci' && build && input.presentation?.simulation !== true), '在线概览需要真实 CI 报告与固定 Jenkins 构建');
  const snapshot = JSON.parse(JSON.stringify(input));
  if (build) {
    snapshot.presentation ||= {};
    assert(!snapshot.presentation.buildUrl || snapshot.presentation.buildUrl === build.href, "报告展示不属于当前Jenkins运行");
    snapshot.presentation.buildUrl = build.href;
    // Job paths alternate job/name, followed by the build number.
    snapshot.presentation.pipelineLabel = input.presentation?.pipelineLabel || `${build.pathname.split('/').filter(Boolean).slice(0,-1).filter((_,i)=>i%2===1).map(decodeURIComponent).join('/')} · #${build.pathname.split('/').filter(Boolean).at(-1)}`;
  }
  const html = stage === "local-hook" ? renderProjectReviewReport(snapshot) : renderPipelineReviewReport(snapshot, { publicationOverview });
  if (publicationOverview) assert(Buffer.byteLength(html) <= 256 * 1024, '在线概览超出 256 KiB，完整证据保留在本轮原始报告');
  const archiveId = hash(stableStringify({ input: snapshot, buildUrl: build?.href || null, htmlSha256: hash(html) }));
  const relativeDirectory = `${run.project}/${stage}/${archiveId}`;
  mkdirSync(controlledPath(outDir), { recursive: true });
  const root = controlledPath(outDir), publicationRoot = safePath(root, `batches/${archiveId}`), destination = safePath(publicationRoot, relativeDirectory);
  const summary = json(snapshot.summary);
  const manifest = { schemaVersion: 1, kind: "quality-report-archive", archiveId, project: run.project, stage, eventId: run.eventId, commitSha: run.commitSha || null,
    createdAt: run.finishedAt || run.startedAt, simulation: snapshot.presentation?.simulation === true, relativeDirectory,
    htmlSha256: hash(html), styleSha256: hash(REPORT_PAGE_STYLES), summarySha256: hash(summary), buildUrl: build?.href || null,
    reportUrl: build ? new URL(`wl-quality/${relativeDirectory}/index.html`, build).href : null,
    ...(publicationOverview ? { layout: OVERVIEW, evidenceUrl: new URL(`wl-quality/${relativeDirectory}/quality-summary.json`, build).href, evidenceBytes: Buffer.byteLength(summary) } : {}),
    status: "archived-awaiting-publication", approved: false };
  const files = { "index.html": html, "report.css": REPORT_PAGE_STYLES, "quality-summary.json": summary, "archive.json": json(manifest) };
  const checkExisting = () => {
    for (const [name, bytes] of Object.entries(files)) assert(readFileSync(controlledPath(safePath(destination, name)), "utf8") === bytes, "已归档报告被修改，禁止用新内容覆盖旧消息");
  };
  if (existsSync(destination)) checkExisting();
  else {
    mkdirSync(controlledPath(path.dirname(destination)), { recursive: true });
    const temporary = mkdtempSync(path.join(path.dirname(destination), ".report-"));
    try {
      for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(temporary, name), bytes, { flag: "wx", mode: 0o600 });
      try { renameSync(temporary, destination); }
      catch (error) { if (!existsSync(destination)) throw error; checkExisting(); }
    } finally { if (existsSync(temporary)) rmSync(temporary, { recursive: true }); }
  }
  return { ...manifest, manifestFile: path.join(destination, "archive.json"), entryFile: path.join(destination, "index.html"), archiveDir: destination, publicationRoot };
}

export function publicationInput({ summaryFile, reviewIndexFile }) {
  summaryFile = controlledPath(summaryFile);
  const raw = readFileSync(summaryFile), summary = JSON.parse(raw);
  let dimensions = [];
  if (reviewIndexFile && existsSync(reviewIndexFile)) {
    const index = JSON.parse(readFileSync(controlledPath(reviewIndexFile), "utf8"));
    assert(index.schemaVersion === 2 && index.project === summary.run.project && index.eventId === summary.run.eventId && index.summaryHash === hash(raw), "九维草稿不是本轮报告，不能混用历史结果");
    const record = JSON.parse(readFileSync(controlledPath(safePath(path.dirname(reviewIndexFile), index.recordFile)), "utf8"));
    assert(record.kind === "review-draft" && record.content?.candidateSha === summary.run.commitSha, "九维草稿未绑定本轮候选版本");
    dimensions = record.content.dimensions;
  }
  return { summary, dimensions, presentation: {} };
}

// The publishing job calls this after HTML Publisher, before any notification.
// A 200 login page, JSON artifact, redirect, or different report is not success.
export async function verifyPublishedQualityReport({ manifestFile, expectedOrigin, expectedPublication, verifiedEvidenceReceipt, user, token, fetchImpl = fetch, now = Date.now() }) {
  const manifest = JSON.parse(readFileSync(controlledPath(manifestFile), "utf8"));
  assert(manifest.kind === "quality-report-archive" && manifest.schemaVersion === 1 && /^[a-f0-9]{64}$/.test(manifest.htmlSha256 || ""), "报告归档清单无效");
  if (expectedPublication) {
    const identity = ["archiveId", "project", "stage", "eventId", "commitSha", "buildUrl", "relativeDirectory", "reportUrl", "summarySha256", "htmlSha256"];
    assert(!manifest.simulation && expectedPublication.simulation === false && identity.every(key => typeof expectedPublication[key] === "string" && manifest[key] === expectedPublication[key])
      && ['layout','evidenceUrl','evidenceBytes','styleSha256'].every(key => manifest[key] === expectedPublication[key]),
      "归档清单与本轮发布回执不一致，停止读取报告和发送通知");
  }
  const html = readFileSync(controlledPath(path.join(path.dirname(manifestFile), "index.html")));
  assert(hash(html) === manifest.htmlSha256, "本地归档HTML已经变化");
  assert((!user && !token) || (typeof user === "string" && user && !/[:\r\n]/.test(user) && typeof token === "string" && token && !/[\r\n]/.test(token)), "发布检查需成对提供只读Jenkins账号与Token，不能写入URL");
  const headers = user ? { Authorization: `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}` } : {};
  const { receipt } = await readPublishedQualityReport({ manifest, expectedOrigin, verifiedEvidenceReceipt, headers, fetchImpl, now });
  return receipt;
}

export async function readPublishedQualityReport({ manifest, expectedOrigin, verifiedEvidenceReceipt, headers, fetchImpl = fetch, now, captureHtml = false, maxResponseBytes = MAX_REPORT_EVIDENCE_BYTES }) {
  assert(manifest.kind === "quality-report-archive" && manifest.schemaVersion === 1 && /^[a-f0-9]{64}$/.test(manifest.htmlSha256 || ""), "报告归档清单无效");
  const build = buildUrl(manifest.buildUrl), origin = new URL(expectedOrigin);
  assert(origin.protocol === "https:" && origin.origin === build.origin && !origin.username && !origin.password && !origin.search && !origin.hash && origin.pathname === "/", "报告发布来源与批准的Jenkins入口不一致");
  assert(manifest.relativeDirectory === `${manifest.project}/${manifest.stage}/${manifest.archiveId}` && ID.test(manifest.project || "") && ["local-hook", "ci"].includes(manifest.stage) && /^[a-f0-9]{64}$/.test(manifest.archiveId || ""), "报告归档路径无效");
  const url = new URL(`wl-quality/${manifest.relativeDirectory}/index.html`, build);
  assert(url.href === manifest.reportUrl, "报告链接与固定归档不一致");
  const readDigest = async (target, type, sizeLimit, label, capture = false) => {
    const response = await fetchImpl(target.href, { method: "GET", redirect: "error", signal: AbortSignal.timeout(15000), headers });
    assert(response.status === 200 && type.test(response.headers.get('content-type') || ''), `${label}尚不可访问或响应类型不符`);
    assert(!response.url || response.url === target.href, `${label}请求发生未批准的跳转`);
    sizeLimit = Math.min(maxResponseBytes, sizeLimit);
    const digest=createHash('sha256'), chunks=[]; let size=0;
    if(response.body)for await(const chunk of response.body){size+=chunk.byteLength;assert(size<=sizeLimit,`${label}超出大小预算`);digest.update(chunk);if(capture)chunks.push(chunk);}
    return {sha:digest.digest('hex'),size,html:capture?Buffer.concat(chunks,size):undefined};
  };
  assert(manifest.layout === undefined || manifest.layout === OVERVIEW, '未知在线报告布局');
  let evidence;
  if (manifest.layout === OVERVIEW) {
    const evidenceUrl = new URL(`wl-quality/${manifest.relativeDirectory}/quality-summary.json`, build);
    assert(manifest.stage === 'ci' && manifest.simulation === false && manifest.evidenceUrl === evidenceUrl.href && Number.isSafeInteger(manifest.evidenceBytes) && manifest.evidenceBytes > 0 && /^[a-f0-9]{64}$/.test(manifest.summarySha256 || ''), '本轮完整证据的地址、字节数或摘要不一致');
    assertReportEvidenceSize(manifest.evidenceBytes, maxResponseBytes);
    evidence={url:evidenceUrl.href,sha256:manifest.summarySha256,bytes:manifest.evidenceBytes};
  }
  const remote = await readDigest(url, /^text\/html(?:;|$)/i, evidence ? 256 * 1024 : 16 * 1024 * 1024, '在线报告',captureHtml);
  assert(remote.sha === manifest.htmlSha256, "远端HTML与本轮归档不一致，可能是登录页、旧报告或发布未完成");
  let stylesheet;
  if (evidence && manifest.styleSha256 !== undefined) {
    assert(/^[a-f0-9]{64}$/.test(manifest.styleSha256), '报告样式摘要无效');
    const styleUrl = new URL('report.css', url);
    const style = await readDigest(styleUrl, /^text\/css(?:;|$)/i, 1024 * 1024, '报告样式 report.css');
    assert(style.sha === manifest.styleSha256, '报告样式 report.css 与本轮归档不一致');
    stylesheet = { status:'accessible', url:styleUrl.href, sha256:style.sha, bytes:style.size };
  }
  if(evidence){
    if (verifiedEvidenceReceipt) {
      assert(verifiedEvidenceReceipt.kind==='verified-quality-report-publication' && verifiedEvidenceReceipt.status==='accessible' && ['project','stage','archiveId','buildUrl','eventId','commitSha','reportUrl','summarySha256','htmlSha256'].every(key=>verifiedEvidenceReceipt[key]===manifest[key]) && Object.entries(evidence).every(([key,value])=>verifiedEvidenceReceipt.evidence?.[key]===value) && verifiedEvidenceReceipt.evidence?.status==='accessible', '发布验收没有核对本轮的完整证据');
    } else {
      const full=await readDigest(new URL(evidence.url), /^(?:application\/(?:json|octet-stream)|text\/plain)(?:;|$)/i, evidence.bytes, '完整证据');
      assert(full.sha===evidence.sha256&&full.size===evidence.bytes, '下载的完整证据与本轮原始报告不一致');
    }
  }
  return { html:remote.html, receipt:{ schemaVersion: 1, kind: "verified-quality-report-publication", project: manifest.project, stage: manifest.stage, archiveId: manifest.archiveId, reportUrl: url.href,
    buildUrl: build.href, eventId: manifest.eventId, commitSha: manifest.commitSha, summarySha256: manifest.summarySha256,
    ...(evidence ? { evidence: { ...evidence, status:'accessible' } } : {}),
    ...(stylesheet ? { stylesheet } : {}),
    htmlSha256: manifest.htmlSha256, verifiedAt: new Date(now).toISOString(), status: "accessible", audiencePermissionsVerified: false, approved: false } };
}
