import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

const HASH = /^[a-f0-9]{64}$/;
const JOB = /^[\p{L}\p{N}_][\p{L}\p{N}_. -]*(?:\/[\p{L}\p{N}_][\p{L}\p{N}_. -]*)*$/u;
const publicJobs = new Set(['wl-quality-doctor','wl-quality-verify','wl-quality-central','wl-quality-review','wl-quality-fleet']);
const assert = (condition, message) => { if (!condition) throw Error(message); };
const hash = value => createHash('sha256').update(value).digest('hex');
const maxDocumentBytes = 4 * 1024 * 1024;

function checkedPath(file) {
  const full = path.resolve(file);
  let current = path.parse(full).root;
  for (const name of full.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, name);
    try { assert(!lstatSync(current).isSymbolicLink(), '批准登记路径不能含符号链接。'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return full;
}

function document(file) {
  const stat = lstatSync(checkedPath(file));
  assert(stat.isFile() && stat.size <= maxDocumentBytes, '批准登记须使用不超过 4 MiB 的普通 JSON 文件。');
  const bytes = readFileSync(file);
  assert(bytes.length <= maxDocumentBytes, '批准登记文件超过读取上限。');
  return { value: JSON.parse(bytes), sha256: hash(bytes) };
}

function canonicalOrigin(input) {
  const origin = new URL(input);
  assert(origin.protocol === 'https:' && origin.href === origin.origin + '/', '集群入口须为批准的 Jenkins HTTPS 根地址。');
  return origin.href;
}

function canonicalEntry(entry) {
  assert(entry && Object.keys(entry).length === 3 && typeof entry.loaderFile === 'string' &&
    path.isAbsolute(entry.loaderFile) && !/[\x00-\x1f'"\x60$\\]/.test(entry.loaderFile) &&
    HASH.test(entry.loaderHash || '') && HASH.test(entry.runtimeHash || ''), '集群公共入口需要固定路径、入口摘要和运行时摘要。');
  return {loaderFile:entry.loaderFile, loaderHash:entry.loaderHash, runtimeHash:entry.runtimeHash};
}

export function readJenkinsRegistryScope(clusterFile, { expectedOrigin, expectedConfigDir } = {}) {
  const file = checkedPath(clusterFile);
  const {value:cluster, sha256:configHash} = document(file);
  assert(cluster.schemaVersion === 1 && cluster.kind === 'wl-quality-jenkins-cluster' && Object.keys(cluster).every(key =>
    ['schemaVersion','kind','jenkinsOrigin','registryFiles','configDir','nodeBinDir','agents','nativeEntry'].includes(key)), '需要有效的 Jenkins 集群接入配置。');
  const jenkinsOrigin = canonicalOrigin(cluster.jenkinsOrigin);
  const nativeEntry = canonicalEntry(cluster.nativeEntry);
  const base = path.dirname(file);
  assert(typeof cluster.configDir === 'string' && cluster.configDir.length, '缺少集群的中央配置目录。');
  const configDir = checkedPath(path.resolve(base,cluster.configDir));
  assert(!expectedOrigin || canonicalOrigin(expectedOrigin) === jenkinsOrigin, '现场 Jenkins 入口与批准集群不一致。');
  assert(!expectedConfigDir || path.resolve(expectedConfigDir) === configDir, '现场中央配置目录与批准集群不一致。');
  assert(Array.isArray(cluster.registryFiles) && cluster.registryFiles.length > 0 && cluster.registryFiles.length <= 1000 &&
    cluster.registryFiles.every(value => typeof value === 'string' && value && !/[\x00-\x1f]/.test(value)), '集群需要明确的批准登记文件。');
  const registryFiles = cluster.registryFiles.map(value => checkedPath(path.resolve(base,value)));
  assert(new Set(registryFiles).size === registryFiles.length, '集群批准登记文件路径重复。');
  return {...cluster,file,configHash,configDir,jenkinsOrigin,nativeEntry,registryFiles};
}

export function requireListedRegistry(scope, registryFile) {
  const file = checkedPath(registryFile);
  assert(scope.registryFiles.includes(file), '指定登记文件未列入 Jenkins 集群批准清单。先由工程维护者确认登记路径。');
  return file;
}

export function readJenkinsScopeRegistries(scope, { validateRegistry, skipFile, allowMissing = false } = {}) {
  const skipped = skipFile === undefined ? undefined : requireListedRegistry(scope,skipFile);
  const entries = [];
  for (const file of scope.registryFiles) {
    if (file === skipped) continue;
    let result;
    try { result = document(file); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (allowMissing) continue;
      throw Error('集群批准清单中的登记还未准备：' + file);
    }
    const {value,sha256} = result;
    assert(value.schemaVersion === 1 && value.kind === 'wl-gate-jenkins-bindings' &&
      canonicalOrigin(value.jenkinsOrigin) === scope.jenkinsOrigin && Array.isArray(value.bindings), '登记文件格式或所属 Jenkins 集群不一致：' + file);
    assert(JSON.stringify(canonicalEntry(value.nativeEntry)) === JSON.stringify(scope.nativeEntry), '登记与集群公共入口不一致：' + file);
    for (const binding of value.bindings) {
      assert(binding && binding.runtimeHash === scope.nativeEntry.runtimeHash, '登记仍引用其他 Gate 运行时：' + file);
    }
    entries.push({file,sha256,registry: validateRegistry ? validateRegistry(value) : value});
  }
  return entries;
}

export function indexRegistryJobs(entries) {
  const jobs = new Map();
  for (const entry of entries) {
    for (const binding of entry.registry.bindings) {
      assert(binding.jobs && typeof binding.jobs === 'object' && !Array.isArray(binding.jobs) &&
        Object.keys(binding.jobs).every(mode => ['check','build'].includes(mode)) && typeof binding.jobs.check === 'string',
      '批准登记缺少明确的检查或构建任务。');
      for (const [mode,job] of Object.entries(binding.jobs)) {
        assert(typeof job === 'string' && job.length <= 250 && JOB.test(job) && !publicJobs.has(job), '批准登记中的业务 Job 全名无效或与公共任务重名。');
        assert(!jobs.has(job), 'Jenkins Job 在批准登记中存在重复，请先核对：' + job);
        jobs.set(job,{...entry,binding,mode});
      }
    }
  }
  return jobs;
}
