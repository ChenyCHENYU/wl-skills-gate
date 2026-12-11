import {spawnSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
export function validateRegistry(value){
 const u=new URL(String(value).trim());if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash)throw Error('安装源须为不含账号、Token或查询参数的HTTPS地址；认证和内网CA使用当前账号的npm配置。');return u.href.endsWith('/')?u.href:u.href+'/';
}
export async function chooseRegistry({root,settings,settingsFile,ask,runProgress,progressFile,preferred}){
 let registry=preferred||settings.approvedNpmRegistry,selected=false;
 if(!registry){
  const actual=spawnSync('npm',['config','get','registry'],{cwd:root,encoding:'utf8',timeout:10000,maxBuffer:65536});
  if(actual.error||actual.status!==0)throw Error('无法读取当前npm源；在现场参数.json填写approvedNpmRegistry后重跑。');
  const current=validateRegistry(actual.stdout.trim());
  if(process.stdin.isTTY){console.log('[安装源] 当前npm源：'+current);registry=await ask('安装源：回车沿用当前，或输入内网HTTPS地址',undefined,true)||current;selected=true;}
  else registry=current;
 }
 registry=validateRegistry(registry);console.log('[安装源] '+registry+'｜仅用于本次接入，不修改系统npm配置');
 const result=await runProgress('npm',['view','eslint@10.3.0','version','--json','--registry',registry,'--fetch-retries=0','--fetch-timeout=15000','--loglevel=error'],{cwd:root,label:'检查安装源连通性及固定依赖',timeoutMs:25000,captureStdout:true,progressFile});
 if([129,130,143].includes(result.status)){const e=Error('安装源检查已取消，未开始Gate安装。');e.exitCode=result.status;throw e;}
 let version;try{version=JSON.parse(result.stdout);}catch{}
 if(result.status!==0||version!=='10.3.0')throw Error('安装源检查未通过，尚未开始Gate安装；检查地址、DNS/代理、认证、内网CA及固定依赖镜像。重新运行可选择其他源；自动执行请填写approvedNpmRegistry。');
 if(selected){settings.approvedNpmRegistry=registry;writeFileSync(settingsFile,JSON.stringify(settings,null,2)+'\n',{mode:0o600});console.log('[安装源] 已记入现场参数.json，下次复用；只读探测成功不代表全部依赖均已缓存。');}
 return registry;
}
