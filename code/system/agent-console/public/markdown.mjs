const entities={'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
const escape=text=>text.replace(/[&<>"']/g,ch=>entities[ch]);
const codeSpans=text=>text.replace(/`([^`]+)`/g,'<code>$1</code>');
const inline=text=>text.replace(/`([^`]+)`|\*\*([^*]+)\*\*|\[([^[\]]+)\]\(([^()\n]*)\)/g,
  (all,code,bold,label,url)=>code!==undefined?'<code>'+code+'</code>':
    bold!==undefined?'<strong>'+codeSpans(bold)+'</strong>':'<span class="md-link" title="'+url+'">'+codeSpans(label)+'</span>');

const item=/^( *)([-*]|\d+[.)])\s+(.+)$/;
export function cells(line) {
  const text=line.trim(), fields=[];
  let cell='';
  for(let i=text.startsWith('|')?1:0;i<text.length;i++){
    const c=text[i];
    if(c==='\\' && text[i+1]==='|')cell+=text[++i];
    else if(c==='\\' && text[i+1]==='\\')cell+=c+text[++i];
    else if(c==='|'){fields.push(cell.trim());cell='';}
    else cell+=c;
  }
  if(cell || !text.endsWith('|') || !fields.length)fields.push(cell.trim());
  return fields;
}
const divider=line=>line?.includes('|') && cells(line).every(cell=>/^:?-{3,}:?$/.test(cell));

export function renderMarkdown(text) {
  const lines=escape(text).replaceAll('\r\n','\n').split('\n'), html=[], paragraph=[];
  const flush=()=>{if (paragraph.length) html.push('<p>'+inline(paragraph.splice(0).join(' '))+'</p>');};
  for (let i=0;i<lines.length;) {
    const line=lines[i++], heading=/^(#{1,6})\s+(.+)$/.exec(line);
    if (!line.trim()) {flush(); continue;}
    if (/^\s*```/.test(line)) {
      flush(); const code=[];
      while (i<lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++]);
      i++; html.push('<pre><code>'+code.join('\n')+'</code></pre>'); continue;
    }
    if (heading) {
      flush(); const tag='h'+heading[1].length;
      html.push('<'+tag+'>'+inline(heading[2])+'</'+tag+'>'); continue;
    }
    if (/^\s*-{3,}\s*$/.test(line)) {flush(); html.push('<hr>'); continue;}
    if (line.includes('|') && divider(lines[i])) {
      flush(); i++;
      const tr=(line,tag)=>'<tr>'+cells(line).map(c=>'<'+tag+'>'+inline(c)+'</'+tag+'>').join('')+'</tr>';
      html.push('<table><thead>'+tr(line,'th')+'</thead><tbody>');
      while (i<lines.length && lines[i].includes('|')) html.push(tr(lines[i++],'td'));
      html.push('</tbody></table>'); continue;
    }
    if (item.test(line)) {
      flush(); const stack=[];
      for (i--;i<lines.length;i++) {
        const row=item.exec(lines[i]); if (!row) break;
        const depth=Math.min(Math.floor(row[1].length/2),stack.length), tag=/^\d/.test(row[2])?'ol':'ul';
        while (stack.length>depth+1) html.push('</li></'+stack.pop()+'>');
        if (stack.length>depth && stack[depth]!==tag) html.push('</li></'+stack.pop()+'>');
        if (stack.length===depth) {html.push('<'+tag+'>'); stack.push(tag);}
        else html.push('</li>');
        html.push('<li>'+inline(row[3]));
      }
      while (stack.length) html.push('</li></'+stack.pop()+'>'); continue;
    }
    if (/^&gt;\s?/.test(line)) {
      flush(); const quote=[line];
      while (i<lines.length && lines[i].startsWith('&gt;')) quote.push(lines[i++]);
      html.push('<blockquote>'+inline(quote.map(s=>s.replace(/^&gt;\s?/, '')).join(' '))+'</blockquote>'); continue;
    }
    paragraph.push(line.trim());
  }
  flush(); return html.join('\n');
}
