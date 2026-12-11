// The credential ID is a stable binding, never a suggested login username.
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const credentialId='wl-jenkins-ci-readonly';
const failure=(message,action)=>Object.assign(Error(message),{code:'READ-CREDENTIAL',action});
export async function repairReadCredential({origin,gateHome,request,collect,event,installationUser,installationLogin,env:inputEnv={},fetchImpl,escapeXml}){
 const decision=await collect('Jenkins巡检账号认证失败（HTTP 401）。输入1核验并更新账号，输入2保留退出');
 if(decision!=='1')throw failure('巡检账号认证失败，业务项目尚未检查','运行同一增量入口，确认更新巡检账号；无需重装Gate、重填机器人。');
 event('verify-wait','running','可复用已有Jenkins账号；密码或API Token可选。同一安装账号确认保存后也可用于巡检，不强制新建账号。');
 const {collectJenkinsReadAuth}=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-login.js')));
 const login=await collectJenkinsReadAuth({collect,installationLogin:installationLogin||{user:installationUser},env:inputEnv});
 const user=login.user,token=login.secret;
 const env={WL_JENKINS_READ_USER:user,WL_JENKINS_READ_TOKEN:token};
 const {fleetClient}=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-fleet-client.js')));
 const {discoverJenkinsJobs}=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-inventory.js')));
 const {MAINTENANCE_JOBS}=await import(pathToFileURL(path.join(gateHome,'lib/jenkins-cluster.js')));
 let identity;
 try{identity=await fleetClient({origin,env,fetchImpl}).json('whoAmI/api/json');}
 catch(e){throw failure(/HTTP 401/.test(e.message)?'Jenkins登录账号与所选密码／API Token认证失败（HTTP 401）':/HTTP 403/.test(e.message)?'Jenkins拒绝读取账号身份（HTTP 403）':'无法验证Jenkins账号身份','核对用户名、所选密码／API Token和入口；单点登录不支持密码时选择API Token。原凭据未修改。');}
 if(identity.authenticated!==true)throw failure('该Jenkins账号未通过身份认证','核对所选用户名与密码／API Token；原凭据未修改。');
 const inventory=await discoverJenkinsJobs({jenkinsOrigin:origin,env,fetchImpl});
 const errors=[...inventory.errors.map(e=>e.reason||''),...inventory.jobs.filter(j=>j.status==='unreadable').flatMap(j=>j.discoveryGaps.map(g=>g.message||''))];
 if(errors.length)throw failure(errors.some(s=>/HTTP 401/.test(s))?'身份查询后，任务读取仍被Jenkins拒绝（HTTP 401）':errors.some(s=>/HTTP 403/.test(s))?'账号已认证，但目标Folder／Job读取被拒绝（HTTP 403）':'账号已认证，但业务任务盘点未完整完成','为该账号核对目标Folder／Job的Read、ExtendedRead权限及盘点范围，再运行同一入口；原凭据未修改。');
 if(!inventory.jobs.some(j=>!Object.values(MAINTENANCE_JOBS).includes(j.job)))throw failure('账号已认证，但没有读到业务流水线','确认该账号可见目标业务Folder／Job；无需重填机器人。原凭据未修改。');
 const xml='<com.cloudbees.plugins.credentials.impl.UsernamePasswordCredentialsImpl><scope>GLOBAL</scope><id>'+credentialId+'</id><description>质量工程｜Jenkins巡检访问</description><username>'+escapeXml(user)+'</username><password>'+escapeXml(token)+'</password></com.cloudbees.plugins.credentials.impl.UsernamePasswordCredentialsImpl>';
 try{await request('POST','credentials/store/system/domain/_/credential/'+credentialId+'/config.xml',xml);}catch(e){if(e.code!=='WRITE-UNKNOWN')throw e;}
 event('verify-wait','running','Jenkins登录身份与业务任务读取已验证，已提交凭据更新；自动再运行一次巡检确认生效，不重发机器人测试。');
 return {credentialId,replacementApproved:true,liveIdentityAndReadVerified:true,authMode:login.authMode,sharedAccountPersistenceApproved:login.sharedAccountPersistenceApproved===true,credentialUsePendingActualDoctor:true};
}
