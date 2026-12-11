import {spawn} from 'node:child_process';
import {mkdirSync,writeFileSync,renameSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const supervisor=fileURLToPath(new URL('./受控子进程.mjs',import.meta.url));
export function runProgress(command,args,{label,cwd,env=process.env,timeoutMs=900000,heartbeatMs=15000,captureStdout=false,interactive=false,lease,progressFile,saveProgress,context=()=>'',onUpdate=()=>{}}={}){
 return new Promise(resolve=>{
  const start=Date.now();let child,heartbeat,deadline,forceTimer,stoppedBy=null,done=false,output='',overflow=false;
  const elapsed=()=>Math.floor((Date.now()-start)/1000);
  const note=text=>process.stderr.write(context()+text+'\n');
  const record=(status,detail={})=>{const value={schemaVersion:1,stage:label,status,startedAt:new Date(start).toISOString(),updatedAt:new Date().toISOString(),elapsedSeconds:elapsed(),...detail};try{onUpdate(value);}catch{}if(!progressFile&&!saveProgress)return;try{if(saveProgress){saveProgress(value);return;}mkdirSync(path.dirname(progressFile),{recursive:true,mode:0o700});const temp=progressFile+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});renameSync(temp,progressFile);}catch{note('[提示] 进度回执写入失败；以控制台和最终结果为准。');}};
  const kill=signal=>{if(!child?.pid)return;try{if(process.platform!=='win32')process.kill(-child.pid,signal);else child.kill(signal);}catch(e){if(e.code!=='ESRCH')note('[提示] 无法确认子进程已停止：'+e.code);}};
  const stop=reason=>{if(done||stoppedBy)return;stoppedBy=reason;clearInterval(heartbeat);record('stopping',{reason});note('[停止] '+label+'｜已用时'+elapsed()+'秒｜'+(reason==='timeout'?'超过阶段时限，正在结束子进程':reason==='output-limit'?'返回数据超限，正在停止':'收到'+reason+'，正在结束子进程'));kill('SIGTERM');forceTimer=setTimeout(()=>kill('SIGKILL'),3000);};
  const onInt=()=>stop('SIGINT'),onTerm=()=>stop('SIGTERM'),onHup=()=>stop('SIGHUP');
  const finish=(status,error,signal)=>{if(done)return;done=true;if(stoppedBy)kill('SIGKILL');clearInterval(heartbeat);clearTimeout(deadline);clearTimeout(forceTimer);process.removeListener('SIGINT',onInt);process.removeListener('SIGTERM',onTerm);process.removeListener('SIGHUP',onHup);const code=stoppedBy==='SIGINT'?130:stoppedBy==='SIGTERM'?143:stoppedBy==='SIGHUP'?129:stoppedBy?2:Number.isInteger(status)?status:2;record(code===0?'completed':stoppedBy==='timeout'?'timed-out':'failed',{exitCode:code,reason:stoppedBy||error?.code||signal||null});note((code===0?(interactive?'[命令返回] ':'[完成] '):'[未完成] ')+label+'｜耗时'+elapsed()+'秒'+(code===0?'':'｜退出码'+code));resolve({status:code,stdout:output,error,signal,timedOut:stoppedBy==='timeout',stoppedBy,overflow});};
  note('[开始] '+label+(timeoutMs?'｜本阶段最长'+Math.ceil(timeoutMs/60000)+'分钟':''));record('running');
  const group=process.platform!=='win32';
  const stdio=[interactive?'inherit':'ignore',captureStdout?'pipe':'inherit','inherit'];
  if(lease)stdio.push('ipc');
  try{child=spawn(lease?process.execPath:command,lease?[supervisor]:args,{cwd,env,detached:group,stdio});}catch(e){finish(2,e);return;}
  if(lease&&child.pid){
   try{
    lease.registerWorker(child.pid,{group});
    child.send({command,args},error=>{if(error&&!done){kill('SIGKILL');finish(2,error);}});
   }catch(error){
    child.once('error',()=>{});
    child.disconnect();
    kill('SIGKILL');
    finish(2,error);
    return;
   }
  }
  process.on('SIGINT',onInt);process.on('SIGTERM',onTerm);process.on('SIGHUP',onHup);
  child.stdout?.on('data',buffer=>{if(Buffer.byteLength(output)+buffer.length>4*1024*1024){overflow=true;stop('output-limit');}else output+=buffer.toString('utf8');});
  child.once('error',error=>finish(2,error));child.once('close',(status,signal)=>finish(status,null,signal));
  if(heartbeatMs>0)heartbeat=setInterval(()=>{note('[等待] '+label+'｜已用时'+elapsed()+'秒｜'+(interactive?'执行器仍在运行；如有确认提示，请按提示操作':'执行进程仍在运行，等待本阶段返回'));record('running');},heartbeatMs);
  if(timeoutMs>0)deadline=setTimeout(()=>stop('timeout'),timeoutMs);
 });
}
