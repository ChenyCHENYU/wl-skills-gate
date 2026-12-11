import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveJavaArchive } from '../_执行器/Java离线附件.mjs';

const name='analyzer.zip', contents=Buffer.from('fixture zip bytes');
const asset={path:`安装包/${name}`,sha256:createHash('sha256').update(contents).digest('hex')};

function locations(t) {
  const parent=mkdtempSync(path.join(realpathSync(os.tmpdir()),'gate-attachment-'));
  t.after(()=>rmSync(parent,{recursive:true,force:true}));
  const root=path.join(parent,'project delivery');
  mkdirSync(path.join(root,'安装包'),{recursive:true});
  return { parent, root };
}

test('共享附件、旧包内附件和批准路径使用相同固定摘要', t=>{
  const {parent,root}=locations(t);
  const adjacent=path.join(parent,name);
  writeFileSync(adjacent,contents);
  assert.equal(resolveJavaArchive({root,asset}),adjacent);
  const bundled=path.join(root,asset.path);
  writeFileSync(bundled,contents);
  assert.equal(resolveJavaArchive({root,asset}),bundled);
  const explicit=path.join(parent,'批准目录名.zip');
  writeFileSync(explicit,contents);
  assert.equal(resolveJavaArchive({root,asset,settings:{javaAnalyzerArchive:explicit}}),explicit);
});

test('缺失、摘要变化和相对配置在可读的提示中区分', t=>{
  const {parent,root}=locations(t);
  assert.throws(()=>resolveJavaArchive({root,asset}),/未找到 Java 离线附件.*放在接入包解压目录旁/);
  assert.throws(()=>resolveJavaArchive({root,asset,settings:{javaAnalyzerArchive:name}}),/绝对路径/);
  writeFileSync(path.join(parent,name),'unexpected bytes');
  assert.throws(()=>resolveJavaArchive({root,asset}),/固定摘要不符/);
});
