import path from 'node:path';
import {existsSync,readdirSync,lstatSync,realpathSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const DEST='scripts/quality/git-hooks';
function git(root,args,optional=false){const r=spawnSync('git',['-C',root,...args],{encoding:'utf8',timeout:15000});if(r.error||r.status!==0&&!optional)throw Error('Java Hook接线失败：git '+args.join(' '));return r.status===0?r.stdout.trim():null;}
export async function prepareJavaHooks({root,ask,save,output=console.log}){
 root=realpathSync(root);const current=git(root,['config','--path','--get','core.hooksPath'],true);
 if(current){
  if(current.replaceAll(path.sep,'/').replace(/\/$/,'')==='.githooks'){
   const target=path.join(root,'.githooks/commit-msg');
   if(existsSync(target))output('[Java Hook] 保留已有.githooks；若BD报告冲突，不强制覆盖，请先核对现有Hook归属。');
  }
  return {status:'existing-path-preserved',before:current,after:current,changed:false};
 }
 const gitDir=git(root,['rev-parse','--absolute-git-dir']),hooks=path.join(gitDir,'hooks');
 if(existsSync(hooks)&&readdirSync(hooks).some(n=>!n.endsWith('.sample')&&(lstatSync(path.join(hooks,n)).isFile()||lstatSync(path.join(hooks,n)).isSymbolicLink())))throw Error('Java项目默认.git/hooks中有自定义脚本；未改路径。工程维护者先核对并批准合并，避免绕开原有Hook。');
 let dir=root;for(const part of DEST.split('/')){dir=path.join(dir,part);try{if(lstatSync(dir).isSymbolicLink())throw Error('Java Hook目录含符号链接；未修改路径');}catch(e){if(e.code!=='ENOENT')throw e;}}
 output('\n[Java接线预览] Gate与BD分别维护自己的Hook，避免首装冲突。');
 output('  Git根：'+root+'\n  Git本机配置：core.hooksPath 未设置 → '+DEST+'\n  Gate门禁：'+DEST+'/\n  BD配套：.githooks/commit-msg\n  不修改已有业务脚本；Hook是否有效，后续用真实首扫验证。');
 if(await ask('输入1确认本机Java Hook接线（回车取消）',null,true)!=='1')return {status:'canceled',changed:false};
 git(root,['config','--local','core.hooksPath',DEST]);if(git(root,['config','--local','--get','core.hooksPath'])!==DEST)throw Error('Java Hook路径写入后回读不一致');
 const result={status:'java-hook-path-prepared',root,before:null,after:DEST,changed:true,hookExecutionValidated:false};save?.('Java接线.json',result);return result;
}
export function rollbackEmptyJavaHooks(root,prepared){
 if(!prepared?.changed||['pre-push','commit-msg'].some(n=>existsSync(path.join(root,DEST,n))))return false;
 if(git(root,['config','--local','--get','core.hooksPath'],true)!==DEST)return false;
 git(root,['config','--local','--unset','core.hooksPath']);return true;
}
