import path from 'node:path';
import {readFileSync} from 'node:fs';
import {controlledPath} from './control-store.js';
import {GATE_ROOT,GATE_VERSION,gateRuntimeHash,validateJenkinsRegistry,digest,inside} from './jenkins-integration.js';
import {jobPath} from './jenkins-fleet-client.js';
import {readJenkinsRegistryScope,readJenkinsScopeRegistries,indexRegistryJobs} from './jenkins-registry-scope.js';
const assert=(ok,m)=>{if(!ok)throw Error(m);};
export const MAINTENANCE_JOBS={node:'wl-quality-doctor',verify:'wl-quality-verify',automation:'wl-quality-central',review:'wl-quality-review',fleet:'wl-quality-fleet'};
export const defaultClusterFile=env=>env.WL_QUALITY_CLUSTER_CONFIG||'/srv/wl-quality/config/jenkins-cluster.json';
export function loadJenkinsCluster(file){
 const c=readJenkinsRegistryScope(file);
 if(c.nodeBinDir!==undefined){assert(typeof c.nodeBinDir==='string'&&path.isAbsolute(c.nodeBinDir)&&!/[\u0000-\u001f'"`$\\]/.test(c.nodeBinDir),'Node目录须为受控绝对路径');c.nodeBinDir=controlledPath(c.nodeBinDir);}
 assert(c.agents&&Object.keys(c.agents).every(k=>['central','review'].includes(k))&&['central','review'].every(k=>/^[A-Za-z0-9_.-]{1,100}$/.test(c.agents[k]||'')),'需要明确的中央和独立签发节点标签');
 for(const f of [c.file,c.configDir,c.nativeEntry.loaderFile,...c.registryFiles])assert(!process.env.WORKSPACE||!inside(path.resolve(process.env.WORKSPACE),f),'集群配置和批准登记须位于业务工作区外');return c;
}
export async function resolveJenkinsContext({role='auto',configFile=defaultClusterFile(process.env),env=process.env,verifyEntry=false}={}){
 const c=loadJenkinsCluster(configFile);assert(env.JENKINS_URL===c.jenkinsOrigin&&/^[1-9][0-9]*$/.test(env.BUILD_NUMBER||'')&&env.JOB_NAME,'需要当前批准Jenkins及真实运行编号');assert(env.BUILD_URL===new URL(jobPath(env.JOB_NAME)+env.BUILD_NUMBER+'/',c.jenkinsOrigin).href,'当前运行地址与集群/Job不匹配');
 const actualRole=Object.entries(MAINTENANCE_JOBS).find(([,job])=>job===env.JOB_NAME)?.[0]||'job';if(role==='auto')role=actualRole;assert(role===actualRole,'当前Job不是该受控入口，不能借公共方法取得另一类节点或凭据');
 let registryFile=c.registryFiles[0],agentLabel=role==='review'?c.agents.review:c.agents.central,gateRoot=GATE_ROOT;
 if(role==='job'){
  const entries=readJenkinsScopeRegistries(c,{validateRegistry:validateJenkinsRegistry});
  const selected=indexRegistryJobs(entries).get(env.JOB_NAME);
  assert(selected,'当前Job必须唯一登记，不按名称猜测项目或分支');
  ({file:registryFile,registry:{agentLabel,gateRoot}}=selected);
  assert(selected.binding.runtimeHash===gateRuntimeHash(),'跨节点包字节不一致，不能路由到另一套规则');
 }
 if(verifyEntry){assert(c.nativeEntry.runtimeHash===gateRuntimeHash(),'Gate运行时与批准公共入口不一致');assert(digest(readFileSync(controlledPath(c.nativeEntry.loaderFile)))===c.nativeEntry.loaderHash,'服务器公共入口被修改，停止执行');}
 return {schemaVersion:1,kind:'wl-quality-jenkins-context',role,agentLabel,gateRoot,nodeBinDir:c.nodeBinDir||path.dirname(process.execPath),registry:registryFile,configDir:c.configDir,clusterFile:c.file,jenkinsOrigin:c.jenkinsOrigin,nativeEntry:c.nativeEntry,entryVerified:verifyEntry,gateVersion:GATE_VERSION,runtimeHash:gateRuntimeHash(),clusterHash:c.configHash,qualityPassed:false,buildAuthorized:false};
}
