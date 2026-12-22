import {closeSync,mkdirSync,openSync,readFileSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

export function saveClaudeLimits(file,observed) {
  mkdirSync(path.dirname(file),{recursive:true});
  // Serialize the comparison and rename across terminal windows.
  const lock=file+'.lock',temporary=file+'.'+randomUUID()+'.tmp';
  for(let attempt=0;;attempt++) {
    try {closeSync(openSync(lock,'wx'));break;}
    catch(e) {
      if(e.code!=='EEXIST')throw e;
      if(attempt>=20)return;
      if(statSync(lock,{throwIfNoEntry:false})?.mtimeMs<Date.now()-30000)rmSync(lock,{force:true});
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
    }
  }
  try {
    let previous;
    try {previous=JSON.parse(readFileSync(file,'utf8'));}
    catch(e) {if(e.code!=='ENOENT' && !(e instanceof SyntaxError))throw e;} // A damaged file must not block every later write.
    if(Date.parse(previous?.data_at)>Date.parse(observed.data_at))return;
    writeFileSync(temporary,JSON.stringify(observed),{flag:'wx'});
    renameSync(temporary,file);
  } finally {
    rmSync(lock,{force:true});
    rmSync(temporary,{force:true});
  }
}
