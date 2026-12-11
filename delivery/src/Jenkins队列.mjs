// Installer dispatch journal. Never send authorization to a response-provided host.
const stop=(code,message,action)=>{throw Object.assign(new Error(message),{code,action});};
const ensure=(ok,...args)=>{if(!ok)stop(...args);};
const jobPath='/job/wl-quality-doctor/';
const validNumber=n=>Number.isSafeInteger(n)&&n>0;
const routePath=(value,base)=>{try{const u=new URL(value,base);return !u.username&&!u.password&&!u.search&&!u.hash?u.pathname:null;}catch{return null;}};
const parameterMap=actions=>Object.fromEntries((actions||[]).flatMap(a=>a.parameters||[]).map(p=>[p.name,String(p.value)]));
export function createBuildRunner({result,previous,origin,user,json,request,collect,persist,event,sleepImpl,pollIntervalMs,waitTimeoutMs,notificationMonitorEnabled=false,inventoryMonitorEnabled=notificationMonitorEnabled}){
 const canonical=n=>new URL(jobPath+n+'/',origin).href;
 const queuePath=id=>'queue/item/'+id+'/';
 const expectedParams=(notification,retryInventory)=>({TEST_NOTIFICATION:String(notification),ENABLE_MONITOR:String(notification?notificationMonitorEnabled:inventoryMonitorEnabled),RETRY_NOTIFICATION:String(!!retryInventory),RETRY_UNCONFIRMED_CHECK:'false'});
 const compatible=(row,notification)=>{const params=parameterMap(row.actions);return notification?params.TEST_NOTIFICATION==='true':params.TEST_NOTIFICATION!=='true';};
 const queueIdentity=(q,id)=>{
  ensure(q.id===id&&q.task?.name==='wl-quality-doctor'&&routePath(q.task.url,origin)===jobPath,'QUEUE-IDENTITY','队列编号或任务身份不匹配','保留回执；只核对wl-quality-doctor，不使用其他任务的运行记录。');
 };
 const buildIdentity=(b,run)=>{
  ensure(b.number===run.number&&routePath(b.url,origin)===jobPath+run.number+'/'&&(!run.queueId||b.queueId===run.queueId),'BUILD-URL','构建编号／队列身份不匹配','保留本次回执；检查公共任务真实构建，不用其他运行代替。');
  ensure(compatible(b,run.kind==='notification'),'BUILD-PARAMETERS','公共任务运行类型与本次验证不匹配','所选运行必须是对应的飞书测试或项目巡检，不启动原业务流水线。');
 };
 const recent=async()=>{
  const job=await json('job/wl-quality-doctor/api/json?tree=nextBuildNumber,builds[number,url,timestamp,queueId,building,result,actions[parameters[name,value],causes[userId]]]{0,50}');
  return {nextBuildNumber:job.nextBuildNumber,builds:job.builds||[]};
 };
 async function recover(run,notification){
  event('verify-wait','running','核对上次已发起的'+(notification?'飞书测试':'项目巡检')+'，不会直接重发。');
  const [queued,history]=await Promise.all([json('queue/api/json?tree=items[id,inQueueSince,task[name,url],actions[parameters[name,value],causes[userId]],executable[number,url],cancelled]'),recent()]);
  const started=Date.parse(run.startedAt||previous?.existingPipelines?.checkedAt||''),initiator=run.initiatingUser||user;
  const within=row=>{const t=row.timestamp??row.inQueueSince;return Number.isFinite(started)&&Number.isFinite(t)&&t>=started-60000&&t<=started+5*60*1000;};
  const owner=row=>(row.actions||[]).flatMap(a=>a.causes||[]).some(c=>c.userId===initiator);
  const candidates=[];
  for(const q of queued.items||[])if(validNumber(q.id)&&q.task?.name==='wl-quality-doctor'&&routePath(q.task.url,origin)===jobPath&&!q.cancelled&&compatible(q,notification)&&within(q)&&owner(q))candidates.push({queueId:q.id,number:q.executable?.number,source:'queue',timestamp:q.inQueueSince});
  for(const b of history.builds)if(validNumber(b.number)&&routePath(b.url,origin)===jobPath+b.number+'/'&&compatible(b,notification)&&within(b)&&owner(b)&&!candidates.some(c=>c.queueId===b.queueId||c.number===b.number))candidates.push({queueId:validNumber(b.queueId)?b.queueId:undefined,number:b.number,source:'build',timestamp:b.timestamp});
  let chosen;
  if(candidates.length===1){const c=candidates[0],label=c.number?'构建 #'+c.number:'队列 #'+c.queueId;const answer=await collect('找到与上次时间、账号和类型一致的'+label+'；输入1继续原任务，输入2保留退出');ensure(answer==='1','DISPATCH-UNKNOWN','上次任务尚未确认关联','重新运行同一入口后确认原任务；不要删除回执重发。');chosen=c;}
  else{
   const answer=(await collect('上次启动结果尚未确定'+(candidates.length?'（找到多个可能运行）':'')+'。在Jenkins打开wl-quality-doctor，输入原构建编号继续；确实未启动时输入“确认未启动”允许新发（可能重复）；输入“退出”保留')).trim();
   if(answer==='确认未启动'){result.recoveryDecisions??=[];result.recoveryDecisions.push({kind:run.kind,decision:'operator-confirmed-not-started',at:new Date().toISOString(),mayDuplicate:true});delete result.runs[run.kind];persist();return null;}
   const number=Number(answer);ensure(/^\d+$/.test(answer)&&validNumber(number),'DISPATCH-UNKNOWN','上次任务尚未确认，未重复启动','打开wl-quality-doctor确认构建编号，再重跑同一入口关联；不要删除执行回执。');
   const b=await json('job/wl-quality-doctor/'+number+'/api/json');
   ensure(owner(b)&&compatible(b,notification)&&routePath(b.url,origin)===jobPath+number+'/','RECOVERY-IDENTITY','输入的构建不属于本次安装账号或运行类型','核对原构建的触发账号和参数；不会将其他人的运行算成本次验证。');
   chosen={number,queueId:validNumber(b.queueId)?b.queueId:undefined,source:'operator-build'};
  }
  Object.assign(run,chosen,{status:chosen.number?'running':'queued',recovered:true,kind:run.kind,initiatingUser:initiator});
  if(run.queueId)run.queueUrl=new URL(queuePath(run.queueId),origin).href;if(run.number)run.url=canonical(run.number);persist();return run;
 }
 return async function build(kind,notification,retryInventory=false){
  let run=result.runs[kind];
  if(run?.status==='canceled-before-start'){
   const answer=await collect('Jenkins已确认旧队列 #'+run.queueId+' 在运行前取消。输入1重新排队，输入2保留退出');
   ensure(answer==='1','QUEUE-CANCELED','原公共任务已取消，未发起新任务','需要继续时重跑本入口并确认重新排队。');
   result.recoveryDecisions??=[];
   result.recoveryDecisions.push({kind,decision:'retry-canceled-queue',previousQueueId:run.queueId,at:new Date().toISOString()});
   delete result.runs[kind];run=null;persist();
  }
  if(run?.status==='rejected'||run?.status==='failed'){delete result.runs[kind];run=null;persist();}
  if(run?.status==='verified')return run;
  if(run){run.kind=kind;if(!run.startedAt&&previous?.existingPipelines?.checkedAt)run.startedAt=previous.existingPipelines.checkedAt;if(!run.initiatingUser)run.initiatingUser=user;}
  if(run?.status==='dispatching'&&!run.queueId&&!run.number)run=await recover(run,notification);
  if(run?.queueUrl&&!run.queueId){const p=routePath(run.queueUrl,origin),m=p?.match(/^\/queue\/item\/(\d+)\/$/);ensure(m&&validNumber(Number(m[1])),'QUEUE-IDENTITY','原队列地址格式无效','保留回执并核对原任务编号；不会访问返回地址或重新发送。');run.queueId=Number(m[1]);run.queueUrl=new URL(queuePath(run.queueId),origin).href;persist();}
  if(!run){
   const baseline=await recent();
   const parameters=expectedParams(notification,retryInventory);
   run=result.runs[kind]={status:'dispatching',kind,startedAt:new Date().toISOString(),initiatingUser:user,parameters,beforeNextBuildNumber:baseline.nextBuildNumber};persist();
   let response;try{response=await request('POST','job/wl-quality-doctor/buildWithParameters?'+new URLSearchParams(parameters));}catch(e){if(['AUTH','PERMISSION','HTTP-REJECTED'].includes(e.code)){delete result.runs[kind];persist();}throw e;}
   if(response.status===404){delete result.runs[kind];persist();}ensure([200,201].includes(response.status),'TRIGGER','Jenkins未确认启动请求','检查公共任务Job/Build权限；不会启动业务部署。');
   const location=response.headers.get('location');ensure(location,'DISPATCH-UNKNOWN','启动已提交，但Jenkins未返回队列编号','重跑同一入口将核对已存在运行；不要删除回执重复发送。');
   let returned;try{returned=new URL(location,origin);}catch{}
   const match=returned?.pathname.match(/^\/queue\/item\/(\d+)\/$/),id=match?Number(match[1]):null;
   if(validNumber(id)){run.queueId=id;run.returnedQueue={origin:returned.origin,path:returned.pathname};persist();}
   ensure(validNumber(id)&&['http:','https:'].includes(returned.protocol)&&!returned.username&&!returned.password&&!returned.search&&!returned.hash,'QUEUE-LOCATION','Jenkins返回的队列地址格式异常','本次启动结果已留回执；重跑先核对，不访问返回主机、不自动重复发送。');
   run.queueUrl=new URL(queuePath(id),origin).href;run.status='queued';persist();
   if(returned.origin!==origin.origin)event('verify-wait','running','Jenkins返回的队列入口为'+returned.origin+'；仅通过已确认入口'+origin.origin+'核验队列 #'+id+'，授权不发往其他地址。');
  }
  const limit=Math.max(1,Math.ceil(waitTimeoutMs/Math.max(pollIntervalMs,1)));let last='';
  for(let i=0;i<limit;i++){
   if(!run.number){
    const raw=await request('GET',queuePath(run.queueId)+'api/json');let q;
    if(raw.status===404){const matches=(await recent()).builds.filter(b=>b.queueId===run.queueId&&validNumber(b.number)&&compatible(b,notification));ensure(matches.length===1,'QUEUE-EXPIRED','原队列已移出，尚未唯一找回对应构建','打开wl-quality-doctor核对原队列对应的构建；回执保留，未重复触发。');run.number=matches[0].number;run.url=canonical(run.number);run.status='running';persist();}
    else{
     try{q=JSON.parse(raw.body);}catch{stop('RESPONSE','Jenkins队列未返回有效JSON','核对代理是否返回登录页；不会重复启动。');}
     queueIdentity(q,run.queueId);
     if(q.executable){
      ensure(validNumber(q.executable.number)&&routePath(q.executable.url,origin)===jobPath+q.executable.number+'/','BUILD-URL','队列返回的运行号／任务不匹配','核对本次公共任务，不用其他构建冒充。');
      run.number=q.executable.number;run.url=canonical(run.number);run.status='running';persist();
     }else if(q.cancelled===true){
      run.status='canceled-before-start';run.canceledAt=new Date().toISOString();persist();
      stop('QUEUE-CANCELED','Jenkins确认本次公共任务在运行前取消','本轮未重新启动；重跑并确认后可重新排队。');
     }
    }
   }
   if(run.number){
    const b=await json('job/wl-quality-doctor/'+run.number+'/api/json');buildIdentity(b,run);
    if(!b.building){if(!notification&&!['SUCCESS','UNSTABLE'].includes(b.result)&&run.recovered){run.status='failed';persist();event('verify-wait','running','已确认原巡检 #'+run.number+'失败，保留记录并在当前正确入口重新验证；缺项提醒由Gate去重。');result.recoveredFailedRuns??=[];result.recoveredFailedRuns.push({...run});return build(kind,notification,retryInventory);}if(!notification&&!['SUCCESS','UNSTABLE'].includes(b.result)){run.status='failed';persist();}ensure(notification||['SUCCESS','UNSTABLE'].includes(b.result),'BUILD-FAILED','项目巡检 #'+run.number+'运行失败：'+b.result,'打开 '+run.url+'console 查看具体失败阶段；修正后重跑同一入口，将复用凭据并重新验证该项。');run.buildResult=b.result;run.status='finished';persist();return run;}
   }
   const state=run.number?'运行中 #'+run.number:'排队中 #'+run.queueId;if(state!==last||i%5===0){event('verify-wait','running',(notification?'飞书测试':'项目巡检')+' · '+state+' · 已等待'+Math.floor(i*pollIntervalMs/1000)+'秒');last=state;}await sleepImpl(pollIntervalMs);
  }
  stop('TIMEOUT','Jenkins验证仍在排队或执行','打开 '+(run.url||run.queueUrl)+' 查看进度；任务未取消，重跑会从原运行继续。');
 };
}
