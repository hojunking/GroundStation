import {readdir,readFile,stat} from 'node:fs/promises';
import {join} from 'node:path';

export const verifyDefaults={keepTurns:10,showTurns:5};

function outputText(output) {
  if (Array.isArray(output)) return output.map(part=>part?.text ?? '').join('\n');
  return typeof output==='string'?output:JSON.stringify(output) ?? '';
}

function jsonStrings(value,out=[]) {
  if (typeof value==='string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) jsonStrings(item,out);
  else if (value && typeof value==='object') for (const item of Object.values(value)) jsonStrings(item,out);
  return out;
}

// Code mode returns JSON parts in several shapes: {output}, [label,{chunk_id,…,output}],
// allSettled [{status,value}], {exit_code,tail:[lines]}. Every string leaf becomes its own line(s).
export function outputLines(output) {
  const parts=Array.isArray(output)?output:[output];
  return parts.map(part=>{
    const text=outputText(part?.text ?? part),head=text.trimStart()[0];
    if (head==='{' || head==='[') {
      try { return jsonStrings(JSON.parse(text)).join('\n'); }
      catch { /* Plain output can begin with a brace. Keep its escapes literal. */ }
    }
    return text;
  }).join('\n');
}

// PowerShell Select-String -Context marks matched lines with '> ' and context lines with two spaces.
const linePrefix='(?:> |  )?';
const summary=new RegExp(`^${linePrefix}(ℹ|#) tests (\\d+)[ \\t]*\\r?\\n((?:${linePrefix}\\1 (?:suites|pass|fail|cancelled|skipped|todo) \\d+[ \\t]*\\r?\\n){0,6})${linePrefix}\\1 duration_ms \\d+(?:\\.\\d+)?[ \\t]*\\r?$`,'gm');
const failedLine=new RegExp(`^${linePrefix}(?:ℹ|#) fail 0*[1-9]`,'m');
const shotLine=new RegExp(`^${linePrefix}(?:SHOT state/shots/[\\w.-]+\\.png|\\d+ bytes written to file [^\\r\\n]+\\.png)[ \\t]*\\r?$`,'gm');

export function outputRuns(text) {
  return Array.from(text.matchAll(summary),([,,tests,counts])=>({tests:Number(tests),failed:failedLine.test(counts)}));
}

export function outputShots(text) {
  return [...text.matchAll(shotLine)].length;
}

export function namedFiles(input) {
  const files=new Set();
  if (/\*\*\* Begin Patch|apply_patch/.test(input)) return files;
  const lines=input.replace(/\\r\\n|\\n/g,'\n');
  for (const [command] of lines.matchAll(/\bnode(?:\.exe)?(?:[ \t]+[^ \t\r\n;|&'"]+)*?[ \t]+--test(?=[ \t]|$|[\r\n;|&'`"])[^\r\n;|&`'"]*/gi)) {
    for (const [file] of command.matchAll(/[\w-]+\.test\.mjs\b/g)) files.add(file);
  }
  return files;
}

export function taskBudget(text) {
  const line=text.split(/\r?\n/).find(s=>/^\s*(?:[-*]\s+)?\x60?검증 예산\s*:/.test(s));
  if (!line) return null;
  const full=/전체 시험(?:은)?\s*(\d+)\s*번/.exec(line),photos=/사진(?:은)?\s*(\d+)\s*장/.exec(line),
    retakes=/다시 찍기(?:는)?\s*(\d+)\s*번/.exec(line);
  // A photo-free task often omits the retake clause: no clause means no retakes.
  return full && photos?{full:+full[1],photos:+photos[1],retakes:retakes?+retakes[1]:0}:null;
}

// List the current task directory once per collection so moved and newly created tasks are visible.
export function watchTaskBudgets(dir) {
  const cache=new Map();
  return async tasks=>{
    const result=new Map();
    if (!tasks.size) return result;
    let entries;
    try {entries=await readdir(dir,{withFileTypes:true});} catch (e) {if(e.code==='ENOENT')return result;throw e;}
    for (const entry of entries) {
      const number=/^(\d{2,3})-.*\.md$/.exec(entry.name)?.[1];
      if (!number || !tasks.has(number) || !entry.isFile()) continue;
      try {
        const file=join(dir,entry.name),info=await stat(file,{bigint:true});
        const revision=info.mtimeNs+'/'+info.ino;
        let item=cache.get(entry.name);
        if (item?.revision!==revision) {
          item={revision,budget:taskBudget(await readFile(file,'utf8'))};cache.set(entry.name,item);
        }
        result.set(number,item.budget);
      } catch (e) {if (e.code!=='ENOENT') throw e;}
    }
    return result;
  };
}
