import {dirname} from 'node:path';
import {appendFileSync,mkdirSync,renameSync,statSync} from 'node:fs';

export function errorLog(file,{maxBytes=1048576,now=Date.now,proc=process}={}) {
  let lineStart=true;
  function append(chunk,encoding) {
    try {
      const text=typeof chunk==='string'?chunk:Buffer.from(chunk).toString(encoding || 'utf8');
      if(!text)return;
      if(statSync(file,{throwIfNoEntry:false})?.size>=maxBytes) {
        renameSync(file,file+'.1');
        lineStart=true;
      }
      const prefix=new Date(now()).toISOString()+' ';
      const body=(lineStart?prefix:'')+text.replace(/\n(?!$)/g,'\n'+prefix);
      mkdirSync(dirname(file),{recursive:true});
      appendFileSync(file,body);
      lineStart=text.endsWith('\n');
    } catch { /* A log failure must never suppress stderr or terminate the server. */ }
  }
  function install() {
    const write=proc.stderr.write;
    proc.stderr.write=function(chunk,encoding,callback) {
      append(chunk,typeof encoding==='string'?encoding:undefined);
      return write.apply(this,arguments);
    };
    proc.on('uncaughtExceptionMonitor',(error,origin)=>{
      append((lineStart?'':'\n')+origin+' '+(error?.stack ?? error)+'\n');
    });
  }
  return {install};
}
