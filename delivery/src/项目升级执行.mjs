import path from 'node:path';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {fixedRuntimeFingerprint} from './Gate快照.mjs';
import {assertProjectCheckout} from './增量升级.mjs';

// The parent keeps its progress timer and cancellation handler active while
// native installers and scanners run synchronously in this child process.
try{
 const input=JSON.parse(process.argv[2]),{projectRoot,gateHome,runtimeFingerprint,protectedPaths}=input;
 if(!path.isAbsolute(projectRoot)||!path.isAbsolute(gateHome)||!Array.isArray(protectedPaths)||fixedRuntimeFingerprint(gateHome)!==runtimeFingerprint)throw Error('原生升级输入或目标运行时摘要无效');
 const verifyCheckout=()=>assertProjectCheckout({mode:'project',destination:projectRoot,projectCheckout:input.projectCheckout},{exactHead:true});
 verifyCheckout();
 const workspace=JSON.parse(readFileSync(path.join(projectRoot,'quality/workspace.json'),'utf8'));
 const {runProjectSetup}=await import(pathToFileURL(path.join(gateHome,'lib/setup.js')));
 const result=await runProjectSetup({root:projectRoot,kind:workspace.projectKind,registry:workspace.registry,allowDependencyUpdates:true,
  onPlan:async({plan,summary,planFile})=>{verifyCheckout();process.stderr.write('  原生阶段：'+summary.phase+'；计划 '+planFile+'\n');return !(plan.hardConflicts?.length||summary.blockers?.length)&&!summary.files.some(f=>protectedPaths.includes(f.path));},
  onProgress:p=>process.stderr.write('  版本迁移：'+(p.phase||p.action)+'\n')});
 process.stdout.write(JSON.stringify(result));
}catch(error){process.stderr.write('[原生升级未完成] '+error.message+'\n');process.exitCode=2;}
