import path from 'node:path';
import { preflightJavaDistribution } from './Java离线附件.mjs';
import os from 'node:os';
import {accessSync,constants,existsSync,lstatSync,readFileSync,realpathSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const supported=new Set(['linux','darwin']);
export function executionAccount(userInfo=os.userInfo,getuid=process.getuid){try{return userInfo().username||('uid:'+getuid?.());}catch{return typeof getuid==='function'?'uid:'+getuid():'unknown';}}
export function supportedHost(platform=process.platform){
 if(!supported.has(platform))throw Error('当前执行环境'+platform+'不支持本包POSIX执行链。Windows请在WSL2内重新克隆项目，使用Linux版Node/npm/Git/Python；Jenkins接入包在实际Linux执行节点运行。Git Bash不能替代WSL2。');
}
function writable(target,label,{noSymlinks=false,directory=true}={}){
 if(typeof target!=='string'||!path.isAbsolute(target)||/[\u0000-\u001f]/.test(target))throw Error(label+'必须填写当前执行环境的绝对路径；不要填~、相对路径或Windows盘符。');
 if(noSymlinks){if(/[\u0000-\u001f'"`$\\]/.test(target))throw Error(label+'含受控路径不支持的字符');let current=path.parse(target).root;for(const part of target.slice(current.length).split(path.sep)){current=path.join(current,part);try{if(lstatSync(current).isSymbolicLink())throw Error(label+'含符号链接：'+current+'；填写实际路径。');}catch(e){if(e.code!=='ENOENT')throw e;}}}
 let ancestor=target;while(!existsSync(ancestor)){const parent=path.dirname(ancestor);if(parent===ancestor)throw Error(label+'找不到有效父目录');ancestor=parent;}
 const stat=lstatSync(ancestor);
 if((ancestor!==target||directory)&&!stat.isDirectory())throw Error(label+'的父路径不是目录：'+ancestor);
 try{accessSync(ancestor,constants.W_OK|(stat.isDirectory()?constants.X_OK:0));}catch{throw Error(label+'不可写：'+ancestor+'；由实际执行账号使用已授权目录后重跑，不要混用root与Jenkins账号。');}
}
function executable(name,args,validate){
 const r=spawnSync(name,args,{encoding:'utf8',timeout:15000,maxBuffer:256*1024,env:process.env});
 if(r.error||r.status!==0)throw Error(name+'无法运行'+(r.error?.code?'（'+r.error.code+'）':'')+'；在当前执行账号的PATH准备对应命令，检查权限／CPU架构／系统兼容性。');
 const output=r.stdout.trim();if(validate&&!validate(output))throw Error(name+'版本不符合要求（'+output.slice(0,100)+'）');return output.split('\n')[0];
}
export function preflight({root,action,settings,prefix,projectRoot,showChecks=false}){
 supportedHost();const errors=[],checks=[];
 const check=(id,fn)=>{try{checks.push({id,status:'passed',detail:fn()||'可用'});}catch(e){errors.push({id,reason:e.message});}};
 check('现场参数',()=>{const keys=['installPrefix','javaScanHome','javaAnalyzerArchive','approvedNpmRegistry','jenkinsRegistryFile','centralConfigDir','centralAgentLabel','reviewSignerAgentLabel','jenkinsOrigin','projectRoot','prepareJavaAnalyzer','registrationFile'];if(!settings||typeof settings!=='object'||Array.isArray(settings)||Object.entries(settings).some(([k,v])=>!keys.includes(k)||(k==='prepareJavaAnalyzer'?typeof v!=='boolean':typeof v!=='string')))throw Error('现场参数.json含未知字段或字段类型不对；路径填写字符串，prepareJavaAnalyzer填写true或false。');if(action==='connect'){const u=new URL(settings.jenkinsOrigin);if(u.protocol!=='https:'||u.pathname!=='/'||u.username||u.password||u.search||u.hash)throw Error('jenkinsOrigin须为实际Jenkins的HTTPS根地址');if(![settings.centralAgentLabel,settings.reviewSignerAgentLabel].every(v=>/^[A-Za-z0-9_.-]{1,100}$/.test(v||'')))throw Error('填写实际中央与独立签发节点标签；仅字母数字及_.-');if(!path.isAbsolute(settings.jenkinsRegistryFile||'')||path.dirname(settings.jenkinsRegistryFile)!==path.resolve(settings.centralConfigDir||'.'))throw Error('jenkinsRegistryFile须位于centralConfigDir内，填写同一节点的绝对路径');}return '字段与类型有效';});
 check('POSIX shell',()=>executable('/bin/sh',['-c',':']));
 check('Git',()=>executable('git',['--version']));
 if(action!=='register')check('npm',()=>executable('npm',['--version'],v=>/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(v)));
 let backend=false;
 if(action==='project'){
  check('项目目录',()=>{if(typeof projectRoot!=='string'||!path.isAbsolute(projectRoot)||!existsSync(projectRoot)||!lstatSync(projectRoot).isDirectory())throw Error('projectRoot须为当前环境中存在的项目Git绝对目录；Windows路径不能直接用于WSL。');const git=spawnSync('git',['-C',projectRoot,'rev-parse','--show-toplevel'],{encoding:'utf8',timeout:15000});if(git.error||git.status!==0||realpathSync(git.stdout.trim())!==realpathSync(projectRoot))throw Error('projectRoot须为项目实际Git根目录；不要指向聚合根或子目录');if(!existsSync(path.join(projectRoot,'pom.xml'))&&!existsSync(path.join(projectRoot,'package.json')))throw Error('项目根缺少pom.xml或package.json，不能确定接入范围');const manifest=path.join(projectRoot,'quality/workspace.json');backend=existsSync(manifest)?JSON.parse(readFileSync(manifest,'utf8')).projectKind==='backend':existsSync(path.join(projectRoot,'pom.xml'));writable(projectRoot,'项目目录');return projectRoot;});
 }
 if(action==='connect'||backend)check('Python 3.10+',()=>executable('python3',['-c','import sys; print(".".join(map(str,sys.version_info[:3])))'],v=>/^3\.\d+\.\d+$/.test(v)&&Number(v.split('.')[1])>=10));
 check('交付目录权限',()=>{writable(root,'交付目录');for(const rel of ['执行回执','执行回执/运行','执行回执/最近','执行回执/恢复'])if(existsSync(path.join(root,rel)))writable(path.join(root,rel),'交付输出'+rel);return root;});
 if(action!=='register')check('安装目录权限',()=>{writable(prefix,'installPrefix',{noSymlinks:true});return prefix;});
 if(action!=='project')check('中央目录权限',()=>{writable(settings.centralConfigDir,'centralConfigDir',{noSymlinks:true});return settings.centralConfigDir;});
 if((action==='connect'&&settings.prepareJavaAnalyzer!==false)||backend)check('Java缓存权限',()=>{const dest=settings.javaScanHome||process.env.WL_JAVA_SCAN_HOME||path.join(process.env.WL_QUALITY_CACHE||path.join(os.homedir(),'.cache/wl-quality'),'java');writable(dest,'Java分析器缓存');return dest;});
 if((action==='connect'&&settings.prepareJavaAnalyzer!==false)||backend){
  check('Java 固定分析器',()=>{
   const manifest=JSON.parse(readFileSync(path.join(root,'交付清单.json'),'utf8'));
   return preflightJavaDistribution({root,asset:manifest.packages.find(item=>item.role==='java'),settings});
  });
 }
 const result={platform:process.platform,arch:process.arch,user:executionAccount(),uid:process.getuid?.(),node:process.version,nodeExecutable:process.execPath,checks,errors,installationStarted:false};
 console.log('[环境] '+result.platform+'/'+result.arch+'｜账号 '+result.user+'｜Node '+result.node);
 if(showChecks)for(const item of checks)console.log('[通过] '+item.id+' · '+item.detail);
 for(const e of errors)console.error('[待处理] '+e.id+'：'+e.reason);
 if(errors.length)throw Error('环境预检'+errors.length+'项未通过；尚未开始安装或接入，处理后重跑同一编号脚本。');
 console.log('[环境] 依赖与目录权限通过；使用当前账号执行，不自动提权。');return result;
}
