// Delivery-only Jenkins setup. Requests always use the caller's approved origin.
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
const DOCTOR='wl-quality-doctor';
const PARAMETERS=[
 ['TEST_NOTIFICATION','仅测试流水线机器人签名推送'],
 ['ENABLE_MONITOR','启用每5分钟发现项目、检查接入缺项并提醒；不代替业务九维检查'],
 ['RETRY_NOTIFICATION','核对群记录后补发本轮缺项通知，可能重复；仅本次'],
 ['RETRY_UNCONFIRMED_CHECK','核对队列和运行记录后重试未确认CHECK，可能重复；仅本次']
];
const marker='WL_GATE_SETUP_JSON:';
const sha=value=>createHash('sha256').update(value).digest('hex');
const fail=(code,message,action)=>{const e=new Error(message);Object.assign(e,{code,action});throw e;};
const expect=(yes,...args)=>{if(!yes)fail(...args);};
const gs=value=>"'"+String(value).replaceAll('\\','\\\\').replaceAll("'","\\'").replaceAll('\r','\\r').replaceAll('\n','\\n')+"'";
const safeUrl=value=>{if(value==null||value==='')return '未设置';try{const u=new URL(String(value));return u.protocol+'//'+u.host+u.pathname;}catch{return '不是有效URL';}};
const exactOrigin=(value,origin)=>{try{const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password&&!u.search&&!u.hash&&u.href===origin.href;}catch{return false;}};
const parseScript=response=>{const lines=String(response?.body||'').split(/\r?\n/).filter(line=>line.startsWith(marker));expect(response?.status===200&&lines.length===1,'SETUP-READBACK','Jenkins设置操作没有返回唯一回执','保留执行回执，核对管理账号的Script Console权限；不要重复写入。');try{return JSON.parse(lines[0].slice(marker.length));}catch{fail('SETUP-READBACK','Jenkins设置回执格式不正确','保留回执并检查代理响应；不按成功登记。');}};
const scriptRequest=(request,script)=>request('POST','scriptText',new URLSearchParams({script}).toString(),'application/x-www-form-urlencoded; charset=utf-8');
const locationReadScript=`import groovy.json.JsonOutput\nimport jenkins.model.Jenkins\nimport jenkins.model.JenkinsLocationConfiguration\nJenkins.get().checkPermission(Jenkins.ADMINISTER)\ndef cfg=JenkinsLocationConfiguration.get()\nprintln('${marker}'+JsonOutput.toJson([url:cfg.getUrl()]))\n`;
function locationWriteScript(before,expected){return `import groovy.json.JsonOutput\nimport jenkins.model.Jenkins\nimport jenkins.model.JenkinsLocationConfiguration\nJenkins.get().checkPermission(Jenkins.ADMINISTER)\ndef cfg=JenkinsLocationConfiguration.get()\nsynchronized(cfg) {\n def old=cfg.getUrl()\n if(old!=${before===null?'null':gs(before)}) throw new IllegalStateException('WL_LOCATION_CAS_CONFLICT')\n cfg.setUrl(${gs(expected)})\n cfg.save()\n println('${marker}'+JsonOutput.toJson([url:cfg.getUrl()]))\n}\n`;}

export async function prepareJenkinsCanonicalUrl({json,request,collect,event=()=>{},result,persist=()=>{},origin}={}){
 origin=new URL(origin);expect(origin.protocol==='https:'&&origin.pathname==='/'&&!origin.username&&!origin.password&&!origin.search&&!origin.hash,'ORIGIN','需要批准的Jenkins HTTPS根地址','修正现场参数中的jenkinsOrigin。');
 const readApi=async()=>{const value=await json('api/json?tree=url');return Object.hasOwn(value,'url')?value.url:undefined;};
 const apiBefore=await readApi();
 result.jenkinsLocation={status:'checking',expected:origin.href,reportedBefore:safeUrl(apiBefore)};persist();
 if(exactOrigin(apiBefore,origin)){result.jenkinsLocation.status='verified';result.jenkinsLocation.source='root-api';persist();return result.jenkinsLocation;}
 // Some Jenkins versions omit root.url. Read the configuration itself before
 // asking for a change; an absent exported API field is not a reason to mutate.
 const before=(await parseScript(await scriptRequest(request,locationReadScript))).url;
 expect(before===null||typeof before==='string','JENKINS-ROOT-URL','Jenkins全局地址回执无效','运维核对Manage Jenkins → System → Jenkins Location；本轮未修改。');
 result.jenkinsLocation.before=safeUrl(before);result.jenkinsLocation.source='location-configuration';persist();
 if(exactOrigin(before,origin)){
  expect(apiBefore===undefined||apiBefore===null||apiBefore===''||exactOrigin(apiBefore,origin),'JENKINS-ROOT-URL','Jenkins全局地址正确，但接口仍返回其他入口','当前全局地址：'+safeUrl(before)+'；接口返回：'+safeUrl(apiBefore)+'。运维核对反向代理Host/X-Forwarded-Proto，勿重复修改全局地址。');
  result.jenkinsLocation.status='verified';persist();return result.jenkinsLocation;
 }
 event('jenkins-location','info','Jenkins全局入口：'+safeUrl(before)+'；本次使用入口：'+origin.href+'。这会导致队列、报告和飞书链接指向错误地址。');
 const decision=await collect('是否将Jenkins全局地址修正为 '+origin.href+'？影响本Jenkins生成的队列／构建／报告链接；输入1修正并继续，输入2保留并退出');
 expect(decision==='1','SETUP-CANCELED','已按选择保留Jenkins全局地址，本次接通已取消','当前地址未修改；需要接通时重跑并选择1修正，或由运维先在Manage Jenkins → System → Jenkins Location设置Jenkins URL为 '+origin.href+'。已有安装、任务和凭据保留。');
 result.jenkinsLocation.confirmed=true;result.jenkinsLocation.status='updating';persist();
 let unknown=false;let update;
 try{update=await scriptRequest(request,locationWriteScript(before,origin.href));}catch(e){if(e.code!=='WRITE-UNKNOWN')throw e;unknown=true;}
 if(update&&String(update.body).includes('WL_LOCATION_CAS_CONFLICT'))fail('JENKINS-ROOT-URL-RACE','确认期间Jenkins全局地址已被其他操作修改，本次没有覆盖','重跑以重新读取并确认当前值。');
 if(update)expect(exactOrigin(parseScript(update).url,origin),'JENKINS-ROOT-URL','Jenkins全局地址写入未回读到批准入口','运维检查Manage Jenkins → System → Jenkins Location；不要重复修改其他设置。');
 const readback=parseScript(await scriptRequest(request,locationReadScript));
 expect(exactOrigin(readback.url,origin),'JENKINS-ROOT-URL','Jenkins全局地址未保存成功','运维检查Manage Jenkins → System → Jenkins Location；按实际值修复后重跑。');
 const apiAfter=await readApi();
 expect(apiAfter===undefined||apiAfter===null||apiAfter===''||exactOrigin(apiAfter,origin),'JENKINS-ROOT-URL','全局地址已保存，但Jenkins接口仍返回其他入口','已保存：'+origin.href+'；接口返回：'+safeUrl(apiAfter)+'。运维核对反向代理Host/X-Forwarded-Proto后重跑；不向该返回地址转发授权。');
 result.jenkinsLocation={...result.jenkinsLocation,status:'verified',after:origin.href,changed:true,...(unknown?{writeReconciled:true}:{})};persist();
 event('jenkins-location','info','Jenkins全局入口已修正并回读：'+origin.href+'；继续原接入流程。');
 return result.jenkinsLocation;
}

function parameterWriteScript(expectedScript){
 const expected=Buffer.from(expectedScript,'utf8').toString('base64');
 return `import groovy.json.JsonOutput
import jenkins.model.Jenkins
import hudson.model.Item
import hudson.BulkChange
import hudson.model.ParametersDefinitionProperty
import hudson.model.BooleanParameterDefinition
import org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition
import org.jenkinsci.plugins.workflow.job.properties.DisableConcurrentBuildsJobProperty
Jenkins.get().checkPermission(Jenkins.ADMINISTER)
def job=Jenkins.get().getItemByFullName('${DOCTOR}')
if(job==null || job.getClass().getName()!='org.jenkinsci.plugins.workflow.job.WorkflowJob') throw new IllegalStateException('WL_DOCTOR_JOB_MISSING')
job.checkPermission(Item.CONFIGURE)
synchronized(job) {
 def expected=new String('${expected}'.decodeBase64(),'UTF-8')
 def definition=job.getDefinition()
 if(!(definition instanceof CpsFlowDefinition) || !definition.isSandbox() || definition.getScript().replace('\\r\\n','\\n').trim()!=expected || job.isDisabled() || job.getProperty(DisableConcurrentBuildsJobProperty)==null) throw new IllegalStateException('WL_DOCTOR_CONTRACT_CHANGED')
 if(job.getProperty(DisableConcurrentBuildsJobProperty).isAbortPrevious()) throw new IllegalStateException('WL_DOCTOR_ABORT_PREVIOUS')
 if(job.getAllProperties().count { it.getClass()==ParametersDefinitionProperty }>1) throw new IllegalStateException('WL_DOCTOR_PARAMETER_PROPERTY_CONFLICT')
 def property=job.getProperty(ParametersDefinitionProperty)
 def originals=property==null ? [] : new ArrayList(property.getParameterDefinitions())
 def definitions=new ArrayList(originals)
 def wanted=${JSON.stringify(PARAMETERS).replaceAll('"',"'")}
 def added=[]
 // Read current server objects and add only absent names. No REST XML rewrite.
 wanted.each { row ->
  def matches=definitions.findAll { it.getName()==row[0] }
  if(matches.size()>1 || (matches.size()==1 && matches[0].getClass()!=BooleanParameterDefinition)) throw new IllegalStateException('WL_DOCTOR_PARAMETER_CONFLICT:'+row[0])
  if(matches.isEmpty()) { definitions.add(new BooleanParameterDefinition(row[0],false,row[1])); added.add(row[0]) }
 }
 if(!added.isEmpty()) {
  def change=new BulkChange(job)
  try {
   job.removeProperty(ParametersDefinitionProperty)
   job.addProperty(new ParametersDefinitionProperty(definitions))
   change.commit()
  } finally { change.abort() }
 }
 def actual=job.getProperty(ParametersDefinitionProperty).getParameterDefinitions()
 if(!originals.every { prior -> actual.any { it.is(prior) } } || !wanted.every { row -> actual.count { it.getName()==row[0] && it.getClass()==BooleanParameterDefinition }==1 }) throw new IllegalStateException('WL_DOCTOR_PARAMETER_READBACK')
 println('${marker}'+JsonOutput.toJson([job:'${DOCTOR}',status:added.isEmpty()?'reused':'updated',added:added,preserved:originals.collect { [name:it.getName(),type:it.getClass().getName()] }]))
}
`;
}

export async function prepareDoctorParameters({request,event=()=>{},result,persist=()=>{},config,verifyContract,gateHome}={}){
 const {jobContract}=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-job-config.js')));
 const before=await config(DOCTOR),contract=verifyContract(before,DOCTOR)||jobContract(before);
 const missing=[];
 for(const [name] of PARAMETERS){
  const matches=contract.parameters.filter(p=>p.name===name);
  expect(matches.length<=1&&(!matches.length||matches[0].type==='hudson.model.BooleanParameterDefinition'&&['true','false'].includes(matches[0].defaultValue)),'DOCTOR-PARAMETERS',DOCTOR+'参数重复或类型异常：'+name,'该公共参数应为Boolean Parameter；按具体参数修正后重跑。原参数不自动覆盖。');
  if(!matches.length)missing.push(name);
 }
 result.doctorParameters={status:missing.length?'preparing':'verified',job:DOCTOR,added:[],missing,updateMode:'server-parameter-property-only',beforeHash:sha(before)};persist();
 if(!missing.length)return result.doctorParameters;
 event('doctor-parameters','info','自动补齐公共巡检参数：'+missing.join('、')+'；保留现有参数及任务设置。');
 let update,unknown=false;
 try{update=await scriptRequest(request,parameterWriteScript(contract.script));}catch(e){if(e.code!=='WRITE-UNKNOWN')throw e;unknown=true;}
 if(update){
  const body=String(update.body);
  if(body.includes('WL_DOCTOR_CONTRACT_CHANGED'))fail('DOCTOR-CONTRACT-CHANGED','公共巡检脚本或运行保护已被修改，本次没有补参数','核对wl-quality-doctor的受控脚本、Sandbox、启用状态和串行执行保护；保留现有任务，不覆盖。');
  if(body.includes('WL_DOCTOR_ABORT_PREVIOUS'))fail('DOCTOR-CONTRACT-CHANGED','公共巡检配置为中止上次运行，需要改为排队串行','在wl-quality-doctor保留禁止并发运行并取消Abort previous builds；避免中断已有巡检。');
  if(body.includes('WL_DOCTOR_PARAMETER_PROPERTY_CONFLICT'))fail('DOCTOR-PARAMETERS','公共巡检存在重复参数属性，本次未修改','核对wl-quality-doctor重复的ParametersDefinitionProperty，保留实际参数并合并为一份后重跑。');
  const conflict=body.match(/WL_DOCTOR_PARAMETER_CONFLICT:([A-Z_]+)/);
  if(conflict)fail('DOCTOR-PARAMETERS','公共巡检参数存在重复或类型冲突：'+conflict[1],'将该公共参数核对为唯一Boolean Parameter后重跑；其他参数保留。');
  const reply=parseScript(update);expect(reply.job===DOCTOR&&['updated','reused'].includes(reply.status)&&Array.isArray(reply.added),'DOCTOR-PARAMETERS','公共巡检参数补齐未取得有效回执','保留执行回执，核对公共任务参数。入口不会重写整份任务配置。');
  result.doctorParameters.added=reply.added;result.doctorParameters.preservedParameters=reply.preserved||[];
 }
 const after=await config(DOCTOR);verifyContract(after,DOCTOR);const actual=jobContract(after);
 expect(PARAMETERS.every(([name])=>actual.parameters.filter(p=>p.name===name&&p.type==='hudson.model.BooleanParameterDefinition'&&['true','false'].includes(p.defaultValue)).length===1),'DOCTOR-PARAMETERS','公共巡检参数尚未齐备，未启动飞书测试','打开wl-quality-doctor核对列出的Boolean参数；保留本轮回执，重跑会读取实际状态。');
 result.doctorParameters={...result.doctorParameters,status:'verified',afterHash:sha(after),changed:unknown?null:result.doctorParameters.added.length>0,...(unknown?{writeReconciled:true}:{})};persist();
 event('doctor-parameters','info','公共巡检参数已核验，继续发送流水线机器人测试消息。');
 return result.doctorParameters;
}
