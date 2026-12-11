import {spawn} from 'node:child_process';

// The supervisor leaves without launching a command if its manager died before
// persisting the worker identity and releasing the start barrier.
const unready = () => process.exit(2);
process.once('disconnect',unready);
process.once('message',({command,args})=>{
 process.removeListener('disconnect',unready);
 process.disconnect();
 const child=spawn(command,args,{stdio:'inherit'});
 child.once('error',error=>{console.error('工作进程无法启动：'+(error.code||error.message));process.exitCode=2;});
 child.once('exit',(code,signal)=>{
  if(signal){try{process.kill(process.pid,signal);return;}catch{}}
  process.exitCode=Number.isInteger(code)?code:2;
 });
});
