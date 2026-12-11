import path from 'node:path';
import {existsSync,readFileSync,lstatSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {resolveJavaArchive} from './Java离线附件.mjs';
const digest=b=>createHash('sha256').update(b).digest('hex');
export async function prepareJavaForUpdate({root,manifest,settings,gateHome,previousInstallation,mode,projectRoot,runProgress,env=process.env}){
 const archive=manifest.packages.find(p=>p.role==='java');
 const backend=mode==='jenkins'||projectRoot&&JSON.parse(readFileSync(path.join(projectRoot,'quality/workspace.json'))).projectKind==='backend';
 if(!archive||!backend||mode==='jenkins'&&settings.prepareJavaAnalyzer===false)return {status:'skipped'};
 const api=await import(pathToFileURL(path.join(gateHome,'lib/java-distribution.js'))),lock=api.javaReferenceLock();
 const previousHome=previousInstallation?.gateHome;
 let oldApi;
 if(previousHome&&existsSync(path.join(previousHome,'lib/java-distribution.js'))){oldApi=await import(pathToFileURL(path.join(previousHome,'lib/java-distribution.js')));oldApi.javaReferenceLock();}
 const explicit=settings.javaScanHome||env.WL_JAVA_SCAN_HOME;
 const defaultHome=api.javaDistributionHome({...env,WL_JAVA_SCAN_HOME:undefined});
 const baseHome=path.resolve(explicit||previousInstallation?.javaScanRoot||(mode==='project'?defaultHome:oldApi?.javaDistributionHome({...env,WL_JAVA_SCAN_HOME:undefined})||defaultHome));
 const legacy=oldApi?oldApi.javaDistributionHome({...env,WL_JAVA_SCAN_HOME:baseHome}):baseHome;
 const changed=oldApi&&oldApi.JAVA_REFERENCE_VERSION!==api.JAVA_REFERENCE_VERSION;
 let target=api.javaDistributionHome({...env,WL_JAVA_SCAN_HOME:baseHome});
 const alreadyCurrent=existsSync(legacy)&&lock.files.every(row=>{try{const b=readFileSync(path.join(legacy,row.path));return b.length===row.bytes&&digest(b)===row.sha256;}catch{return false;}});
 if(changed&&existsSync(baseHome)&&baseHome!==defaultHome&&!alreadyCurrent){
  target=path.join(baseHome,'.wl-releases',api.JAVA_REFERENCE_VERSION.split(':')[1]);
  if(!existsSync(target)){
   const check=await runProgress('python3',[path.join(previousHome,'scripts/java-distribution.py'),'verify','--directory',legacy],{env,cwd:root,label:'核验保留的原分析器快照',timeoutMs:240000});
   if(check.status!==0)throw Error('原分析器快照已漂移，未更新；恢复原固定分发后重跑增量入口。');
  }
 }
 const reused=existsSync(target),prepareDefault=!explicit&&defaultHome!==target;
 const approved=!reused||prepareDefault&&!existsSync(defaultHome)?resolveJavaArchive({root,asset:archive,settings}):undefined;
 if(reused&&(!lstatSync(target).isDirectory()||lstatSync(target).isSymbolicLink()))throw Error('分析器快照须为普通受控目录。');
 const result=await runProgress('python3',[path.join(gateHome,'scripts/java-distribution.py'),reused?'verify':'install','--directory',target,...(reused?[]:['--archive',approved])],{env,cwd:root,label:reused?'核验当前固定分析器':'仅准备新分析器快照，保留旧版本',timeoutMs:240000});
 if(result.status!==0)throw Error('新分析器未核验通过，未切换Gate；修复后重跑同一增量入口。');
 // Also prepare the version's default cache for nodes/hooks without a legacy
 // explicit HOME. Both paths are immutable and checked against the same lock.
 if(prepareDefault){
  const ready=existsSync(defaultHome),fallback=await runProgress('python3',[path.join(gateHome,'scripts/java-distribution.py'),ready?'verify':'install','--directory',defaultHome,...(ready?[]:['--archive',approved])],{env,cwd:root,label:'核验无自定义路径时的固定分析器',timeoutMs:240000});
  if(fallback.status!==0)throw Error('默认分析器快照未准备完成，未切换Gate；同入口可继续。');
 }
 return {status:reused?'verified':'prepared',home:target,baseHome,defaultHome,version:api.JAVA_REFERENCE_VERSION,previousHome:legacy,previousRetained:true,archiveSha256:archive.sha256};
}
