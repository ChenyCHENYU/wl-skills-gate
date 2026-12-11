import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {fixture,put} from '../test-support/jenkins-fixture.mjs';
import {planJenkinsBinding,applyJenkinsBinding} from '../../lib/jenkins-integration.js';
import {planJenkinsInstallation,applyJenkinsInstallation} from '../../lib/jenkins-installation.js';
import {resolveJenkinsContext} from '../../lib/jenkins-cluster.js';

function installed(f) {
  const configDir=path.join(f.base,'config');
  const registryFiles=['main.json','secondary.json'].map(file=>path.join(configDir,file));
  const options={configDir,registryFiles,prefix:path.join(f.base,'install'),jenkinsOrigin:f.seed.jenkinsOrigin,
    centralAgentLabel:'central',reviewSignerAgentLabel:'signer'};
  const plan=planJenkinsInstallation(options);
  const result=applyJenkinsInstallation({...options,confirm:true,planHash:plan.planHash});
  return {configDir,registryFiles,clusterFile:result.clusterFile};
}

function firstSeed(f) {
  return put(f.base,'first-seed.json',{...f.seed,binding:{...f.seed.binding,id:'first',jobs:{check:'produce/PRIMARY'}}});
}

async function write(options) {
  const preview=planJenkinsBinding(options);
  return applyJenkinsBinding({...options,confirm:true,planHash:preview.planHash});
}

test('报名只向已批准登记写入，第二份合法登记的 Job 可按全名路由', async t=>{
  const f=fixture(t);
  const {configDir,registryFiles,clusterFile}=installed(f);
  const args={...f.options,clusterFile};
  const unlisted=path.join(configDir,'unlisted.json');
  assert.throws(()=>planJenkinsBinding({...args,registryFile:unlisted}),/未列入.*批准清单/);
  assert.equal(existsSync(unlisted),false);
  await write({...args,seedFile:firstSeed(f),registryFile:registryFiles[0]});
  await write({...args,registryFile:registryFiles[1]});
  const route=await resolveJenkinsContext({configFile:clusterFile,env:f.environment('CHECK'),verifyEntry:true});
  assert.equal(route.registry,registryFiles[1]);
  await assert.rejects(resolveJenkinsContext({configFile:clusterFile,env:f.environment('UNLISTED')}),/必须唯一登记/);
});

test('跨登记重名的 Job 拒绝写入，邻接登记变化后旧计划失效', async t=>{
  const f=fixture(t);
  const {configDir,registryFiles,clusterFile}=installed(f);
  const args={...f.options,clusterFile};
  const main={...args,seedFile:firstSeed(f),registryFile:registryFiles[0]};
  const second={...args,registryFile:registryFiles[1]};
  await write(main);
  const old=planJenkinsBinding(second);
  const earlier=JSON.parse(readFileSync(registryFiles[0],'utf8'));
  earlier.bindings[0].jobs.check='produce/OTHER';
  put(configDir,'main.json',earlier);
  await assert.rejects(applyJenkinsBinding({...second,confirm:true,planHash:old.planHash}),/重新预览/);
  assert.equal(existsSync(registryFiles[1]),false);
  earlier.bindings[0].jobs.check='produce/CHECK';
  put(configDir,'main.json',earlier);
  const prior=readFileSync(registryFiles[0]);
  assert.throws(()=>planJenkinsBinding(second),/Jenkins Job.*重复/);
  assert.equal(existsSync(registryFiles[1]),false);
  assert.deepEqual(readFileSync(registryFiles[0]),prior);
});
