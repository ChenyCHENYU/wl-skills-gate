import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

function fileDigest(file) {
  const fd = openSync(file, 'r');
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (let size; (size = readSync(fd, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, size));
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

export function resolveJavaArchive({ root, asset, settings = {} }) {
  if (!asset || !/^[a-f0-9]{64}$/.test(asset.sha256 || '') || !/^安装包\/[^/\\]+\.zip$/.test(asset.path || '')) {
    throw Error('交付清单缺少合法的 Java 离线附件及固定摘要。');
  }
  const name = path.basename(asset.path);
  const explicit = settings.javaAnalyzerArchive;
  if (explicit && !path.isAbsolute(explicit)) throw Error('现场参数 javaAnalyzerArchive 请填写 Java 离线附件的本机绝对路径。');
  const candidates = explicit ? [explicit] : [path.join(root, asset.path), path.join(root, name), path.join(path.dirname(root), name)];
  for (const file of candidates) {
    let metadata;
    try { metadata = lstatSync(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!metadata.isFile() || fileDigest(file) !== asset.sha256) {
      throw Error(`Java 离线附件与固定摘要不符：${file}。请用同一发布清单中的原附件。`);
    }
    return file;
  }
  throw Error(`未找到 Java 离线附件 ${name}。将附件 ZIP 原文件放在接入包解压目录旁，或在现场参数填写 javaAnalyzerArchive。`);
}

export function preflightJavaDistribution({ root, asset, settings = {}, env = process.env }) {
  if (!/^[a-f0-9]{64}$/.test(asset?.lockSha256 || '')) throw Error('交付清单缺少 Java 分析器固定版本摘要。');
  const explicit = settings.javaScanHome || env.WL_JAVA_SCAN_HOME;
  const base = path.resolve(explicit || path.join(env.WL_QUALITY_CACHE || path.join(os.homedir(), '.cache/wl-quality'), 'java', asset.lockSha256));
  const staged = path.join(base, '.wl-releases', asset.lockSha256);
  const cache = explicit && existsSync(staged) ? staged : base;
  if (!existsSync(cache)) return '首次安装附件已核验 · ' + resolveJavaArchive({root, asset, settings});

  const verifier = path.join(root, '核验工具', 'scripts', 'java-distribution.py');
  const lock = path.join(root, '核验工具', 'assets', 'java-reference.lock.json');
  if (fileDigest(lock) !== asset.lockSha256) throw Error('交付核验工具与固定 Java 版本不匹配，请重新解压同一批次包。');
  const check = spawnSync('python3', [verifier, 'verify', '--directory', cache], {encoding:'utf8', timeout:240000, env});
  if (check.error || check.status !== 0) {
    throw Error('Java 固定缓存未通过核验：' + cache + '。保留原目录，选择已核验缓存，或指定新的空路径并准备固定离线附件。');
  }
  return '已有固定缓存已核验 · ' + cache;
}
