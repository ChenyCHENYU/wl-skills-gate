// Installation orchestration only. Quality rules, common jobs and notices remain in Gate.
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline/promises';
import {Writable} from 'node:stream';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {consoleStyle,plainText} from './控制台.mjs';
import {prepareJenkinsCanonicalUrl,prepareDoctorParameters} from './Jenkins接线准备.mjs';
import {createBuildRunner} from './Jenkins队列.mjs';
import {hasPendingJenkinsDispatch} from './执行锁.mjs';
const requiredPlugins=['workflow-job','workflow-cps','workflow-basic-steps','workflow-durable-task-step','credentials-binding','credentials','plain-credentials','git','pipeline-stage-step','pipeline-input-step','pipeline-build-step','workflow-scm-step','workflow-multibranch','pipeline-utility-steps'];
const credentialIds=['wl-jenkins-ci-readonly','wl-feishu-ci-webhook','wl-feishu-ci-signing-secret'];
const fail=(code,message,action)=>{const e=new Error(message);Object.assign(e,{code,action});throw e;};
const expect=(ok,code,message,action)=>{if(!ok)fail(code,message,action);};
const groovyString=v=>"'"+String(v).replaceAll('\\','\\\\').replaceAll("'","\\'").replaceAll('\r','\\r').replaceAll('\n','\\n')+"'";
export async function hiddenInput(label,{input=process.stdin,output=process.stdout,trim=true}={}){
 if(!input.isTTY)fail('INPUT',label+'尚未提供','在交互终端重跑同一编号入口，按提示隐藏输入；不要写入现场参数.json。');
 let muted=false;const sink=new Writable({write(chunk,encoding,done){if(!muted)output.write(chunk,encoding);done();}}),rl=createInterface({input,output:sink,terminal:true});
 try{const pending=rl.question(label+'（隐藏输入）：');muted=true;const raw=await pending,value=trim?raw.trim():raw;expect(value,'INPUT',label+'不能为空','重跑同一入口补充本项。');return value;}finally{muted=false;rl.close();output.write('\n');}
}
export async function autoConnectJenkins({settings,node,gateHome,env=process.env,ask,askSecret=hiddenInput,fetchImpl=fetch,sleepImpl=ms=>new Promise(r=>setTimeout(r,ms)),onEvent=()=>{},save=()=>{},previous,expectedCiWebhookHash,pollIntervalMs=3000,waitTimeoutMs=20*60*1000}={}){
 const result={schemaVersion:1,kind:'wl-jenkins-auto-connection',jenkinsOrigin:settings.jenkinsOrigin,status:'running',checks:[],runs:{},jenkinsConnectionVerified:false,notificationDeliveryVerified:false,projectInspectionVerified:false,monitorEnabled:false,businessBuildAuthorized:false,businessClosureValidated:false};
 if(previous?.jenkinsOrigin===settings.jenkinsOrigin&&previous?.runtimeHash===node.nativeEntry.runtimeHash)result.runs=structuredClone(previous.runs||{});
 result.runtimeHash=node.nativeEntry.runtimeHash;
 const persist=()=>save(structuredClone(result));
 const event=(id,status,message)=>{const row={id,status,message:plainText(message)};result.checks.push(row);onEvent(row);persist();};
 const collect=async(label,value,secret=false)=>{if(value)return String(value);if(!ask)fail('INPUT',label+'尚未提供','在安装节点的交互终端重跑同一编号入口，按提示提供；已有安装自动复用。');try{return await (secret?askSecret(label,{trim:!label.includes('登录密码')}):ask(label));}catch{fail('INPUT',label+'尚未提供','在安装节点的交互终端重跑同一编号入口，按提示提供；已有安装自动复用。');}};
 let current='access';
 try{
  event(current,'running','连接 '+settings.jenkinsOrigin+'；只询问缺少的信息，秘密不写入本地回执。');
  const {collectJenkinsAuth,collectJenkinsReadAuth}=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-login.js')));
  const user=await collect('Jenkins安装管理账号',env.WL_JENKINS_CONFIG_USER);
  const installationLogin=await collectJenkinsAuth({collect,user,authMode:env.WL_JENKINS_CONFIG_AUTH_MODE,token:env.WL_JENKINS_CONFIG_TOKEN,password:env.WL_JENKINS_CONFIG_PASSWORD});
  const token=installationLogin.secret;
  const origin=new URL(settings.jenkinsOrigin);expect(origin.protocol==='https:'&&origin.pathname==='/'&&!origin.username&&!origin.password&&!origin.search&&!origin.hash,'ORIGIN','需要Jenkins HTTPS根地址','修改现场参数.json的jenkinsOrigin后重跑。');
  const {jenkinsTransport}=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-auth.js')));
  const transport=jenkinsTransport({origin:origin.href,user,secret:token,authMode:installationLogin.authMode,redirect:'manual',fetchImpl});
  const request=async(method,route,body,type='application/xml; charset=utf-8')=>{
   const url=new URL(route,origin);expect(url.origin===origin.origin&&!url.username&&!url.password,'ORIGIN','Jenkins响应指向了其他地址','核对Jenkins反向代理地址，不向外域转发授权。');
   const response=await transport.request(method,route,body,type);
   const text=response.body;
   if(response.status===401)fail('AUTH','Jenkins拒绝账号或所选密码／API Token','核对所选认证方式与该账号的密码／API Token；单点登录不接受密码时选择API Token。');
   if(response.status===403&&url.pathname==='/whoAmI/api/json')fail('AUTH','Jenkins登录认证未通过（HTTP 403）','核对所选用户名与密码／API Token；单点登录或禁用密码认证时选择API Token。');
   if(response.status===403){
    const [step,advice]=url.pathname.startsWith('/pluginManager/')?['读取插件列表','请米传用可访问Manage Jenkins → Plugins的管理账号，在服务器重跑同一入口；普通构建账号不足。']
     :url.pathname.startsWith('/credentials/')?['访问System/Global凭据','请米传给本次安装账号该凭据域的View/Create权限；更换已有凭据还需Update权限，或由管理账号运行本入口。']
     :url.pathname==='/createItem'?['创建根目录公共任务','请米传给安装账号Jenkins根目录的Job/Create权限，再重跑本入口。']
     :/\/build(?:WithParameters)?$/.test(url.pathname)?['启动wl-quality-doctor','请米传给安装账号该公共任务的Job/Build权限，再重跑；不会触发原业务部署任务。']
     :/\/artifact\//.test(url.pathname)?['读取本轮报告','请米传给安装账号该公共任务的Job/Read及归档读取权限，再重跑。']
     :url.pathname==='/scriptText'?['保存一次性Jenkins管理配置','请米传用当前管理员账号运行；入口仅修正已展示的Jenkins URL、追加所选节点公共标签或补齐公共巡检参数，不执行项目代码。']
     :['读取Jenkins节点／任务','请米传核对本次账号的节点读取、Job/Read及ExtendedRead权限，再重跑本入口。'];
    fail('PERMISSION',step+'被拒绝（HTTP 403）',advice+' 会话校验已由客户端处理；核对实际权限，保留CSRF开启。');
   }
   expect(response.status<300||response.status===404,[400,405,409,422].includes(response.status)?'HTTP-REJECTED':'HTTP','Jenkins返回HTTP '+response.status+'，本步未完成','打开Jenkins检查当前步骤及反向代理；不重复创建或覆盖原对象。');
   return {status:response.status,body:text,headers:response.headers};
  };
  const json=async route=>{const r=await request('GET',route);expect(r.status===200,'MISSING','Jenkins对象不存在','检查本次构建与归档地址后重跑。');try{return JSON.parse(r.body);}catch{fail('RESPONSE','Jenkins没有返回有效JSON','检查是否跳转登录页或被反向代理拦截。');}};
  const identity=await json('whoAmI/api/json');expect(identity.authenticated===true,'AUTH','Jenkins身份未认证','核对所选用户名和密码／API Token；单点登录不接受密码时选择API Token。');
  await prepareJenkinsCanonicalUrl({json,request,collect,event,result,persist,origin});
  const plugins=await json('pluginManager/api/json?tree=plugins[shortName,active]'),missing=requiredPlugins.filter(id=>!plugins.plugins?.some(p=>p.shortName===id&&p.active));
  expect(!missing.length,'PLUGINS','缺少启用的Jenkins插件：'+missing.join('、'),'在Manage Jenkins → Plugins启用上述插件（pipeline-utility-steps显示名为Pipeline Utility Steps），按Jenkins要求重启后重跑同一入口。每个集群只需一次；不关闭Sandbox、不批准旧JsonSlurper签名。');
  const {jobContract,escapeXml}=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-job-config.js'))),{planJenkinsBootstrap,applyJenkinsBootstrap}=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-node-bootstrap.js'))),{loadJenkinsCluster,MAINTENANCE_JOBS}=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-cluster.js')));
  const cluster=loadJenkinsCluster(node.clusterFile),script=node.pipelineScript.trim();result.clusterHash=cluster.configHash;
  const pending=hasPendingJenkinsDispatch(previous);
  const sameSetup=previous?.runtimeHash===result.runtimeHash&&previous?.clusterHash===cluster.configHash;
  expect(!pending||sameSetup,'DISPATCH-SETUP-CHANGED','上一轮队列或送达状态待核对，且当前入口或版本已变化','使用原版本与配置核对原队列／构建；本次不重复发送。');
  if(!pending&&(!sameSetup||env.WL_JENKINS_RETEST==='1'))result.runs={};
  result.reusedVerifiedConnection=previous?.status==='connected'&&previous?.clusterHash===cluster.configHash&&env.WL_JENKINS_RETEST!=='1';
  result.jobReadbacks={};
  const config=async name=>{const r=await request('GET','job/'+encodeURIComponent(name)+'/config.xml');result.jobReadbacks[name]={httpStatus:r.status,xmlVersion:r.body.match(/^\s*<\?xml\s+version=['"](1\.[01])['"]/)?.[1]||null};return r.status===404?null:r.body;};
  const verifyContract=(xml,name)=>{
   const check=result.jobReadbacks[name]||{};
   if(xml===null){check.status='missing-or-not-visible';persist();fail('JOB-NOT-FOUND',name+'创建后读取返回404：任务未出现或当前账号不可见','用本次管理账号在Jenkins根目录查看 '+name+'；核对创建权限和该任务可见性，不删除已存凭据、不修改业务流水线。');}
   let value;try{value=jobContract(xml);}catch(e){check.status='invalid-xml';check.reason=plainText(e.message);persist();fail('JOB-CONFIG-XML',name+'配置解析失败：'+check.reason,'保留本次回执。核对是否完整使用同一新版安装包；不要删除XML声明、跳过校验或覆盖已有任务。');}
   const differences=[];if(value.script!==script)differences.push('公共入口脚本不同');if(value.sandbox!=='true')differences.push('Groovy Sandbox未开启');if(value.disabled!=='false')differences.push('任务已禁用');if(!value.concurrent)differences.push('缺少串行执行保护');
   check.status=differences.length?'contract-mismatch':'verified';check.differences=differences;check.expectedScriptSha256=createHash('sha256').update(script).digest('hex');check.actualScriptSha256=createHash('sha256').update(value.script).digest('hex');persist();
   expect(!differences.length,'JOB-CONFLICT',name+'：'+differences.join('、'),'核对该公共任务的上述字段与当前生成入口；不覆盖自定义任务，不把公共入口复制到业务部署流水线。');
   return value;
  };
  // Preflight every reserved name before changing labels, credentials or jobs.
  for(const name of Object.values(MAINTENANCE_JOBS)){const xml=await config(name);if(xml!==null)verifyContract(xml,name);}
  event(current,'passed','身份与'+requiredPlugins.length+'项必要插件已核验。');
  current='node';event(current,'running','确认本次已安装Gate的实际Jenkins节点。');
  const list=await json('computer/api/json?tree=computer[displayName,offline,numExecutors,assignedLabels[name]]');
  const nodes=list.computer||[];expect(nodes.length,'NODE','Jenkins未返回执行节点','运维核对节点读取权限。');
  let index=env.WL_JENKINS_NODE?nodes.findIndex(n=>n.displayName===env.WL_JENKINS_NODE):-1;
  if(env.WL_JENKINS_NODE)expect(index>=0,'NODE','指定节点不存在：'+plainText(env.WL_JENKINS_NODE),'核对WL_JENKINS_NODE，不自动改选其他节点。');
  if(index<0){const eligible=nodes.map((n,i)=>({n,i})).filter(({n})=>!n.offline&&n.numExecutors>0);if(eligible.length===1){index=eligible[0].i;event('node-choice','info','仅有一个在线执行节点，自动选用 '+eligible[0].n.displayName+'；下一步在该节点验证实际安装。');}}
  if(index<0){nodes.forEach((n,i)=>onEvent({id:'node-choice',status:'info',message:`${i+1}. ${plainText(n.displayName)} · ${n.offline?'离线':'在线'} · ${n.numExecutors}个执行器`}));const answer=await collect('请选择当前安装Gate的节点序号（按上述列表）');index=Number(answer)-1;}
  const selected=nodes[index];expect(selected&&!selected.offline&&selected.numExecutors>0,'NODE','所选节点不存在、离线或没有执行器','运维使实际节点在线且至少1个执行器后重跑；不要选择未安装本包的节点。');
  result.node=selected.displayName;
  const needed=['wl-quality-router',settings.centralAgentLabel],missingLabels=needed.filter(l=>!selected.assignedLabels?.some(v=>v.name===l));
  expect(needed.every(l=>/^[A-Za-z0-9_.-]{1,100}$/.test(l)),'NODE','节点标签格式无效','恢复现场参数中的受控标签。');
  if(missingLabels.length){
   const builtIn=String(selected._class||'').endsWith('$MasterComputer')||['built-in','(built-in)'].includes(selected.displayName);
   const name=builtIn?'':selected.displayName;
   const code=`def j=jenkins.model.Jenkins.get(); j.checkPermission(jenkins.model.Jenkins.ADMINISTER); def n=${builtIn?'j':`j.getNode(${groovyString(name)})`}; if(n==null) throw new IllegalStateException('WL_NODE_MISSING'); synchronized(n) { def original=n.getLabelString(); def missing=${JSON.stringify(needed).replaceAll('"',"'")}.findAll { wanted -> !n.getAssignedLabels().any { it.getName()==wanted } }; if(missing) { n.setLabelString((original+' '+missing.join(' ')).trim()); n.save() } }; println('WL_NODE_LABELS_OK')`;
   let changed;try{changed=await request('POST','scriptText',new URLSearchParams({script:code}).toString(),'application/x-www-form-urlencoded; charset=utf-8');}catch(e){if(e.code==='PERMISSION')fail('NODE-LABELS','指定节点缺少标签，当前账号不能自动追加','运维在Manage Jenkins → Nodes → '+plainText(selected.displayName)+' → Configure → Labels追加 '+needed.join(' ')+'，保留原标签后重跑；或由管理账号运行一次本入口。');if(e.code!=='WRITE-UNKNOWN')throw e;}
   const actual=(await json('computer/api/json?tree=computer[displayName,offline,numExecutors,assignedLabels[name]]')).computer?.find(n=>n.displayName===selected.displayName);
   expect(actual&&needed.every(l=>actual.assignedLabels?.some(v=>v.name===l)),'NODE-LABELS','指定节点标签未保存成功','运维在节点 '+plainText(selected.displayName)+' 的Configure → Labels追加 '+needed.join(' ')+' 后重跑；无需修改其他设置。');
  }
  event(current,'passed','节点 '+selected.displayName+' 已在线，两个公共标签已回读。');
  current='credentials';event(current,'running','检查现有凭据；已有ID复用，只询问缺少项。');
  const metadata=async()=>{const r=await request('GET','credentials/store/system/domain/_/api/json?tree=credentials[id,typeName]');expect(r.status===200,'CREDENTIALS-ACCESS','System/Global凭据接口不可访问（HTTP '+r.status+'）','运维确认Credentials插件已启用，并给安装账号该凭据域的View/Create权限后重跑。');try{return JSON.parse(r.body);}catch{fail('CREDENTIALS-ACCESS','凭据接口未返回有效JSON','运维核对凭据域权限与反向代理。');}};
  let credentials=(await metadata()).credentials;expect(Array.isArray(credentials),'CREDENTIALS','凭据列表无法核验','运维授予System/Global凭据View权限。');
  for(const id of credentialIds){if(credentials.some(c=>c.id===id))continue;
   let xml;
   if(id==='wl-jenkins-ci-readonly'){
    const login=await collectJenkinsReadAuth({collect,installationLogin,env});
    xml=`<com.cloudbees.plugins.credentials.impl.UsernamePasswordCredentialsImpl><scope>GLOBAL</scope><id>${id}</id><description>质量工程｜Jenkins巡检访问</description><username>${escapeXml(login.user)}</username><password>${escapeXml(login.secret)}</password></com.cloudbees.plugins.credentials.impl.UsernamePasswordCredentialsImpl>`;
    result.readAuthentication={authMode:login.authMode,sharedAccountPersistenceApproved:login.sharedAccountPersistenceApproved===true};
   }else{
    const hook=id==='wl-feishu-ci-webhook',value=await collect(hook?'流水线机器人完整Webhook（尾号85623ab3；不填项目机器人）':'同一流水线机器人签名密钥',env[hook?'WL_FEISHU_CI_WEBHOOK':'WL_FEISHU_CI_SECRET'],true);
    if(hook){let u;try{u=new URL(value);}catch{}expect(u&&u.protocol==='https:'&&u.hostname==='open.feishu.cn'&&!u.port&&!u.username&&!u.password&&!u.search&&!u.hash&&/^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]+$/.test(u.pathname),'BOT','流水线Webhook格式无效','从目标流水线群机器人的设置中复制完整Webhook。');expect(!expectedCiWebhookHash||createHash('sha256').update(value).digest('hex')===expectedCiWebhookHash,'BOT-MISMATCH','所填Hook不是本交付登记的流水线机器人','使用已确认尾号85623ab3的流水线机器人；不要填项目机器人。其他集群由工程维护者登记新的批准机器人摘要。');}
    xml=`<org.jenkinsci.plugins.plaincredentials.impl.StringCredentialsImpl><scope>GLOBAL</scope><id>${id}</id><description>WL Gate CI bot</description><secret>${escapeXml(value)}</secret></org.jenkinsci.plugins.plaincredentials.impl.StringCredentialsImpl>`;
   }
   // A duplicate/racing ID is not updated. An unknown write is reconciled by metadata.
   expect(!(await metadata()).credentials.some(c=>c.id===id),'CREDENTIAL-RACE','凭据在检查后已出现：'+id,'重新运行以复用；不会覆盖已有秘密。');
   try{await request('POST','credentials/store/system/domain/_/createCredentials',xml);}catch(e){if(e.code!=='WRITE-UNKNOWN')throw e;}
   credentials=(await metadata()).credentials;expect(credentials.some(c=>c.id===id),'CREDENTIALS','凭据创建后未回读到：'+id,'运维核对Credentials/Create权限；秘密未写入本地。');
  }
  event(current,'passed','3项巡检凭据已存在；有效性由后续Jenkins真实运行验证。安装认证不写本地；仅明确确认复用时保存为Jenkins巡检凭据。');
  current='jobs';event(current,'running','创建／核验5个公共任务，不改原业务流水线。');
  if(await config('wl-quality-fleet')===null){
   const xml=`<flow-definition plugin="workflow-job"><actions/><description>WL Gate common task</description><keepDependencies>false</keepDependencies><properties><org.jenkinsci.plugins.workflow.job.properties.DisableConcurrentBuildsJobProperty><abortPrevious>false</abortPrevious></org.jenkinsci.plugins.workflow.job.properties.DisableConcurrentBuildsJobProperty></properties><definition class="org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition" plugin="workflow-cps"><script>${escapeXml(script)}</script><sandbox>true</sandbox></definition><disabled>false</disabled></flow-definition>`;
   try{await request('POST','createItem?name=wl-quality-fleet',xml);}catch(e){if(e.code!=='WRITE-UNKNOWN')throw e;}
  }
  verifyContract(await config('wl-quality-fleet'),'wl-quality-fleet');
  const coreEnv={...env,WL_JENKINS_CONFIG_USER:user,WL_JENKINS_CONFIG_TOKEN:token,WL_JENKINS_CONFIG_AUTH_MODE:installationLogin.authMode},coreOptions={configFile:node.clusterFile,env:coreEnv,fetchImpl};
  const plan=await planJenkinsBootstrap(coreOptions);result.commonJobPlan=plan.entries;persist();expect(plan.status!=='blocked','JOB-CONFLICT','公共任务配置冲突：'+plan.entries.filter(e=>e.action==='blocked').map(e=>e.job+'：'+e.reason).join('；'),'按列出的具体任务和字段处理；不覆盖自定义任务，不改原业务流水线。');
  const applied=await applyJenkinsBootstrap({...coreOptions,confirm:true,planHash:plan.planHash});result.commonJobResults=applied.entries;persist();expect(applied.status==='common-jobs-verified','JOBS','公共任务尚未核验：'+applied.entries.filter(e=>e.status!=='verified').map(e=>e.job+'：'+e.reason).join('；'),'按上方具体回读原因处理后重跑；已成功创建的任务与凭据自动复用。');
  event(current,'passed','公共入口已核验；接下来验证飞书。公共接入盘点默认不运行。');
  current='verify';event(current,'running','只发送一次飞书连通测试；业务检查由已接入的流水线按次执行。');
  const buildRoute='job/wl-quality-doctor/';
  await prepareDoctorParameters({json,request,collect,event,result,persist,origin,config,verifyContract,gateHome});
  const notificationMonitorEnabled=env.WL_QUALITY_MONITOR!=='0'&&jobContract(await config('wl-quality-doctor')).triggers.some(t=>t.type==='hudson.triggers.TimerTrigger'&&t.fields.spec==='H/5 * * * *');
  const inventoryMonitorEnabled=env.WL_QUALITY_MONITOR==='1'||notificationMonitorEnabled;
  const build=createBuildRunner({result,previous,origin,user:identity.name||user,json,request,collect,persist,event,sleepImpl,pollIntervalMs,waitTimeoutMs,notificationMonitorEnabled,inventoryMonitorEnabled});
  if(previous?.failure?.code==='NOTIFICATION-UNKNOWN'&&result.runs.notification){const decision=await collect('上次飞书测试送达未知；先核对目标群。输入1允许再发一条测试（可能重复），输入2保留原记录');if(decision!=='1')fail('NOTIFICATION-UNKNOWN','上次飞书测试送达仍未确认','先核对目标群；确认需补发时重跑并选择1。');delete result.runs.notification;persist();}
  const notification=await build('notification',true);let notice;
  try{notice=await json(buildRoute+notification.number+'/artifact/.wl-gate-bootstrap/'+notification.number+'-notice.json');}catch{fail('NOTIFICATION-UNKNOWN','Jenkins飞书测试未取得本轮通知回执','打开 '+notification.url+' 核对失败阶段和目标群；结果未明前不自动补发。');}
  if(notice.status==='rejected'||notice.status==='not-sent'){notification.status='rejected';persist();}
  expect(notification.buildResult==='SUCCESS'&&notice.status==='sent',notice.status==='unknown'?'NOTIFICATION-UNKNOWN':'NOTIFICATION','Jenkins飞书测试未确认接收','查看 '+notification.url+' 的notice.json及目标群；检查流水线Hook、对应签名与Jenkins网络。未知送达不自动补发。');
  notification.status='verified';result.notificationDeliveryVerified=true;persist();
  if(env.WL_QUALITY_INSPECT_JOBS!=='1'&&env.WL_QUALITY_MONITOR!=='1'){
   result.operationalMode='event-driven-check';result.monitorEnabled=notificationMonitorEnabled;result.jenkinsConnectionVerified=true;result.status='connected';
   result.nextAction='在批准的业务试点接入Gate公共入口；由该流水线验证缺包告警、代码阻断、复检和责任人提醒。节点接通不代表业务验收通过。';
   event(current,'passed','Jenkins节点与飞书已接通；未执行全量盘点，未新增巡检定时器，业务门禁仍须按试点验收。');persist();return result;
  }
  event('verify-wait','running','飞书测试已取得本轮发送回执；继续项目查缺，继续核验本次盘点报告与通知。');
  event('jobs-discovery','info','5个公共任务已核验；复用本次管理授权自动盘点现有业务流水线（只读，不执行脚本）。');
  const {discoverJenkinsJobs}=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-inventory.js'))),{opsContext}=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-ops.js')));
  const discoveryStarted=Date.now(),heartbeat=setInterval(()=>onEvent({id:'jobs-discovery-wait',status:'info',message:'正在读取现有流水线配置 · 已用时'+Math.floor((Date.now()-discoveryStarted)/1000)+'秒 · 原任务未改动'}),15000);let discovery;
  try{discovery=await discoverJenkinsJobs({jenkinsOrigin:cluster.jenkinsOrigin,inventory:opsContext(node.clusterFile).o.inventory,env:{...coreEnv,WL_JENKINS_READ_USER:user,WL_JENKINS_READ_TOKEN:token},fetchImpl});}finally{clearInterval(heartbeat);}
  const jobs=discovery.jobs.filter(row=>!Object.values(MAINTENANCE_JOBS).includes(row.job));
  result.existingPipelines={kind:'installation-admin-job-inventory',status:discovery.status,checkedAt:new Date().toISOString(),authorizationScope:'current-installation-process-only',jobsDiscovered:jobs.length,jobs,errors:discovery.errors,remoteModified:false,buildAuthorized:false};persist();
  expect(!discovery.errors.length,'PIPELINE-DISCOVERY','现有业务流水线盘点未完成','本次管理账号检查失败的目录读取权限／盘点预算；明细已自动留回执，不需要逐条填写Job地址。');
  event('verify-wait','running','发现'+jobs.length+'条现有业务流水线，原任务未改动；继续Jenkins内的项目查缺。');
  let retryInventory=false;
  if(previous?.failure?.code==='PROJECT-NOTIFICATION-UNKNOWN'){const decision=await collect('上次项目缺项提醒送达未知；先查目标群。输入1允许补发（可能重复），输入2保留');if(decision!=='1')fail('PROJECT-NOTIFICATION-UNKNOWN','项目缺项提醒送达仍未确认','先核对目标群；确需补发时重跑并选择1。');delete result.runs.inventory;retryInventory=true;}
  else if(previous?.failure?.code==='PROJECT-NOTIFICATION-REJECTED'){delete result.runs.inventory;retryInventory=true;}
  let inventory=await build('inventory',false,retryInventory);
  const monitorContract=jobContract(await config('wl-quality-doctor'));
  if(env.WL_QUALITY_MONITOR==='1'&&!monitorContract.triggers.some(t=>t.type==='hudson.triggers.TimerTrigger'&&t.fields.spec==='H/5 * * * *')){
   event('verify-wait','running','原巡检尚未启用定时复查；自动运行一次开启复查的巡检，缺项提醒由Gate去重。');
   if(result.runs.monitor?.status==='verified')delete result.runs.monitor;
   inventory=await build('monitor',false);
  }else if(result.runs.monitor?.status==='verified')inventory=result.runs.monitor;
  const readSummary=async run=>{
   const report=await json(buildRoute+run.number+'/artifact/wl-ops-public/summary.json');
   expect(report.kind==='jenkins-ops-report'&&report.clusterHash===cluster.configHash&&report.jenkinsOrigin===settings.jenkinsOrigin&&report.runUrl===run.url,'REPORT','本轮项目查缺报告身份不匹配','检查本轮归档，不沿用其他任务或旧报告。');
   const notice=await json(buildRoute+run.number+'/artifact/wl-ops-public/notification.json');
   expect(notice.kind==='jenkins-ops-notification'&&notice.runId===report.runId&&notice.clusterHash===cluster.configHash,'REPORT-NOTIFICATION','报告与通知原件不属于同一轮','核对本轮summary.json和notification.json，不沿用旧结果。');
   return {...report,notification:notice.notification,links:notice.links};
  };
  let summary=await readSummary(inventory);
  if(summary.globalGaps?.some(g=>g.id==='JENKINS-AUTH')){
   const {repairReadCredential}=await import('./巡检凭据修复.mjs');
   result.readCredentialRepair=await repairReadCredential({origin:settings.jenkinsOrigin,gateHome,request,collect,event,installationUser:user,installationLogin,env,fetchImpl,escapeXml});persist();
   delete result.runs.inventory;delete result.runs.monitor;
   inventory=await build('inventory',false);summary=await readSummary(inventory);
  }
  expect(summary.inventory?.readVerified===true,'INVENTORY-READ','巡检服务账号未完成业务任务读取，尚未接通','查看本轮阻断原因；401核对Jenkins巡检登录账号与所选密码／API Token，403核对目标Folder／Job读取权限。');
  if(result.readCredentialRepair)result.readCredentialRepair.credentialUsePendingActualDoctor=false;
  expect(summary.projects?.length>0,'NO-PROJECTS','尚未识别业务项目，不能登记接通成功','管理员发现'+jobs.length+'条业务任务，巡检结果为0；核对只读账号可见范围、目标分支及仓库映射。');
  expect(summary.links?.status==='verified','REPORT-LINKS','本轮报告／日志尚未通过读取校验','核对'+summary.links?.reason+'；需内网／VPN并登录有任务读取权限的账号，不提供未验证按钮。');
  expect(summary.kind==='jenkins-ops-report'&&summary.clusterHash===cluster.configHash&&summary.jenkinsOrigin===settings.jenkinsOrigin&&summary.runUrl===inventory.url&&typeof summary.runId==='string'&&Array.isArray(summary.projects)&&summary.buildAuthorized===false&&summary.qualityPassed===false,'REPORT','未取得本轮有效项目查缺报告','查看本轮归档，不能用旧报告或Jenkins绿灯代替真实查缺。');
  result.projectInspectionVerified=true;result.projectCount=summary.projects.length;result.projectAttentionCount=summary.counts?.attention;result.reportUrl=new URL('artifact/wl-ops-public/index.html',inventory.url).href;
  const html=await request('GET',new URL('artifact/wl-ops-public/index.html',inventory.url).href);expect(html.status===200&&/<html[\s>]/i.test(html.body),'REPORT-HTML','本轮详情HTML不能访问','运维核对本轮archiveArtifacts及当前账号的构建/归档读取权限；不推送无效详情链接。');result.reportAccessVerified=true;result.reportReaderScope='installation-account-only';
  inventory.status='verified';persist();
  result.projectNotificationStatus=summary.notification?.status||'missing';
  let priorSent=result.projectNotificationStatus==='unchanged'&&summary.notification?.providerAccepted===true;if(!priorSent&&result.projectNotificationStatus==='unchanged'&&/^[a-f0-9-]{36}$/.test(summary.notification.priorRunId||'')){try{const prior=JSON.parse(readFileSync(path.join(cluster.configDir,'ops-state/runs',summary.notification.priorRunId,'report.json'),'utf8'));priorSent=prior.kind==='jenkins-ops-report'&&prior.clusterHash===cluster.configHash&&prior.notification?.status==='sent';}catch{}}
  result.projectNotificationVerified=result.projectNotificationStatus==='sent'||priorSent||result.projectNotificationStatus==='not-required'&&summary.status==='ready'&&!summary.globalGaps?.length;
  expect(result.projectNotificationVerified,['rejected','not-sent'].includes(result.projectNotificationStatus)?'PROJECT-NOTIFICATION-REJECTED':'PROJECT-NOTIFICATION-UNKNOWN','项目缺项提醒'+(['rejected','not-sent'].includes(result.projectNotificationStatus)?'被拒收':'送达尚未确认'),'本轮报告已生成：'+result.reportUrl+'；先检查目标群和本轮summary.json。修好机器人后重跑；未知结果须明确确认才补发。');
  const doctorXml=await config('wl-quality-doctor'),contract=jobContract(doctorXml);
  result.monitorEnabled=contract.triggers.some(t=>t.type==='hudson.triggers.TimerTrigger'&&t.fields.spec==='H/5 * * * *');
  if(env.WL_QUALITY_MONITOR==='1')expect(result.monitorEnabled,'MONITOR','请求的定时复查尚未保存','核对本次巡检properties阶段，不将手动盘点当作定时服务。');
  result.jenkinsConnectionVerified=true;result.status='connected';event(current,'passed','业务项目已识别、盘点读取与报告归档已验证；'+(result.monitorEnabled?'定时盘点已启用。':'未启用定时盘点。'));
  result.nextAction=summary.projects.length?'技术经理按群内项目缺项完成项目接入；本轮报告：'+result.reportUrl:'巡检已运行但未发现项目；运维确认盘点账号可见目标Job与仓库。';
 }catch(e){result.status=e.code==='SETUP-CANCELED'?'canceled':e.code==='INPUT'?'needs-input':['WRITE-UNKNOWN','DISPATCH-UNKNOWN','TIMEOUT','NOTIFICATION-UNKNOWN','PROJECT-NOTIFICATION-UNKNOWN'].includes(e.code)?'unknown':'blocked';result.failure={step:current,code:e.code||'CHECK',message:e.code?plainText(e.message):'自动配置未完成',action:e.action||'保留执行回执，联系工程维护者检查当前步骤；不要编辑受控脚本。'};event(current,result.status==='canceled'?'canceled':'failed',result.failure.message);result.nextAction=result.failure.action;}
 persist();return result;
}
export function renderAutoConnection(result,{env=process.env,isTTY=process.stdout.isTTY===true}={}){
 const c=consoleStyle({env,isTTY});
 if(result.status==='connected'&&result.operationalMode==='event-driven-check')return ['','节点与飞书已接通；业务验收尚未完成。','公共接入盘点：本次未运行。'+(result.monitorEnabled?'已保留原有定时策略。':'未启用定时巡检。'),'下一步：'+result.nextAction,'群内可见、真实@和报告读取需随业务试点实际核验。'].join('\n');const lines=['',result.status==='connected'?c.green('盘点已核验：业务项目已识别 · 报告读取已验证 · '+(result.monitorEnabled?'定时盘点已启用':'未启用定时盘点')):c.yellow((result.status==='canceled'?'已取消自动接通：':'自动接通停在：')+(result.failure?.message||'信息待提供'))];
 if(result.status==='connected'){lines.push((result.reusedVerifiedConnection?'验证记录发现 ':'本轮发现 ')+result.projectCount+' 个项目，'+(result.projectAttentionCount??0)+' 项需要处理。',c.cyan('报告：'+result.reportUrl),'缺项提醒：'+(result.projectNotificationStatus==='not-required'?'本轮无接入缺项，无需发送提醒':result.projectNotificationStatus==='unchanged'?'与上次相同，原通知已核验':'飞书已确认接收')+'。','技术经理按群消息修复接入缺项；项目就绪后由受控CHECK检查九维，构建仍需正式Review授权。','飞书API已确认接收；群内可见、真实@和成员报告访问仍须实际核验。');if(!result.projectCount)lines.push(c.yellow('未发现目标项目：运维确认巡检只读账号可见业务Job；本次没有完成项目接入核验。'));}
 else lines.push(c.cyan('现在这样处理：')+result.nextAction,'处理后重跑同一编号脚本，已装包、已有任务与凭据自动复用。');
 return lines.join('\n');
}
