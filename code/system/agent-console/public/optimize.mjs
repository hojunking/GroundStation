import {ko,esc} from './labels.mjs';
import {fullTime} from './format.mjs';
import {view} from './hierarchy.mjs';
import {data,panel,state} from './kit.js';

function sources(text) {
  let html='',end=0;
  for(const m of text.matchAll(/`([^`]+)`|[^\s,`]+/g)) {
    const path=m[1] ?? m[0].replace(/[.;:)]*$/,'');
    if(!/[\\/]|\.\w+$/.test(path))continue;
    html+=ko(text.slice(end,m.index))+ko(m[1]?m[0]:path)+
      ' <button data-copy-label="Path" data-copy="'+esc(path)+'">Copy</button>';
    end=m.index+(m[1]?m[0]:path).length;
  }
  return html+ko(text.slice(end));
}

function record([date,topic,kind,author,question,answer,result,source]) {
  return '<article class="opt-log"><h3>'+[date,topic,kind,author].map(ko).join(' · ')+'</h3>'+
    '<dl><div><dt>Question</dt><dd>'+ko(question)+'</dd></div>'+
    '<div><dt>Answer</dt><dd>'+ko(answer)+'</dd></div>'+
    '<div><dt>Result</dt><dd>'+ko(result)+'</dd></div>'+
    '<div><dt>Source</dt><dd>'+sources(source)+'</dd></div></dl></article>';
}

export function installOptimize() {
  panel('optimization','Optimization log · newest first',['optimizationLog'],()=>{
    const log=data('optimizationLog');
    if(log?.unavailable || view(state.optimizationLog)==='lost')return '<p>Cannot read LOG.md</p>';
    if(!log || log.deferred)return '<p>Collecting…</p>';
    const {rows,invalidLines,modified}=log;
    const skipped=invalidLines.length?'<p>Skipped lines · '+invalidLines.join(', ')+'</p>':'';
    const header='<p class="muted">Updated '+fullTime(Date.parse(modified))+' · '+rows.length+' records</p>';
    return header+skipped+(rows.length?rows.map(record).join(''):
      invalidLines.length?'<p>Cannot read LOG.md</p>':'<p>No records</p>');
  },{required:[]});
}
