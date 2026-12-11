import path from 'node:path';
import os from 'node:os';
import {existsSync,lstatSync,realpathSync,readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {projectPreview} from './项目向导.mjs';
import {validateRegistry} from './安装源.mjs';
import {consoleStyle} from './控制台.mjs';

const parse=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const quit=value=>/^(?:q|退出)$/i.test(value);
const c=()=>consoleStyle({isTTY:process.stdout.isTTY===true});

// A path is data, never shell code. GitLab URLs are deliberately not cloned.
export function resolveLocalProject(value,{cwd=process.cwd(),home=os.homedir(),platform=process.platform}={}){
 let selected=String(value||'').trim();
 if((selected.startsWith('"')&&selected.endsWith('"'))||(selected.startsWith("'")&&selected.endsWith("'")))selected=selected.slice(1,-1);
 if(/^(?:[a-z][\w+.-]*:\/\/|git@|https?:)/i.test(selected)||/^[\w.-]+@[\w.-]+:/.test(selected))throw Error('这是仓库网址，不是本机文件夹。请先在IDE或Git中克隆项目，再复制本机项目根目录；本入口不会自动克隆。');
 if(/^[a-z]:[\\/]|^\\\\/i.test(selected))throw Error(platform==='linux'?'当前为Linux／WSL终端，请填写Linux内克隆目录，例如 /home/你的账号/projects/wl-ui-produce；不能直接填写Windows盘符。':'这是Windows路径；请填写当前电脑上的项目目录。Windows请使用WSL2内的Linux克隆。');
 if(!selected||/[\u0000-\u001f]/.test(selected))throw Error('请填写本机已存在的项目文件夹。');
 if(selected==='~')selected=home;else if(selected.startsWith('~/'))selected=path.join(home,selected.slice(2));
 let absolute=path.resolve(cwd,selected);
 if(!existsSync(absolute))absolute=path.resolve(cwd,selected.replace(/\\([ ()'"\[\]#&])/g,'$1'));
 if(!existsSync(absolute)||!lstatSync(realpathSync(absolute)).isDirectory())throw Error('这个本机文件夹不存在或不是目录。请从IDE复制路径，或直接将文件夹拖入终端；支持空格、引号、~/ 和相对路径。');
 const chosen=realpathSync(absolute),r=spawnSync('git',['-C',chosen,'rev-parse','--show-toplevel'],{encoding:'utf8',timeout:15000,maxBuffer:65536});
 if(r.error||r.status!==0)throw Error('这个文件夹不是Git项目。请先克隆仓库，再选择包含 package.json（前端）或 pom.xml（Java）的项目根目录。');
 return {root:realpathSync(r.stdout.trim()),fromSubdirectory:realpathSync(r.stdout.trim())!==chosen};
}

export function projectRootDefault({settings={},cwd=process.cwd(),map,manifest}={}){
 for(const [value,source] of [[settings.projectRoot,'现场参数'],[cwd,'当前终端项目']]){
  if(!value)continue;
  try{const found=resolveLocalProject(value,{cwd});const preview=projectPreview({projectRoot:found.root,map,manifest});if(!preview.issues.length&&preview.projectKind!=='unknown')return {...found,source};}catch{}
 }
 return null;
}

export async function selectProjectMode({ask,output=console.log}){
 output('\n'+c().bold('Gate项目接入 · 技术经理')+'\n  1 模拟演练：查看前端／Java示例，不安装、不连网\n  2 六步安装预览：逐步查看默认值、填写参考和结果位置（推荐）\n  3 项目操作：首次接入，或查看已接项目的核验、复检、恢复与升级\n  回车默认2；任何引导步骤输入q退出。');
 for(;;){const v=(await ask('请选择 [2]',null,true)).trim();if(quit(v))return null;if(['','1','2','3'].includes(v))return {'1':'simulate','3':'install'}[v]||'preview';output(c().yellow('[请重选] ')+'输入1、2或3；回车先看六步预览。');}
}

export async function selectProjectRoot({ask,initialRoot,settings={},cwd=process.cwd(),kind,map,manifest,allowGeneric=false,output=console.log}){
 if(initialRoot){const found=resolveLocalProject(initialRoot,{cwd});const p=projectPreview({projectRoot:found.root,kind,map,manifest});if(p.issues.length||p.projectKind==='unknown')throw Error(p.issues.join('；')||'项目类型未识别。');if(found.fromSubdirectory)output('[目录识别] 已定位到Git根目录：'+found.root);return {root:found.root};}
 const reference=path.join(os.homedir(),'projects',kind==='backend'?'wl-produce':'wl-ui-produce');
 const fallback=projectRootDefault({settings,cwd,map,manifest});
 output('这里填写本机已克隆的项目文件夹，'+c().bold('不是GitLab仓库网址。'));
 output('获取方式：IDE右键项目根目录复制路径；macOS也可把文件夹拖入终端。');
 output('参考格式：'+reference+'（仅示例，不代表此目录已存在）');
 if(fallback)output('[默认目录] '+fallback.root+'（来自'+fallback.source+'；回车采用）');
 else output(allowGeneric?'[默认] 回车查看通用六步示例；不会安装。':'[默认] 尚未识别到本机项目，请填写真实目录；输入q退出。');
 for(;;){
  const value=(await ask('本机项目目录'+(fallback?' [回车采用默认]':allowGeneric?' [回车看通用示例]':' [需填写]'),null,true)).trim();
  if(quit(value))return {canceled:true};
  if(!value&&!fallback&&allowGeneric)return {root:undefined};
  if(!value&&!fallback){output(c().yellow('[待填写] ')+'还没有项目目录。若只有GitLab网址，请先克隆到本机。');continue;}
  try{
   const found=resolveLocalProject(value||fallback.root,{cwd}),p=projectPreview({projectRoot:found.root,kind,map,manifest});
   if(p.issues.length||p.projectKind==='unknown')throw Error(p.issues.join('；')||'未识别为PC Vue或Java/Maven项目。');
   if(found.fromSubdirectory)output('[目录识别] 你选择了子目录，已定位到Git根：'+found.root);
   output(c().green('[目录有效] ')+found.root);return {root:found.root};
  }catch(e){output(c().yellow('[请重填] ')+e.message);}
 }
}

export function defaultProjectRegistry({settings={},projectRoot,cwd=process.cwd()}={}){
 const choices=[[settings.approvedNpmRegistry,'现场参数']];
 if(projectRoot&&existsSync(path.join(projectRoot,'quality/workspace.json'))){try{choices.push([parse(path.join(projectRoot,'quality/workspace.json')).registry,'项目已登记源']);}catch{}}
 for(const [value,source] of choices){try{if(value)return {registry:validateRegistry(value),source};}catch{}}
 const r=spawnSync('npm',['config','get','registry'],{cwd:projectRoot||cwd,encoding:'utf8',timeout:10000,maxBuffer:65536});
 if(!r.error&&r.status===0)choices.push([r.stdout.trim(),'当前npm配置']);
 for(const [value,source] of choices){try{if(value)return {registry:validateRegistry(value),source};}catch{}}
 return {registry:'https://registry.npmjs.org/',source:'npm官方参考源（当前配置未提供可用HTTPS源）'};
}

export async function selectProjectRegistry({ask,settings={},projectRoot,current,output=console.log}){
 const preferred=current?{registry:current,source:'本次预览选择'}:defaultProjectRegistry({settings,projectRoot});
 output('[默认安装源] '+preferred.registry+'（'+preferred.source+'）');
 output('回车采用默认；如需内网源，填写运维提供的HTTPS地址。不要填写账号或Token。');
 output('内网格式参考：https://npm.example.com/repository/npm-group/（仅格式示例，不可直接使用）');
 for(;;){
  const value=(await ask('安装源 [回车采用默认；q退出]',null,true)).trim();if(quit(value))return {canceled:true};
  try{return {registry:validateRegistry(value||preferred.registry)};}catch{output(c().yellow('[请重填] ')+'请输入无账号、Token、查询参数的HTTPS源地址；回车采用上方默认值。');}
 }
}

async function navigation(ask,output,last){
 for(;;){const v=(await ask(last?'回车完成预览；p上一步；q退出':'回车下一步；p上一步；q退出',null,true)).trim().toLowerCase();if(quit(v))return 'quit';if(v==='p')return 'back';if(v===''||v==='n')return 'next';output('[请重选] 回车继续，p返回，q退出。');}
}
function managerReference(p){
 if(!p.root)return '前端读取package.json的固定包管理器；Java按pom.xml核对JDK／Maven。';
 if(p.projectKind==='backend')return 'Java：按项目pom.xml及组织批准版本准备JDK／Maven；另需Python 3.10+。';
 try{const pkg=parse(path.join(p.root,'package.json'));return '项目固定包管理器：'+(pkg.packageManager||'尚未声明，实际安装前须核对；不自动追随最新版。');}catch{return '包管理器尚未读取；实际安装前须核对。';}
}

export async function guidedProjectPreview({ask,settings={},initialRoot,kind,map,manifest,cwd=process.cwd(),output=console.log}){
 let p,registry,step=0;
 while(step<6){
  output('\n'+c().bold('━━━━━━━━ 安装预览 '+(step+1)+'/6 · 已确认查看 '+step+'/6 ━━━━━━━━'));
  if(step===0){
   const chosen=await selectProjectRoot({ask,initialRoot,settings:{...settings,projectRoot:p?.root||settings.projectRoot},cwd,kind,map,manifest,allowGeneric:true,output});if(chosen.canceled)return {canceled:true};
   p=projectPreview({projectRoot:chosen.root,kind,map,manifest});
   output('项目：'+p.projectName+'｜'+({frontend:'PC前端',backend:'Java / Maven',unknown:'通用示例，尚未选择真实项目'}[p.projectKind]));
   if(p.root)output('本机 Git 根：'+p.root+'\n当前 Git 引用：'+(p.gitRef||'待确认'));
   output('环境参考：Node 22.13+（22系列）或24+、Git、npm；当前Node '+process.version+'。');output(managerReference(p));
  }else if(step===1){
   const chosen=await selectProjectRegistry({ask,settings,projectRoot:p.root,current:registry,output});if(chosen.canceled)return {canceled:true};registry=chosen.registry;
   output('本次参考源：'+registry+'；预览不联网验证、不保存配置。实际安装会先检查连通性和固定产物。');
  }else if(step===2){
   output('默认：复用版本与摘要一致的Gate；首次才安装固定快照。');output('固定版本：'+p.packages.map(v=>v.name+'@'+v.version).join('、'));
   output('工具目录：'+(p.projectKind==='backend'?'项目根/quality-tools/node_modules/@agile-team/':p.projectKind==='frontend'?'项目根/node_modules/@agile-team/':'前端在node_modules/；Java在quality-tools/node_modules/'));
   output('无需填写包版本；本预览不会下载工具。');
  }else if(step===3){
   if(p.projectKind==='frontend')output('默认：前端跳过Java分析器，不需要填写Java参数。');
   else{const lock=manifest.packages.find(v=>v.role==='java')?.lockSha256;const javaHome=settings.javaScanHome||process.env.WL_JAVA_SCAN_HOME||path.join(process.env.WL_QUALITY_CACHE||path.join(os.homedir(),'.cache/wl-quality'),'java',lock||'固定分发摘要');output('Java默认复用已核验缓存。首次准备时，把固定离线附件放在解压目录旁。');output('缓存参考：'+javaHome);output('已有匹配缓存将复用；非Java项目跳过。JDK／Maven使用项目批准版本。');for(const note of p.notes)output('[范围确认] '+note);}
  }else if(step===4){
   output('默认：先看文件／依赖／Hook差异，每一阶段确认后才应用；不覆盖未知自定义Hook。');
   output('Hook参考：前端新项目为.githooks/；Java新项目为scripts/quality/git-hooks/，保留BD原件。已有项目按批准清单核对。');
   output('配置参考：quality/workspace.json、quality/policy.yml；Java另审阅quality-tools/和Maven质量profile。');
   output('本步骤没有写入任何文件；实际安装中的确认，不能用本次预览代替。');
  }else{
   output('默认：真实验证Hook并执行首扫；有问题列原因，修复后复检，不把安装完成当质量通过。');
   for(const [label,relative] of p.locations)output('  '+label+'：'+relative);
   output('Java报告也在项目根quality-reports/，不在quality-tools/里。');
  }
  const go=await navigation(ask,output,step===5);if(go==='quit')return {canceled:true};if(go==='back'){step=Math.max(0,step-1);continue;}step++;
 }
 output('\n'+c().green('[预览完成] 6/6 · 100%')+'；安装0项，修改项目0项。');
 output('选择目录：'+(p.root||'未选择，仅通用示例')+'；参考源：'+registry);
 output('继续请重新运行同一入口，选择3 打开项目操作。');
 return {...p,guided:true,previewStepsCompleted:6,selectedRegistry:registry,executed:false,networkUsed:false,projectModified:false};
}
