import path from "node:path";
import { copyFileSync, constants, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { controlledPath, readControlledJson } from "./control-store.js";
import { assertCiPublicationManifest } from "./ci-source.js";
import { inspectCiObservation } from "./lifecycle-source.js";
import { readPublishedQualityReport } from "./report-publication.js";
import { sha256, stableStringify } from "./util.js";

const assert = (value, message) => { if (!value) throw new Error(message); };
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const MAX_MANIFEST_BYTES = 1024 * 1024;

function originalArtifact(sourceFile, entry) {
  const file = controlledPath(path.join(path.dirname(sourceFile), "artifacts", entry.path));
  const info = lstatSync(file);
  assert(info.isFile() && info.size === entry.bytes, "报告补验发现原工件已变化");
  const body = readFileSync(file);
  assert(sha256(body) === entry.sha256, "报告补验发现原工件摘要已变化");
  return { file, body };
}

async function fetchFixedRecord(url, headers, fetchImpl) {
  const response = await fetchImpl(url, { method:"GET", headers, redirect:"error", signal:AbortSignal.timeout(15000) });
  assert(response.status === 200 && (!response.url || response.url === url), "同轮辅助记录当前不可读取");
  const chunks = [];
  let size = 0;
  if (response.body) for await (const chunk of response.body) {
    size += chunk.byteLength;
    assert(size <= MAX_MANIFEST_BYTES, "同轮辅助记录超出大小预算");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// Refresh only the publication facet. The Jenkins job, scan results and
// original signed quality receipt are independent immutable evidence.
export async function recoverCiReportPublication({ configFile, sourceFile, eventFile, outDir, env = process.env, fetchImpl = fetch, now = Date.now() }) {
  sourceFile = controlledPath(sourceFile);
  const sourceHash = sha256(readFileSync(sourceFile)), event = readControlledJson(controlledPath(eventFile));
  assert(event?.kind === "quality-event" && event.reportPublication === "unavailable" && event.source?.recordHash === sourceHash, "报告补验须绑定原始质量事件及来源摘要");
  const { config, value } = inspectCiObservation({ configFile, sourceFile, sha:event.sha, now });
  assert(config.system === "jenkins" && config.reportPublication && value.publishedReport?.status === "unavailable" &&
    value.qualityEvidence?.status === "verified" && value.runId === event.pipelineId && value.jobId === event.jobId &&
    value.jobUrl === event.pipelineUrl && value.project === event.project && value.scope === event.scope && value.sequence === event.sequence, "报告补验与原构建事实不匹配");
  const summaryEntry = value.artifacts.find((entry) => entry.path === config.qualitySummary);
  assert(summaryEntry?.sha256 === event.reportHash, "报告补验须复用原始扫描摘要");
  const fixedJob = config.jobPath.split("/").map(part => "job/" + encodeURIComponent(part)).join("/");
  assert(value.jobUrl === new URL(`${fixedJob}/${value.runId}/`, config.baseUrl + "/").href, "报告补验必须使用批准的固定构建地址");
  const summary = JSON.parse(originalArtifact(sourceFile, summaryEntry).body);
  assert(summary.run.eventId === event.reportEventId, "原始扫描事件与补验对象不匹配");

  const username = env[config.userEnv], token = env[config.tokenEnv];
  assert(username && token && !/[:\r\n]/.test(username) && !/[\r\n]/.test(token), "报告补验需要固定 Jenkins 只读授权");
  const headers = { Authorization:`Basic ${Buffer.from(`${username}:${token}`).toString("base64")}` };
  const live = JSON.parse(await fetchFixedRecord(new URL("api/json", value.jobUrl).href, headers, fetchImpl));
  const originalBuild=value.responses.findLast(record=>record.snapshot==="final-build");
  const expected=JSON.parse(originalBuild.raw);
  const scm=(build)=>build.actions?.flatMap(action=>action.lastBuiltRevision?[action.lastBuiltRevision]:[]);
  assert(live.number===expected.number && live.building===false && live.result===expected.result &&
    stableStringify(scm(live))===stableStringify(scm(expected)), "报告补验时构建结果或源码身份变化");
  const manifestPath = config.reportPublication.manifestPath;
  const originalManifest = value.artifacts.find((entry) => entry.path === manifestPath);
  const manifestUrl = new URL("artifact/" + manifestPath.split("/").map(encodeURIComponent).join("/"), value.jobUrl);
  const manifestBytes = originalManifest ? originalArtifact(sourceFile, originalManifest).body : await fetchFixedRecord(manifestUrl.href, headers, fetchImpl);
  const manifest = JSON.parse(manifestBytes);
  assertCiPublicationManifest(manifest, { project:value.project, sha:value.sha, jobUrl:value.jobUrl, summary });
  const { receipt, html } = await readPublishedQualityReport({ manifest, expectedOrigin:config.baseUrl, headers, fetchImpl, now, captureHtml:true, maxResponseBytes:config.maxArtifactBytes });

  const output = controlledPath(path.resolve(outDir));
  const next = { ...value, publishedReport:{ ...receipt, url:receipt.reportUrl }, publicationRecovery:{ originalSourceHash:sourceHash, originalQualityEventId:event.eventId } };
  if (!originalManifest) {
    next.artifacts = [...next.artifacts, { path:manifestPath, sha256:sha256(manifestBytes), bytes:manifestBytes.byteLength }];
    next.missingArtifacts = next.missingArtifacts.filter(entry => entry.path !== manifestPath);
  }
  mkdirSync(path.dirname(output), { recursive:true, mode:0o700 });
  mkdirSync(output, { mode:0o700 });
  try {
    const target = (file) => path.join(output, "artifacts", file);
    for (const entry of value.artifacts) {
      const current = originalArtifact(sourceFile, entry).file, destination = target(entry.path);
      mkdirSync(path.dirname(destination), { recursive:true, mode:0o700 });
      copyFileSync(current, destination, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      assert(sha256(readFileSync(destination)) === entry.sha256, "复制补验工件时原件发生变化");
    }
    if (!originalManifest) {
      mkdirSync(path.dirname(target(manifestPath)), { recursive:true, mode:0o700 });
      writeFileSync(target(manifestPath), manifestBytes, { flag:"wx", mode:0o600 });
    }
    const repaired = path.join(output, "source.json"), body = json(next);
    writeFileSync(repaired, body, { flag:"wx", mode:0o600 });
    writeFileSync(path.join(output, "published-report.html"), html, { flag:"wx", mode:0o600 });
    const payload = { schemaVersion:1, kind:"report-publication-repair", eventId:`publication-repair:${sha256(`${event.eventId}:${receipt.archiveId}`).slice(0,48)}`,
      qualityEventId:event.eventId, qualityEventHash:sha256(stableStringify(event)), project:value.project, scope:value.scope, sha:value.sha,
      pipelineId:value.runId, pipelineUrl:value.pipelineUrl, reportHash:event.reportHash, reportUrl:receipt.reportUrl, archiveId:receipt.archiveId,
      originalSourceHash:sourceHash, repairedSourceHash:sha256(body), verifiedAt:receipt.verifiedAt };
    return { sourceFile:repaired, payload };
  } catch (error) { rmSync(output, { recursive:true, force:true }); throw error; }
}
